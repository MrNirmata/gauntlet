import { GauntletError } from "../base/errors.ts";
import { digest, isRecord, type JsonObject } from "../base/json.ts";
import type { GuardConfig } from "./config.ts";
import { cleanOutbound, deliver } from "./outbound.ts";
import {
  type PassThroughDeps,
  type PassThroughOptions,
  passThrough,
} from "./pass-through.ts";
import { ERROR, RpcFailure } from "./protocol.ts";
import type { ResultRules } from "./response.ts";
import type { Session } from "./session.ts";
import { MAX_ITEMS, type Upstream } from "./upstream.ts";

// How the lists of the specification are called.
const LISTS = {
  "resources/list": { capability: "resources", field: "resources" },
  "resources/templates/list": {
    capability: "resources",
    field: "resourceTemplates",
  },
  "prompts/list": { capability: "prompts", field: "prompts" },
} as const;

export type ListMethod = keyof typeof LISTS;

export function isListMethod(method: string): method is ListMethod {
  return Object.hasOwn(LISTS, method);
}

const MAX_KNOWN = 20_000;
const SEPARATOR = "__";

// Resources and prompts, which a switch lets through or not. There is no rule
// of the policy for them.
export class Passage {
  readonly #deps: PassThroughDeps;
  readonly #config: GuardConfig;
  readonly #upstreams: ReadonlyMap<string, Upstream>;
  // Which server a resource was listed by.
  readonly #owners = new Map<string, string>();

  constructor(deps: PassThroughDeps) {
    this.#deps = deps;
    this.#config = deps.config;
    this.#upstreams = deps.upstreams;
  }

  // Observing blocks nothing, and the journal says that it would have.
  allows(kind: "resources" | "prompts"): boolean {
    return this.#config.passThrough[kind] || this.#config.mode === "observe";
  }

  get #rules(): ResultRules {
    const { maxBytes, hidden, redactSecrets } = this.#config.results;
    return { maxBytes, hidden, redactSecrets, patterns: [] };
  }

  // All of them on one page. A list is bounded where it is read.
  async list(session: Session, method: ListMethod): Promise<JsonObject> {
    const { capability, field } = LISTS[method];
    this.#require(capability, method);
    const items: JsonObject[] = [];
    for (const [name, upstream] of this.#upstreams) {
      if (!(await upstream.supports(capability))) continue;
      for (const item of await upstream.list(method, field)) {
        if (method === "resources/list" && typeof item.uri === "string") {
          this.#own(item.uri, name);
        }
        items.push(
          method === "prompts/list" && this.#several
            ? { ...item, name: `${name}${SEPARATOR}${item.name}` }
            : item,
        );
      }
    }
    if (items.length > MAX_ITEMS) {
      throw new GauntletError(
        "limit-exceeded",
        `the servers list more than ${MAX_ITEMS} ${field}`,
      );
    }
    const shown =
      this.#config.mode === "observe"
        ? { [field]: items }
        : cleanOutbound(method, { [field]: items }, this.#rules).value;
    return deliver(session, method, shown).value;
  }

  async read(
    session: Session,
    params: JsonObject,
    options: PassThroughOptions,
  ): Promise<JsonObject> {
    this.#require("resources", "resources/read");
    const { uri } = params;
    if (typeof uri !== "string") {
      throw new RpcFailure(ERROR.invalidParams, "uri must be a string");
    }
    const [only] = this.#upstreams.keys();
    const server = this.#several ? this.#owners.get(digest(uri)) : only;
    if (server === undefined) {
      throw new RpcFailure(
        ERROR.invalidParams,
        "No server has listed this resource",
      );
    }
    return passThrough(this.#deps, session, options, server, "resources/read", {
      uri,
    });
  }

  async prompt(
    session: Session,
    params: JsonObject,
    options: PassThroughOptions,
  ): Promise<JsonObject> {
    this.#require("prompts", "prompts/get");
    const { name, arguments: args } = params;
    if (typeof name !== "string") {
      throw new RpcFailure(ERROR.invalidParams, "name must be a string");
    }
    const [only = ""] = this.#upstreams.keys();
    const at = name.indexOf(SEPARATOR);
    const server = this.#several ? name.slice(0, Math.max(0, at)) : only;
    if (!this.#upstreams.has(server)) {
      throw new RpcFailure(ERROR.invalidParams, "Unknown prompt");
    }
    const own = this.#several ? name.slice(at + SEPARATOR.length) : name;
    return passThrough(this.#deps, session, options, server, "prompts/get", {
      name: own,
      ...(isRecord(args) ? { arguments: args as JsonObject } : {}),
    });
  }

  get #several(): boolean {
    return this.#upstreams.size > 1;
  }

  #own(uri: string, server: string): void {
    const key = digest(uri);
    // The first to list it keeps it, so that no server takes over a resource
    // of another.
    if (this.#owners.has(key) || this.#owners.size >= MAX_KNOWN) return;
    this.#owners.set(key, server);
  }

  #require(kind: "resources" | "prompts", method: string): void {
    if (this.allows(kind)) return;
    throw new RpcFailure(ERROR.methodNotFound, `Method not found: ${method}`);
  }
}
