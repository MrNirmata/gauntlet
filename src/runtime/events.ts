import { type Decoded, type Decoder, decoders } from "../base/decode.ts";
import type { Json } from "../base/json.ts";
import { type EventOf, eventCodec } from "./codec.ts";

const {
  array,
  boolean,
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

const amount = number({ min: 0 });

export const obligation = union(
  object({
    kind: literal("limit"),
    limit: object({
      count: integer({ min: 0 }),
      windowMs: amount,
      per: enumeration(["session", "principal", "tool", "global"]),
    }),
    rule: string(),
  }),
  object({
    kind: literal("budget"),
    name: string(),
    amount,
    max: amount,
    rule: string(),
  }),
  object({ kind: literal("redact"), patterns: array(string()) }),
  object({ kind: literal("max-result-bytes"), bytes: amount }),
  object({ kind: literal("timeout"), ms: amount }),
  object({ kind: literal("log"), level: enumeration(["info", "warn"]) }),
);

// Everything a journal holds is JSON already.
const json: Decoder<Json> = {
  expects: "a JSON value",
  read: (value) => value as Json,
};

const count = integer({ min: 0 });
const ordinal = integer({ min: 1 });
const time = number();
// null for a price nobody knows. JSON has no undefined, and leaving the field
// out would look like an oversight.
const money = union(number({ min: 0 }), literal(null));
// null for no limit.
const ceiling = union(number({ min: 0 }), literal(null));
const taint = enumeration(["trusted", "untrusted"]);
const toolEffect = enumeration([
  "read",
  "write",
  "destructive",
  "spend",
  "unknown",
]);
const inDoubt = enumeration(["retry", "reconcile", "halt"]);

const usage = object({
  inputTokens: count,
  outputTokens: count,
  cachedInputTokens: count,
});

const textPart = object({ type: literal("text"), text: string() });
const toolCallPart = object({
  type: literal("tool-call"),
  id: string(),
  name: string(),
  rawArguments: string(),
});

const decision = object({
  effect: enumeration(["allow", "deny", "ask"]),
  rule: optional(string()),
  reason: string(),
  obligations: array(obligation),
  matched: array(string()),
  policy: string(),
});

const reserved = object({
  inputTokens: count,
  outputTokens: count,
  costUsd: money,
});

// What a run used of the limits and budgets of the policy. Lists and not
// records: the names come from a policy, and one can be "__proto__".
const charges = object({
  limits: array(object({ key: string(), times: array(time) })),
  budgets: array(object({ name: string(), amount })),
});

// What a child run used, with all runs below it. It counts against the limits
// of its parent.
const spent = object({
  usage,
  costUsd: money,
  // Kept apart from what is known, as it is in the child.
  lost: reserved,
  steps: count,
  toolCalls: count,
  charges,
  // Whether it started a call that does more than read.
  effects: boolean,
});

const limits = object({
  maxSteps: ceiling,
  maxToolCalls: ceiling,
  maxInputTokens: ceiling,
  maxOutputTokens: ceiling,
  maxCostUsd: ceiling,
  maxWallMs: ceiling,
});

// The number of the lease a record was written under. A record of an older
// one cannot be in the stream: see run-log.ts.
const epoch = ordinal;
// "3.2" is the second call of the third step.
const call = string({ min: 3, max: 40 });

const EVENTS = {
  "run.created": object({
    runId: string({ min: 1 }),
    spec: object({
      agent: string({ min: 1 }),
      input: string(),
      principal: string({ min: 1 }),
      labels: record(string()),
    }),
    system: optional(string()),
    limits,
    // 0 for a run nobody's tool started.
    depth: count,
    taint,
    parent: optional(object({ runId: string(), call })),
    // Digest of the agent the run was made with.
    definition: string(),
  }),
  "run.paused": object({
    epoch,
    reason: enumeration(["person", "drain", "model-unavailable"]),
    // Not worth trying again before this time.
    until: optional(time),
  }),
  "run.cancel-requested": object({ by: string(), reason: string() }),
  "run.ended": object({
    epoch,
    status: enumeration(["completed", "failed", "cancelled"]),
    stop: enumeration([
      "finished",
      "step-limit",
      "tool-call-limit",
      "token-limit",
      "cost-limit",
      "time-limit",
      "loop",
      "model-error",
      "refusal",
      "in-doubt",
      "cancelled",
      "internal-error",
    ]),
    detail: string(),
    output: optional(string()),
  }),

  "lease.acquired": object({ epoch, worker: string(), until: time }),
  "lease.renewed": object({ epoch, until: time }),

  "step.started": object({
    epoch,
    step: ordinal,
    purpose: enumeration(["step", "compaction"]),
    attempt: ordinal,
    model: string(),
    // The most the request can use. It is charged when the answer is lost.
    reserved,
  }),
  "model.responded": object({
    epoch,
    step: ordinal,
    content: array(union(textPart, toolCallPart)),
    stop: enumeration(["end", "tool-calls", "length", "refusal", "other"]),
    usage,
    model: string(),
    costUsd: money,
    // Calls whose arguments are not stored as the model wrote them, by their
    // place among the calls. None of them can be run.
    altered: array(
      object({
        index: count,
        why: enumeration(["oversize", "not-unicode"]),
        bytes: count,
      }),
    ),
  }),
  "model.failed": object({
    epoch,
    step: ordinal,
    code: string(),
    message: string(),
    retryable: boolean,
    // What had arrived. It never goes back to the model.
    partial: optional(string()),
  }),
  "context.compacted": object({
    epoch,
    step: ordinal,
    // Messages before this one are replaced by the summary.
    keepFrom: ordinal,
    summary: string(),
    usage,
    model: string(),
    costUsd: money,
  }),

  "call.requested": object({
    epoch,
    call,
    tool: string(),
    effect: toolEffect,
    taint,
    digest: string(),
  }),
  "call.rejected": object({
    epoch,
    call,
    problem: enumeration([
      "cut-off",
      "too-many",
      "oversize",
      "not-unicode",
      "invalid-json",
      "unknown-tool",
      "invalid-arguments",
      "depth",
    ]),
    text: string(),
  }),
  "call.authorized": object({
    epoch,
    call,
    decision,
    approval: optional(string()),
  }),
  "call.denied": object({ epoch, call, decision, text: string() }),
  "call.started": object({
    epoch,
    call,
    attempt: ordinal,
    key: string(),
    inDoubt,
    timeoutMs: number({ min: 0 }),
  }),
  "call.finished": object({
    epoch,
    call,
    attempt: ordinal,
    // Who says so: the call itself, the tool asked afterwards, or the runtime
    // about a read that gave no answer.
    source: enumeration(["execute", "reconcile", "runtime"]),
    text: string(),
    // Characters of the text the model sees. The rest is for read_result.
    shown: count,
    // Characters the tool returned beyond the text that is stored.
    dropped: count,
    isError: boolean,
    untrusted: boolean,
    data: optional(json),
    spent: optional(spent),
  }),
  "call.in-doubt": object({
    epoch,
    call,
    attempt: ordinal,
    why: string(),
    handling: inDoubt,
  }),
  "call.suspended": object({ epoch, call, child: string() }),
  "doubt.resolved": object({
    call,
    verdict: enumeration(["happened", "not-happened"]),
    by: string({ min: 1 }),
    text: optional(string()),
  }),

  "approval.requested": object({
    epoch,
    call,
    approval: string(),
    digest: string(),
    decision,
    until: time,
  }),
  "approval.resolved": object({
    approval: string(),
    digest: string(),
    verdict: enumeration(["approve", "deny"]),
    by: string({ min: 1 }),
    note: optional(string()),
  }),
  "approval.expired": object({ epoch, approval: string() }),
} as const;

export type RunEvent = EventOf<typeof EVENTS>;
export type RunEventType = RunEvent["type"];
export type DataOf<T extends RunEventType> = Extract<
  RunEvent,
  { type: T }
>["data"];
export type Spent = Decoded<typeof spent>;
export type StoredCharges = Decoded<typeof charges>;
export type Reserved = Decoded<typeof reserved>;

export const runEvents = eventCodec(EVENTS);
