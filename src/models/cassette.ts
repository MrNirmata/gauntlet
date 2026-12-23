import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { KeyedMutex } from "../base/async.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { digest, isPlainObject, isRecord } from "../base/json.ts";
import { isSecret, scrubSecrets } from "../base/secrets.ts";
import { MIN_SECRET, scrub } from "./failure.ts";
import { abortError } from "./http.ts";
import { type ModelUsage, responseEvents } from "./parts.ts";
import type { CostFunction } from "./prices.ts";
import type {
  ModelClient,
  ModelEvent,
  ModelRequest,
  ModelResponse,
  StopReason,
  TextPart,
  ToolCallPart,
  Usage,
} from "./types.ts";

// The identity of a call: which model, and everything that is sent to it.
// metadata is not sent, and it is where a caller keeps the id of a run, so a
// key with it in would never be met again.
export function requestKey(model: string, request: ModelRequest): string {
  const { metadata: _, ...sent } = request;
  return digest({ model, request: digestible(sent) });
}

// A model can write half a surrogate pair, and the canonical form has no
// text for one.
function digestible(value: unknown): unknown {
  if (typeof value === "string") {
    return value.isWellFormed() ? value : { illFormed: JSON.stringify(value) };
  }
  if (Array.isArray(value)) return value.map(digestible);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, digestible(item)]),
  );
}

const FORMAT = 1;

type Cassette = {
  readonly format: typeof FORMAT;
  readonly key: string;
  readonly model: string;
  // True when a secret was replaced. The replay is then not what the model
  // said.
  readonly redacted: boolean;
  // For people. The key was made from the request as it was sent.
  readonly request: unknown;
  // In the order they came. The same request asked again gets the next one.
  readonly responses: readonly ModelResponse[];
};

export type RecordingOptions = {
  readonly dir: string;
  // Text that is replaced before anything is written. The API key is not in
  // a request, but a tool result can hold one.
  readonly secrets: readonly string[];
};

// Requests one recorder can tell apart.
export const MAX_RECORDED_KEYS = 100_000;

// Passes every call on and keeps the answer. Only answers: an error is thrown
// to the caller and not recorded.
export class RecordingModel implements ModelClient {
  readonly id: string;
  readonly #inner: ModelClient;
  readonly #options: RecordingOptions;
  readonly #files = new KeyedMutex();
  readonly #started = new Set<string>();

  constructor(inner: ModelClient, options: RecordingOptions) {
    if (options.secrets.some((secret) => secret.length < MIN_SECRET)) {
      throw new GauntletError(
        "invalid-argument",
        `a secret shorter than ${MIN_SECRET} characters cannot be told from ordinary text`,
      );
    }
    this.id = inner.id;
    this.#inner = inner;
    this.#options = options;
  }

  async generate(
    request: ModelRequest,
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    const response = await this.#inner.generate(request, signal);
    await this.#record(request, response);
    return response;
  }

  async *stream(
    request: ModelRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<ModelEvent, void, void> {
    for await (const event of this.#inner.stream(request, signal)) {
      // Before the caller sees the end. A run that finished has its cassette.
      if (event.type === "done") await this.#record(request, event.response);
      yield event;
    }
  }

  cost(usage: Usage): number | undefined {
    return this.#inner.cost(usage);
  }

  async #record(request: ModelRequest, response: ModelResponse): Promise<void> {
    const key = requestKey(this.id, request);
    const { dir, secrets } = this.#options;
    await this.#files.run(key, async () => {
      // The first answer of this recorder replaces what an earlier session
      // left. Recording twice then gives the same cassette and not a longer
      // one.
      const again = this.#started.has(key);
      if (!again && this.#started.size >= MAX_RECORDED_KEYS) {
        throw new GauntletError(
          "limit-exceeded",
          `more than ${MAX_RECORDED_KEYS} different requests in one recording`,
        );
      }
      const before = again ? await readCassette(dir, key) : undefined;
      const { metadata: _, ...sent } = request;
      let redacted = before?.redacted ?? false;
      const hide = (): string => {
        redacted = true;
        return "[redacted]";
      };
      const clean = (value: unknown): unknown => {
        if (typeof value === "string") {
          // The second pass is for a secret nobody listed.
          const text = scrubSecrets(
            scrub(value, secrets, Number.POSITIVE_INFINITY),
          );
          redacted ||= text !== value;
          return text;
        }
        if (Array.isArray(value)) return value.map(clean);
        if (!isRecord(value)) return value;
        return Object.fromEntries(
          Object.entries(value).map(([name, item]) => [
            clean(name),
            typeof item === "string" && isSecret(name, item)
              ? hide()
              : clean(item),
          ]),
        );
      };
      const cleaned = clean({ request: sent, response });
      if (!isRecord(cleaned)) return;
      await writeCassette(dir, {
        format: FORMAT,
        key,
        model: this.id,
        redacted,
        request: cleaned.request,
        responses: [
          ...(before?.responses ?? []),
          readResponse(cleaned.response, key),
        ],
      });
      this.#started.add(key);
    });
  }
}

export type ReplayOptions = {
  // The id the cassettes were recorded under.
  readonly id: string;
  readonly dir: string;
  readonly cost?: CostFunction;
  // Asked on a miss. Without it the replay is strict, and a miss is an
  // error.
  readonly onMiss?: ModelClient;
};

export class ReplayModel implements ModelClient {
  readonly id: string;
  readonly #options: ReplayOptions;
  readonly #played = new Map<string, number>();

  constructor(options: ReplayOptions) {
    this.id = options.id;
    this.#options = options;
  }

  async generate(
    request: ModelRequest,
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    const found = await this.#play(request, signal);
    return "content" in found ? found : found.generate(request, signal);
  }

  async *stream(
    request: ModelRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<ModelEvent, void, void> {
    const found = await this.#play(request, signal);
    if ("content" in found) yield* responseEvents(found);
    else yield* found.stream(request, signal);
  }

  cost(usage: Usage): number | undefined {
    return this.#options.cost?.(usage);
  }

  // The recorded response, or the client to ask in its place.
  async #play(
    request: ModelRequest,
    signal: AbortSignal | undefined,
  ): Promise<ModelResponse | ModelClient> {
    if (signal?.aborted) throw abortError(signal);
    const { dir, onMiss } = this.#options;
    const key = requestKey(this.id, request);
    const cassette = await readCassette(dir, key);
    const turn = this.#played.get(key) ?? 0;
    const response = cassette?.responses[turn];
    if (response) {
      // Only keys that have a file get here, so the map is no larger than
      // the directory.
      this.#played.set(key, turn + 1);
      return response;
    }
    if (onMiss) return onMiss;
    throw new GauntletError(
      "not-found",
      cassette
        ? `${this.id}: request ${key} was recorded ${turn} times and is asked for once more`
        : `${this.id}: no recording of request ${key} in ${dir}`,
      { details: { key } },
    );
  }
}

function cassettePath(dir: string, key: string): string {
  return path.join(dir, `${key}.json`);
}

async function writeCassette(dir: string, cassette: Cassette): Promise<void> {
  await mkdir(dir, { recursive: true });
  const file = cassettePath(dir, cassette.key);
  // Whole or not at all: an eval that is killed leaves no half cassette.
  const draft = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(draft, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(cassette, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(draft, file);
  } catch (error) {
    await rm(draft, { force: true });
    throw new GauntletError(
      "unavailable",
      `could not write ${file}: ${messageOf(error)}`,
      { retryable: false, cause: error },
    );
  }
}

async function readCassette(
  dir: string,
  key: string,
): Promise<Cassette | undefined> {
  const file = cassettePath(dir, key);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return undefined;
    throw new GauntletError(
      "unavailable",
      `could not read ${file}: ${messageOf(error)}`,
      { retryable: false, cause: error },
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw corrupt(key, "is not JSON");
  }
  if (!isRecord(value) || value.format !== FORMAT || value.key !== key) {
    throw corrupt(key, `is not a cassette of format ${FORMAT} for this key`);
  }
  if (!Array.isArray(value.responses) || typeof value.model !== "string") {
    throw corrupt(key, "has no responses");
  }
  return {
    format: FORMAT,
    key,
    model: value.model,
    redacted: value.redacted === true,
    request: value.request,
    responses: value.responses.map((item) => readResponse(item, key)),
  };
}

function corrupt(key: string, problem: string): GauntletError {
  return new GauntletError("corrupt", `cassette ${key} ${problem}`);
}

const STOPS: readonly StopReason[] = [
  "end",
  "tool-calls",
  "length",
  "refusal",
  "other",
];

function readResponse(value: unknown, key: string): ModelResponse {
  if (!isRecord(value) || !isRecord(value.usage)) {
    throw corrupt(key, "has a response without usage");
  }
  const stop = STOPS.find((item) => item === value.stop);
  if (!stop || typeof value.model !== "string") {
    throw corrupt(key, "has a response without stop or model");
  }
  if (!Array.isArray(value.content)) {
    throw corrupt(key, "has a response without content");
  }
  const content = value.content.map((part: unknown) => {
    const read = readPart(part);
    if (!read) throw corrupt(key, "has a part that is not one");
    return read;
  });
  const usage = value.usage;
  const count = (name: string): number => {
    const amount = usage[name];
    if (typeof amount !== "number" || !(amount >= 0)) {
      throw corrupt(key, `has no ${name}`);
    }
    return amount;
  };
  const counted: ModelUsage = {
    inputTokens: count("inputTokens"),
    outputTokens: count("outputTokens"),
    cachedInputTokens: count("cachedInputTokens"),
    ...(usage.cacheWriteInputTokens === undefined
      ? {}
      : { cacheWriteInputTokens: count("cacheWriteInputTokens") }),
  };
  return { content, stop, usage: counted, model: value.model };
}

function readPart(part: unknown): TextPart | ToolCallPart | undefined {
  if (!isRecord(part)) return undefined;
  const { type, text, id, name, rawArguments } = part;
  if (type === "text" && typeof text === "string") return { type, text };
  if (
    type === "tool-call" &&
    typeof id === "string" &&
    typeof name === "string" &&
    typeof rawArguments === "string"
  ) {
    return { type, id, name, rawArguments };
  }
  return undefined;
}
