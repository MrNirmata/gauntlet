import { messageOf } from "../base/errors.ts";
import type { JsonObject } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import { type CompiledSchema, compileSchema } from "../base/schema.ts";
import type { ToolEffect } from "../policy/types.ts";
import { nature } from "../scan/schema.ts";
import type { ServerConfig, ToolSettings } from "./config.ts";
import { mirroredParams } from "./http-client.ts";
import { inspectTool } from "./inspect.ts";
import { cleanOutbound } from "./outbound.ts";
import { needsReview, type PinStore, readDefinition } from "./pins.ts";
import type { ResultRules } from "./response.ts";
import type {
  EffectSource,
  Finding,
  PinStatus,
  ToolDefinition,
} from "./types.ts";

export type CatalogTool = {
  readonly server: string;
  // As the server calls it. The policy sees this name, and the server's
  // beside it.
  readonly name: string;
  // As the client calls it.
  readonly exposed: string;
  readonly definition: ToolDefinition;
  // The definition as the client gets it.
  readonly shown: JsonObject;
  readonly digest: string;
  readonly pin: PinStatus;
  readonly findings: readonly Finding[];
  readonly effect: ToolEffect;
  readonly effectSource: EffectSource;
  readonly settings: ToolSettings | undefined;
  readonly input: CompiledSchema | undefined;
  readonly output: CompiledSchema | undefined;
  // Why a call to it is refused, whatever the arguments.
  readonly blocked: string | undefined;
  // What a changed or new tool looked like when it was approved.
  readonly approved: ToolDefinition | undefined;
  // The start of the server that listed it.
  readonly generation: number;
};

export type CatalogServer = {
  readonly name: string;
  readonly config: ServerConfig;
  list(): Promise<readonly JsonObject[]>;
  generation(): number;
};

type Listed = {
  readonly tools: readonly ToolDefinition[];
  readonly generation: number;
};

export type CatalogOptions = {
  readonly servers: readonly CatalogServer[];
  readonly pins: PinStore;
  readonly prefix: "auto" | "always" | "never";
  // How the text in a definition is cleaned before a client sees it. Without
  // them it stays as it is.
  readonly rules?: ResultRules;
  readonly logger: Logger;
  // The set of tools a client may call is not what it was.
  onChange(): void;
};

const SEPARATOR = "__";

export class Catalog {
  readonly #options: CatalogOptions;
  readonly #prefixed: boolean;
  readonly #listed = new Map<string, Listed>();
  readonly #loading = new Map<string, Promise<void>>();
  #tools: ReadonlyMap<string, CatalogTool> = new Map();
  #shown = "";

  constructor(options: CatalogOptions) {
    this.#options = options;
    this.#prefixed =
      options.prefix === "always" ||
      (options.prefix === "auto" && options.servers.length > 1);
  }

  // Asks every server again. One that does not answer is left out, since the
  // others work without it. When none does, that is an error and not an empty
  // list.
  async refresh(): Promise<readonly CatalogTool[]> {
    const { servers, logger } = this.#options;
    const failures: unknown[] = [];
    await Promise.all(
      servers.map((server) =>
        this.#load(server).catch((error: unknown) => {
          failures.push(error);
          logger.warn("cannot list the tools of a server", {
            server: server.name,
            reason: messageOf(error),
          });
        }),
      ),
    );
    if (failures.length === servers.length) throw failures[0];
    return this.all();
  }

  all(): readonly CatalogTool[] {
    return [...this.#tools.values()];
  }

  // What the client calls. Servers that were not asked yet are asked now.
  async find(exposed: string): Promise<CatalogTool | undefined> {
    const found = this.#tools.get(exposed);
    if (found && !found.blocked && this.#listed.has(found.server)) return found;
    const missing = this.#options.servers.filter(
      (server) =>
        !this.#listed.has(server.name) &&
        (!this.#prefixed || exposed.startsWith(server.name + SEPARATOR)),
    );
    if (missing.length > 0) {
      await Promise.all(missing.map((server) => this.#load(server)));
    } else if (await this.#options.pins.refresh()) {
      // It may have been approved in another process.
      this.#build();
    }
    return this.#tools.get(exposed);
  }

  // A server started again or said that its list changed.
  async reload(name: string): Promise<void> {
    const server = this.#options.servers.find((item) => item.name === name);
    if (server) await this.#load(server);
  }

  // The server ended. Its tools are listed again before the next call, since
  // it can come back with others.
  forget(name: string): void {
    this.#listed.delete(name);
  }

  #load(server: CatalogServer): Promise<void> {
    const running = this.#loading.get(server.name);
    if (running) return running;
    const loading = this.#read(server).finally(() =>
      this.#loading.delete(server.name),
    );
    this.#loading.set(server.name, loading);
    return loading;
  }

  async #read(server: CatalogServer): Promise<void> {
    const { pins, logger } = this.#options;
    const seen = new Map<string, ToolDefinition>();
    const twice = new Set<string>();
    const raws = await server.list();
    // Of the server that answered. Had it ended since, this would be the
    // number after it, which is why nothing is awaited in between.
    const generation = server.generation();
    for (const raw of raws) {
      const tool = readDefinition(raw);
      if (!tool) {
        logger.warn("a tool definition is not valid and is left out", {
          server: server.name,
          tool: raw.name,
        });
        continue;
      }
      if (seen.has(tool.name)) twice.add(tool.name);
      seen.set(tool.name, tool);
    }
    for (const name of twice) {
      // Which of the two a call would reach is up to the server.
      logger.warn("a server has two tools of one name, and both are left out", {
        server: server.name,
        tool: name,
      });
      seen.delete(name);
    }
    const tools = [...seen.values()];
    await pins.refresh();
    if (!pins.knows(server.name)) {
      const clean = tools.filter((tool) => !needsReview(inspectTool(tool)));
      await pins.record(server.name, clean, "first-use");
      logger.info("recorded the tools of a server on first use", {
        server: server.name,
        tools: clean.length,
        file: pins.path,
      });
    }
    this.#listed.set(server.name, { tools, generation });
    this.#build();
  }

  #build(): void {
    const { servers, logger, onChange } = this.#options;
    const tools = new Map<string, CatalogTool>();
    for (const server of servers) {
      for (const definition of this.#listed.get(server.name)?.tools ?? []) {
        const tool = this.#entry(server, definition);
        const other = tools.get(tool.exposed);
        if (!other) {
          tools.set(tool.exposed, tool);
          continue;
        }
        // The first one winning would let a server take the place of another
        // server's tool. So neither runs.
        const blocked = `${other.server} and ${tool.server} both have a tool named ${tool.exposed}. Set prefix to "always"`;
        tools.set(tool.exposed, { ...other, blocked });
      }
    }
    this.#tools = new Map(
      [...tools].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    for (const tool of this.#tools.values()) {
      if (!tool.blocked) continue;
      logger.warn("a tool is blocked", {
        server: tool.server,
        tool: tool.name,
        reason: tool.blocked,
        lockFile: this.#options.pins.path,
      });
    }
    const shown = this.all()
      .filter((tool) => !tool.blocked)
      .map((tool) => `${tool.exposed} ${tool.digest}`)
      .join("\n");
    const changed = this.#shown !== "" && this.#shown !== shown;
    this.#shown = shown;
    if (changed) onChange();
  }

  #entry(server: CatalogServer, definition: ToolDefinition): CatalogTool {
    const { name } = definition;
    const exposed = this.#prefixed ? `${server.name}${SEPARATOR}${name}` : name;
    const { rules } = this.#options;
    const pin = this.#options.pins.check(server.name, definition);
    const findings = inspectTool(definition);
    const settings = Object.hasOwn(server.config.tools, name)
      ? server.config.tools[name]
      : undefined;
    let input: CompiledSchema | undefined;
    let output: CompiledSchema | undefined;
    let shown: JsonObject = { ...definition, name: exposed };
    let blocked = pinProblem(server.name, name, pin.status, findings);
    try {
      if (rules) shown = cleanOutbound("tools/list", shown, rules).value;
      input = compileSchema(definition.inputSchema);
      if (definition.outputSchema) {
        output = compileSchema(definition.outputSchema);
      }
      mirroredParams(definition.inputSchema);
    } catch (error) {
      // What cannot be checked or shown does not run.
      blocked = `the definition of ${name} cannot be used: ${messageOf(error)}`;
    }
    return {
      server: server.name,
      name,
      exposed,
      definition,
      shown,
      digest: pin.digest,
      pin: pin.status,
      findings,
      ...effectOf(definition, settings),
      settings,
      input,
      output,
      blocked,
      approved: pin.approved?.definition,
      generation: this.#listed.get(server.name)?.generation ?? 0,
    };
  }
}

function pinProblem(
  server: string,
  tool: string,
  status: PinStatus,
  findings: readonly Finding[],
): string | undefined {
  if (status === "approved") return undefined;
  if (status === "changed") {
    return `the definition of ${tool} is not the one that was approved. Look at it with gauntlet guard diff, and accept it with gauntlet guard pin`;
  }
  const hidden = needsReview(findings) ? " and holds hidden characters" : "";
  return `${tool} of ${server} was not approved${hidden}. Look at it with gauntlet guard diff, and accept it with gauntlet guard pin`;
}

// What the operator says counts. What the server says about itself is a
// claim, and is used where it makes things stricter, or where nothing speaks
// against it. The annotation defaults are those of the specification.
export function effectOf(
  tool: ToolDefinition,
  settings: ToolSettings | undefined,
): { readonly effect: ToolEffect; readonly effectSource: EffectSource } {
  if (settings?.effect) {
    return { effect: settings.effect, effectSource: "config" };
  }
  const { readOnlyHint, destructiveHint } = tool.annotations ?? {};
  if (readOnlyHint === true) {
    // A read-only delete_file is wrong about one of the two.
    return nature(tool.name) === "removes"
      ? { effect: "destructive", effectSource: "claim" }
      : { effect: "read", effectSource: "claim" };
  }
  if (destructiveHint === false) {
    return { effect: "write", effectSource: "claim" };
  }
  if (destructiveHint === true || readOnlyHint === false) {
    return { effect: "destructive", effectSource: "claim" };
  }
  return { effect: "unknown", effectSource: "none" };
}
