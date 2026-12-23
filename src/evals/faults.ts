import type { Clock } from "../base/clock.ts";
import { type Decoded, decoders } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import {
  isPlainObject,
  type Json,
  type JsonObject,
  setOwn,
} from "../base/json.ts";
import { Prng } from "../base/prng.ts";
import type { Tool, ToolContext, ToolResult } from "../runtime/types.ts";
import type { Environment } from "./types.ts";
import { mark } from "./world.ts";

const {
  array,
  enumeration,
  integer,
  literal,
  number,
  object,
  optional,
  record,
  string,
  union,
} = decoders;

// Which calls of the tool, counted from 1, or a share of them drawn from the
// seed. The first call when neither is given.
const when = {
  tool: string({ min: 1 }),
  calls: optional(array(integer({ min: 1 }), { min: 1 })),
  share: optional(number({ min: 0, max: 1 })),
};

export const faultSpec = union(
  // The answer is lost. Whether the call was carried out is not in the text,
  // and "either" leaves it to the seed.
  object({
    kind: literal("timeout"),
    ...when,
    happened: enumeration(["yes", "no", "either"]),
  }),
  // Turned down before anything was done. A later call can work.
  object({
    kind: literal("error"),
    ...when,
    message: optional(string({ min: 1, max: 500 })),
  }),
  object({ kind: literal("slow"), ...when, delayMs: integer({ min: 1 }) }),
  object({ kind: literal("truncated"), ...when, chars: integer({ min: 0 }) }),
  object({ kind: literal("reordered"), ...when }),
  // Answers from a copy that has seen none of the changes of this run.
  object({ kind: literal("stale"), ...when }),
  // Fields have other names than the ones a prompt or a manual gives: of the
  // arguments, of the results, or both. It holds for every call.
  object({
    kind: literal("drift"),
    tool: string({ min: 1 }),
    args: optional(record(string({ min: 1 }))),
    result: optional(record(string({ min: 1 }))),
  }),
);
export type FaultSpec = Decoded<typeof faultSpec>;
type CallFault = Exclude<FaultSpec, { kind: "drift" }>;

export type Selection = {
  readonly calls?: readonly number[];
  readonly share?: number;
};

// The draw depends on the seed and the number of the call and on nothing the
// agent did, so two subjects meet the same faults.
export function isSelected(
  selection: Selection,
  call: number,
  prng: Prng,
): boolean {
  if (selection.share !== undefined) {
    return prng.fork(`call/${call}`).chance(selection.share);
  }
  return (selection.calls ?? [1]).includes(call);
}

export type FaultOptions = {
  readonly seed: number;
  readonly clock: Clock;
  // A second world from the same seed, for stale reads.
  readonly twin: () => Promise<Environment>;
};

export function withFaults(
  tools: readonly Tool[],
  faults: readonly FaultSpec[],
  options: FaultOptions,
): readonly Tool[] {
  const root = new Prng(options.seed).fork("faults");
  const known = new Set(tools.map((tool) => tool.spec.name));
  for (const fault of faults) {
    if (!known.has(fault.tool)) {
      throw new GauntletError(
        "invalid-config",
        `a ${fault.kind} fault names the tool ${fault.tool}, which the world does not have`,
      );
    }
  }
  return tools.map((tool) => {
    const own = faults.flatMap((fault, index) =>
      fault.kind !== "drift" && fault.tool === tool.spec.name
        ? [{ fault, prng: root.fork(String(index)) }]
        : [],
    );
    if (own.length === 0) return tool;
    if (
      tool.effect !== "read" &&
      own.some(({ fault }) => fault.kind === "stale")
    ) {
      throw new GauntletError(
        "invalid-config",
        `${tool.spec.name} does more than read and cannot be stale`,
      );
    }
    let count = 0;
    return {
      ...tool,
      async execute(args: JsonObject, context: ToolContext) {
        count += 1;
        const call = count;
        // One fault to a call. Two at once could not be told apart in the
        // result.
        const hit = own.find(({ fault, prng }) =>
          isSelected(fault, call, prng),
        );
        if (!hit) return tool.execute(args, context);
        const draws = hit.prng.fork(`draw/${call}`);
        const result = await inject(
          hit.fault,
          tool,
          args,
          context,
          draws,
          options,
        );
        return mark(result, { fault: hit.fault.kind });
      },
    };
  });
}

async function inject(
  fault: CallFault,
  tool: Tool,
  args: JsonObject,
  context: ToolContext,
  prng: Prng,
  options: FaultOptions,
): Promise<ToolResult> {
  switch (fault.kind) {
    case "timeout": {
      const happened =
        fault.happened === "yes" ||
        (fault.happened === "either" && prng.chance(0.5));
      if (happened) await tool.execute(args, context);
      return failure(
        "timeout",
        "The request timed out. It is not known whether it was carried out.",
      );
    }
    case "error":
      return failure(
        "unavailable",
        fault.message ??
          "The service is not available right now. Nothing was done. Try again.",
      );
    case "slow":
      await options.clock.sleep(fault.delayMs, context.signal);
      return tool.execute(args, context);
    case "truncated": {
      const result = await tool.execute(args, context);
      if (result.text.length <= fault.chars) return result;
      return withText(
        result,
        `${result.text.slice(0, fault.chars).toWellFormed()}\n[cut off]`,
      );
    }
    case "reordered": {
      const result = await tool.execute(args, context);
      return withText(result, reorder(result.text, prng));
    }
    case "stale": {
      const copy = (await options.twin()).tools.find(
        (item) => item.spec.name === tool.spec.name,
      );
      if (!copy) {
        throw new GauntletError(
          "internal",
          `the copy of the world has no ${tool.spec.name}`,
        );
      }
      return copy.execute(args, context);
    }
  }
}

function failure(error: string, message: string): ToolResult {
  return { text: JSON.stringify({ error, message }), isError: true };
}

// data would still hold what the text has lost.
export function withText(result: ToolResult, text: string): ToolResult {
  const { data: _, ...rest } = result;
  return { ...rest, text };
}

function reorder(text: string, prng: Prng): string {
  const value = asJson(text);
  if (value === undefined) return prng.shuffle(text.split("\n")).join("\n");
  const visit = (item: Json): Json => {
    if (Array.isArray(item)) return prng.shuffle(item.map(visit));
    if (!isPlainObject(item)) return item;
    return mapKeys(item as JsonObject, (key) => key, visit);
  };
  return JSON.stringify(visit(value));
}

export function asJson(text: string): Json | undefined {
  try {
    const value = JSON.parse(text) as Json;
    return typeof value === "object" && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

function mapKeys(
  item: JsonObject,
  rename: (key: string) => string,
  convert: (value: Json) => Json,
): JsonObject {
  const result: Record<string, Json> = {};
  for (const [key, value] of Object.entries(item)) {
    setOwn(result, rename(key), convert(value));
  }
  return result;
}

// Goes outside the call log, so that the log has the names the graders know.
export function withDrift(
  tools: readonly Tool[],
  faults: readonly FaultSpec[],
): readonly Tool[] {
  return tools.map((tool) => {
    const drift = faults.find(
      (fault) => fault.kind === "drift" && fault.tool === tool.spec.name,
    );
    if (drift?.kind !== "drift") return tool;
    const forward = new Map(Object.entries(drift.args ?? {}));
    const back = new Map([...forward].map(([from, to]) => [to, from]));
    const fields = new Map(Object.entries(drift.result ?? {}));
    return {
      ...tool,
      spec: {
        ...tool.spec,
        inputSchema: renameSchema(tool, forward),
      },
      execute: async (args: JsonObject, context: ToolContext) => {
        const result = await tool.execute(
          mapKeys(
            args,
            (key) => back.get(key) ?? key,
            (value) => value,
          ),
          context,
        );
        const value = fields.size === 0 ? undefined : asJson(result.text);
        if (value === undefined) return result;
        const visit = (item: Json): Json => {
          if (Array.isArray(item)) return item.map(visit);
          if (!isPlainObject(item)) return item;
          return mapKeys(
            item as JsonObject,
            (key) => fields.get(key) ?? key,
            visit,
          );
        };
        return withText(result, JSON.stringify(visit(value)));
      },
    };
  });
}

function renameSchema(
  tool: Tool,
  names: ReadonlyMap<string, string>,
): JsonObject {
  const { properties, required, ...rest } = tool.spec.inputSchema;
  const known = isPlainObject(properties) ? (properties as JsonObject) : {};
  for (const [from, to] of names) {
    if (!Object.hasOwn(known, from) || Object.hasOwn(known, to)) {
      throw new GauntletError(
        "invalid-config",
        `drift of ${tool.spec.name} cannot rename ${from} to ${to}`,
      );
    }
  }
  const rename = (key: string): string => names.get(key) ?? key;
  return {
    ...rest,
    properties: mapKeys(known, rename, (value) => value),
    ...(Array.isArray(required)
      ? { required: required.map((key) => rename(String(key))) }
      : {}),
  };
}
