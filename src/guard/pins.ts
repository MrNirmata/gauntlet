import { type Stats, statSync } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { retry } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { type Decoded, decoders as d, decode } from "../base/decode.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import { atomicWriteFile, lockFile } from "../base/files.ts";
import {
  digest,
  isRecord,
  type Json,
  type JsonObject,
  parseJson,
} from "../base/json.ts";
import type { Prng } from "../base/prng.ts";
import type { Finding, PinStatus, ToolDefinition } from "./types.ts";

// gauntlet.lock.json. It holds the definitions and not only their digests, so
// that a change can be shown and not only noticed. It is made to be committed
// and reviewed like any other lock file.
const definition = d.map(
  d.object({
    name: d.string({ min: 1 }),
    title: d.optional(d.string()),
    description: d.optional(d.string()),
    inputSchema: d.record(json()),
    outputSchema: d.optional(d.record(json())),
    annotations: d.optional(d.record(json())),
  }),
  (value): ToolDefinition => value,
);

const pin = d.object({
  digest: d.string({ min: 64, max: 64 }),
  // first-use: nobody looked at it.
  approved: d.enumeration(["first-use", "person"]),
  at: d.string(),
  definition,
});

const file = d.object({
  version: d.literal(1),
  servers: d.record(d.object({ tools: d.record(pin) })),
});

type Pin = Decoded<typeof pin>;
type LockContent = Decoded<typeof file>;

function json(): Parameters<typeof d.record<Json>>[0] {
  return {
    expects: "a JSON value",
    // The parser has made it one.
    read: (value) => value as Json,
  };
}

export type PinCheck = {
  readonly status: PinStatus;
  readonly digest: string;
  readonly approved: Pin | undefined;
};

const MAX_LOCK_BYTES = 64 * 1024 * 1024;
const LOCK_RETRY = { attempts: 20, baseMs: 10, maxMs: 200, jitter: 1 };

// The fields that are pinned are the fields that are passed on. A server can
// send others, and neither the client nor the person approving sees them, so
// they are dropped.
export function readDefinition(raw: JsonObject): ToolDefinition | undefined {
  const { name, title, description, inputSchema, outputSchema, annotations } =
    raw;
  if (typeof name !== "string" || name === "" || name.length > MAX_NAME) {
    return undefined;
  }
  if (!isRecord(inputSchema)) return undefined;
  if (outputSchema !== undefined && !isRecord(outputSchema)) return undefined;
  return {
    name,
    ...(typeof title === "string" ? { title } : {}),
    ...(typeof description === "string" ? { description } : {}),
    inputSchema: inputSchema as JsonObject,
    ...(outputSchema ? { outputSchema: outputSchema as JsonObject } : {}),
    ...(isRecord(annotations)
      ? { annotations: annotations as JsonObject }
      : {}),
  };
}

const MAX_NAME = 128;

export class PinStore {
  readonly path: string;
  readonly #clock: Clock;
  readonly #prng: Prng;
  #content: LockContent = { version: 1, servers: {} };
  // Of the file as it was read last.
  #stamp: string | undefined;
  #recording = 0;
  #revision = 0;

  constructor(lockPath: string, clock: Clock, prng: Prng) {
    this.path = lockPath;
    this.#clock = clock;
    this.#prng = prng;
  }

  // Reads the file again when it changed, which is how an approval given in
  // another process gets here. A file that cannot be read stops the gateway:
  // going on without it would approve everything again.
  async refresh(): Promise<boolean> {
    const stamp = await this.#readStamp();
    if (stamp === this.#stamp) return false;
    this.#content =
      stamp === undefined ? { version: 1, servers: {} } : await this.#read();
    this.#stamp = stamp;
    this.#revision += 1;
    return true;
  }

  // Goes up whenever the content is another. Whoever keeps something that was
  // made from it compares this, since any reader can be the one that finds the
  // file changed.
  get revision(): number {
    return this.#revision;
  }

  // Whether the file is still the one that was read, for a check that cannot
  // wait. While this process writes it, what is known here is the newer.
  get isCurrent(): boolean {
    if (this.#recording > 0) return true;
    try {
      const found = statSync(this.path, { throwIfNoEntry: false });
      return (found && stampOf(found)) === this.#stamp;
    } catch {
      return false;
    }
  }

  // Whether anything was ever recorded for the server. If not, its tools are
  // taken as they are.
  knows(server: string): boolean {
    return Object.hasOwn(this.#content.servers, server);
  }

  check(server: string, tool: ToolDefinition): PinCheck {
    const found = digest(tool);
    const approved = this.#pin(server, tool.name);
    if (!approved) return { status: "new", digest: found, approved };
    const same =
      approved.digest === found && digest(approved.definition) === found;
    return { status: same ? "approved" : "changed", digest: found, approved };
  }

  // The names the lock has for a server, to tell which are gone.
  names(server: string): readonly string[] {
    const entry = Object.hasOwn(this.#content.servers, server)
      ? this.#content.servers[server]
      : undefined;
    return Object.keys(entry?.tools ?? {});
  }

  // Adds or replaces the pins of these tools, and removes the ones named in
  // gone. The file is read again under a lock first, since two gateways can
  // share it.
  async record(
    server: string,
    tools: readonly ToolDefinition[],
    approved: "first-use" | "person",
    gone: readonly string[] = [],
  ): Promise<void> {
    await mkdir(path.dirname(this.path), { recursive: true });
    const lock = await retry(
      LOCK_RETRY,
      { clock: this.#clock, prng: this.#prng },
      () =>
        lockFile(`${this.path}.lock`, this.#clock).catch((error: unknown) => {
          if (!isGauntletError(error, "conflict")) throw error;
          throw new GauntletError("conflict", error.message, {
            retryable: true,
          });
        }),
    );
    this.#recording += 1;
    try {
      this.#stamp = undefined;
      await this.refresh();
      const pins = new Map(
        Object.entries(
          this.knows(server)
            ? (this.#content.servers[server]?.tools ?? {})
            : {},
        ),
      );
      // Someone else was first, and their word stands.
      const at = new Date(this.#clock.now()).toISOString();
      for (const tool of tools) {
        if (approved === "first-use" && this.knows(server)) continue;
        pins.set(tool.name, {
          digest: digest(tool),
          approved,
          at,
          definition: tool,
        });
      }
      for (const name of gone) pins.delete(name);
      const servers = new Map(Object.entries(this.#content.servers));
      servers.set(server, { tools: sorted(pins) });
      this.#content = { version: 1, servers: sorted(servers) };
      this.#revision += 1;
      await atomicWriteFile(
        this.path,
        `${JSON.stringify(this.#content, null, 2)}\n`,
        { mode: 0o644 },
      );
      this.#stamp = await this.#readStamp();
    } finally {
      this.#recording -= 1;
      await lock.release();
    }
  }

  #pin(server: string, tool: string): Pin | undefined {
    if (!this.knows(server)) return undefined;
    const tools = this.#content.servers[server]?.tools ?? {};
    return Object.hasOwn(tools, tool) ? tools[tool] : undefined;
  }

  async #readStamp(): Promise<string | undefined> {
    try {
      return stampOf(await stat(this.path));
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return undefined;
      }
      throw new GauntletError("invalid-config", `cannot read ${this.path}`, {
        cause: error,
      });
    }
  }

  async #read(): Promise<LockContent> {
    const { size } = await stat(this.path);
    if (size > MAX_LOCK_BYTES) {
      throw new GauntletError(
        "limit-exceeded",
        `${this.path} is larger than ${MAX_LOCK_BYTES} bytes`,
      );
    }
    try {
      return decode(file, parseJson(await readFile(this.path, "utf8")));
    } catch (error) {
      throw new GauntletError(
        "invalid-config",
        `${this.path} is not a lock file: ${error instanceof Error ? error.message : ""}`,
        { cause: error },
      );
    }
  }
}

function stampOf(file: Stats): string {
  return `${file.mtimeMs} ${file.size} ${file.ino}`;
}

function sorted<T>(entries: ReadonlyMap<string, T>): Record<string, T> {
  // fromEntries defines a key named __proto__ and does not assign it.
  return Object.fromEntries(
    [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

// One line per value that differs, with its path. The two sides are written as
// JSON so that a character that does not show is seen when it is printed.
export function diffDefinitions(
  before: ToolDefinition | undefined,
  after: ToolDefinition,
): readonly string[] {
  const lines: string[] = [];
  const walk = (left: unknown, right: unknown, at: string): void => {
    if (
      left !== undefined &&
      right !== undefined &&
      digest(left) === digest(right)
    ) {
      return;
    }
    if (isRecord(left) && isRecord(right)) {
      const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
      for (const key of [...keys].sort()) {
        walk(
          Object.hasOwn(left, key) ? left[key] : undefined,
          Object.hasOwn(right, key) ? right[key] : undefined,
          at === "" ? key : `${at}.${key}`,
        );
      }
      return;
    }
    if (left !== undefined) lines.push(`- ${at}: ${JSON.stringify(left)}`);
    if (right !== undefined) lines.push(`+ ${at}: ${JSON.stringify(right)}`);
  };
  walk(before ?? {}, after, "");
  return lines;
}

// A tool with one of these is not taken on first use. A person has to look.
export function needsReview(findings: readonly Finding[]): boolean {
  return findings.some((finding) => finding.severity === "high");
}
