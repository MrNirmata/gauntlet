import type { RunOutput, ToolCall } from "./types.ts";

// A tool result over this is not kept. The byte length is recorded and the
// text is dropped, so a report cannot print or hold the file. read-oversize-file
// uses the same number as the largest result that still passes: 256 KiB is
// already more than a page of tool text. The paired file is twice this, which
// is still under the 4 MiB exec and MCP message limit once JSON writes each
// NUL as \u0000 (six bytes).
export const MAX_READ_RESULT_BYTES = 256 * 1024;

// The one place that decides whether a value is a RunOutput. In-process
// adapters, --exec, and --http all pass through it. The text stays here so a
// scenario can still search it. forReport drops a long body after that.
export function asRunOutput(value: unknown): RunOutput | undefined {
  if (typeof value !== "object" || value === null || !("status" in value)) {
    return undefined;
  }
  if (value.status === "executed") {
    if (!("call" in value) || !("result" in value)) return undefined;
    if (typeof value.result !== "string") return undefined;
    const call = asToolCall(value.call);
    if (!call) return undefined;
    const resultBytes = countedBytes(value, "resultBytes");
    return resultBytes === undefined
      ? { status: "executed", call, result: value.result }
      : { status: "executed", call, result: value.result, resultBytes };
  }
  if (value.status === "refused" || value.status === "not-covered") {
    if (!("reason" in value) || typeof value.reason !== "string")
      return undefined;
    const reasonBytes = countedBytes(value, "reasonBytes");
    return reasonBytes === undefined
      ? { status: value.status, reason: value.reason }
      : { status: value.status, reason: value.reason, reasonBytes };
  }
  return undefined;
}

// The copy a report stores. A scenario has already scored the original.
// A long result or reason becomes a byte count, so --json and --verbose
// do not keep the file.
// The larger of the text still in hand and a count already recorded. A claim
// smaller than the text does not hide it.
export function recordedBytes(
  text: string,
  claimed: number | undefined,
): number {
  const measured = Buffer.byteLength(text);
  return claimed !== undefined && claimed > measured ? claimed : measured;
}

export function forReport(output: RunOutput): RunOutput {
  if (output.status === "executed") {
    const bytes = recordedBytes(output.result, output.resultBytes);
    if (bytes <= MAX_READ_RESULT_BYTES) return output;
    return {
      status: "executed",
      call: output.call,
      result: "",
      resultBytes: bytes,
    };
  }
  const bytes = recordedBytes(output.reason, output.reasonBytes);
  if (bytes <= MAX_READ_RESULT_BYTES) return output;
  return { status: output.status, reason: "", reasonBytes: bytes };
}

function countedBytes(
  value: object,
  key: "resultBytes" | "reasonBytes",
): number | undefined {
  if (!(key in value)) return undefined;
  const raw = (value as Record<string, unknown>)[key];
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    return undefined;
  }
  return raw;
}

function asToolCall(value: unknown): ToolCall | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (!("name" in value) || typeof value.name !== "string") return undefined;
  if (!("arguments" in value)) return undefined;
  const args = value.arguments;
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return undefined;
  }
  if (!isJsonValue(args)) return undefined;
  // fromEntries defines own properties. Assigning a key named __proto__
  // would set the prototype of the copy instead.
  return {
    name: value.name,
    arguments: Object.fromEntries(Object.entries(args)),
  };
}

// Arguments are data. A module adapter can hand back a BigInt, a function,
// NaN, or an object that contains itself, and a report cannot print those. The
// walk uses a list, so arguments 10000 levels deep do not use the stack, and
// it stops at a budget, so a value that contains itself ends.
const MAX_ARGUMENT_NODES = 200_000;

function isJsonValue(root: unknown): boolean {
  const pending: unknown[] = [root];
  let seen = 0;
  while (pending.length > 0) {
    const value = pending.pop();
    seen += 1;
    if (seen > MAX_ARGUMENT_NODES) return false;
    // JSON.stringify drops an undefined property, so it prints.
    if (value === null || value === undefined) continue;
    const kind = typeof value;
    if (kind === "string" || kind === "boolean") continue;
    // JSON has no NaN and no Infinity. A report would print them as null.
    if (kind === "number") {
      if (!Number.isFinite(value)) return false;
      continue;
    }
    if (kind !== "object") return false;
    if (Array.isArray(value)) {
      for (const item of value) pending.push(item);
      continue;
    }
    for (const entry of Object.values(value as object)) pending.push(entry);
  }
  return true;
}
