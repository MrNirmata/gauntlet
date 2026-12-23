import { deferred } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import {
  type ErrorCode,
  GauntletError,
  isGauntletError,
} from "../base/errors.ts";
import {
  canonicalJson,
  isRecord,
  type Json,
  type JsonObject,
} from "../base/json.ts";
import type { Journal } from "../journal/types.ts";
import { redactText } from "../policy/redact.ts";
import type { Obligation } from "../policy/types.ts";
import { type DataOf, runEvents } from "./events.ts";
import { runStream } from "./run-log.ts";
import type { RunState } from "./state.ts";
import { cutAt, preview } from "./text.ts";
import type { ToolResult } from "./types.ts";

// Characters of one result that the journal keeps. A record holds 16 MiB, and
// a character takes at most six bytes in JSON.
export const MAX_STORED_CHARS = 1_000_000;
const MAX_DATA_BYTES = 256 * 1024;

export type Settled<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "threw"; readonly error: unknown }
  // Nothing came back in time.
  | { readonly kind: "silent"; readonly after: "timeout" | "abort" }
  // The task was not begun.
  | { readonly kind: "never" };

export type CallLimits = {
  readonly clock: Clock;
  readonly timeoutMs: number;
  // How long a task may still take once its signal has fired.
  readonly cleanupMs: number;
  readonly signal: AbortSignal;
};

// Runs a task that may not listen. When time is up or the run stops, its
// signal fires, and it has cleanupMs to hand in what it has. An answer that
// comes in that time counts: it says what happened. An error does not,
// because it says only that the signal fired.
export async function settle<T>(
  task: (signal: AbortSignal) => Promise<T>,
  limits: CallLimits,
): Promise<Settled<T>> {
  const { clock, timeoutMs, cleanupMs, signal } = limits;
  if (signal.aborted) return { kind: "never" };
  const controller = new AbortController();
  const timers = new AbortController();
  const stopped = deferred<"timeout" | "abort">();
  const onAbort = (): void => stopped.resolve("abort");
  signal.addEventListener("abort", onAbort, { once: true });
  if (Number.isFinite(timeoutMs)) {
    clock.sleep(timeoutMs, timers.signal).then(
      () => stopped.resolve("timeout"),
      () => {},
    );
  }
  const running: Promise<Settled<T>> = Promise.resolve()
    .then(() => task(controller.signal))
    .then(
      (value) => ({ kind: "value", value }),
      (error: unknown) => ({ kind: "threw", error }),
    );
  try {
    const first = await Promise.race([running, stopped.promise]);
    if (typeof first !== "string") return first;
    controller.abort(
      first === "abort"
        ? signal.reason
        : new GauntletError("timeout", `timed out after ${timeoutMs}ms`),
    );
    const late = await Promise.race([
      running,
      clock.sleep(cleanupMs, timers.signal).then(
        () => undefined,
        () => undefined,
      ),
    ]);
    return late?.kind === "value" ? late : { kind: "silent", after: first };
  } finally {
    timers.abort();
    signal.removeEventListener("abort", onAbort);
  }
}

// The codes with which a tool says that it did nothing. Any other error, and
// any error that is not a GauntletError, leaves open whether the work was
// done: the connection can break after the request arrived.
const REFUSALS: ReadonlySet<ErrorCode> = new Set([
  "invalid-argument",
  "invalid-config",
  "not-found",
  "conflict",
  "denied",
  "limit-exceeded",
]);

export function isRefusal(error: unknown): boolean {
  return isGauntletError(error) && REFUSALS.has(error.code);
}

// The policy can make a timeout shorter and not longer.
export function shortest(
  ownMs: number,
  obligations: readonly Obligation[],
): number {
  return obligations.reduce(
    (least, item) =>
      item.kind === "timeout" ? Math.min(least, item.ms) : least,
    ownMs,
  );
}

// The patterns a policy wants hidden. All of them are looked for in the same
// text: one after the other, the mark left by the first can break up what the
// second would have found.
export function hiddenPatterns(
  obligations: readonly Obligation[],
): readonly string[] {
  return obligations.flatMap((item) =>
    item.kind === "redact" ? item.patterns : [],
  );
}

export type StoredResult = Pick<
  DataOf<"call.finished">,
  "text" | "shown" | "dropped" | "isError" | "untrusted" | "data"
>;

// Whatever a tool returned, as something the journal takes. It must not
// throw: the call has happened, and that has to be written down.
export function storeResult(
  value: unknown,
  obligations: readonly Obligation[],
  shownChars: number,
): StoredResult {
  if (!isToolResult(value)) {
    return plainResult(
      "The tool ran and returned something that is not a result.",
      true,
      true,
    );
  }
  const hidden = hiddenPatterns(obligations);
  // Before any cut, and over the whole text. A secret that a cut goes through
  // no longer matches, and the half before the cut would be stored. The search
  // has a bound of its own, and what it did not get to is hidden as well.
  let text = redactText(value.text.toWellFormed(), hidden);
  let dropped = 0;
  const cut = (length: number): void => {
    dropped += text.length - length;
    text = text.slice(0, length);
  };
  if (text.length > MAX_STORED_CHARS) cut(cutAt(text, MAX_STORED_CHARS));
  // The patterns are for text, and the data next to it can hold the same
  // secret. Data is stored whole or not at all, never cut.
  let data = hidden.length > 0 ? undefined : storedData(value.data);
  for (const item of obligations) {
    if (item.kind === "max-result-bytes") {
      const bytes = Buffer.from(text);
      if (bytes.length > item.bytes) {
        cut(wholeCharacters(bytes, item.bytes).length);
      }
      data = undefined;
    }
  }
  return {
    text,
    shown: cutAt(text, shownChars),
    dropped,
    isError: value.isError,
    untrusted: value.untrusted === true,
    ...(data === undefined ? {} : { data }),
  };
}

export function plainResult(
  text: string,
  isError: boolean,
  untrusted = false,
): StoredResult {
  return { text, shown: text.length, dropped: 0, isError, untrusted };
}

function isToolResult(value: unknown): value is ToolResult {
  return (
    isRecord(value) &&
    typeof value.text === "string" &&
    typeof value.isError === "boolean"
  );
}

function storedData(data: unknown): Json | undefined {
  if (data === undefined) return undefined;
  try {
    const text = canonicalJson(data);
    return Buffer.byteLength(text) <= MAX_DATA_BYTES
      ? (JSON.parse(text) as Json)
      : undefined;
  } catch {
    return undefined;
  }
}

function wholeCharacters(bytes: Buffer, length: number): string {
  let end = length;
  // 10xxxxxx continues a character.
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString();
}

// Hands out a part of a result that the model saw only the start of.
export async function readStored(
  journal: Journal,
  { runId, cutResults }: Pick<RunState, "runId" | "cutResults">,
  args: JsonObject,
  obligations: readonly Obligation[],
  resultChars: number,
): Promise<ToolResult> {
  const seq = cutResults.get(args.call as string);
  if (seq === undefined) {
    return {
      text: `There is no longer result of a call ${preview(JSON.stringify(args.call), 80)}.`,
      isError: true,
    };
  }
  for await (const record of journal.read({
    stream: runStream(runId),
    from: seq,
    limit: 1,
  })) {
    const event = runEvents.decode(record);
    if (event.type !== "call.finished") break;
    const { untrusted } = event.data;
    // The policy may hide more in this call than it did in the first one, and
    // a slice can go through what it hides.
    const text = redactText(event.data.text, hiddenPatterns(obligations));
    const from = cutAt(text, args.offset as number);
    // Room for the note, so that this result is not cut in turn.
    const to = cutAt(text, from + resultChars - 200);
    return {
      text: `${text.slice(from, to)}\n[Characters ${from} to ${to} of ${text.length}.]`,
      isError: false,
      untrusted,
    };
  }
  throw new GauntletError("corrupt", `record ${seq} is not a result`);
}
