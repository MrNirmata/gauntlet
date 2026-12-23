import type { JsonObject } from "../base/json.ts";
import type { Effect, ToolEffect } from "../policy/types.ts";

// A tool as the gateway shows it to a client. It is made field by field from
// what the server sent, and the digest in the lock file covers all of it, so
// a client never sees a field that nobody approved.
export type ToolDefinition = {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: JsonObject;
  readonly outputSchema?: JsonObject;
  readonly annotations?: JsonObject;
};

// Where the effect of a tool was taken from. A claim is the server's own
// annotation.
export type EffectSource = "config" | "claim" | "none";

export type PinStatus = "approved" | "new" | "changed";

export type Finding = {
  readonly code:
    | "hidden-characters"
    | "long-text"
    | "addresses-the-model"
    | "mixed-letters";
  // high: there is hardly an honest reason for it. low: a guess from wording
  // or length.
  readonly severity: "high" | "low";
  // description, inputSchema/properties/path/description.
  readonly where: string;
  readonly detail: string;
};

// The part of the pipeline that stopped a call.
export type Stage =
  | "canary"
  | "arguments"
  | "schema"
  | "pin"
  | "policy"
  | "approval"
  | "limit"
  | "journal"
  | "upstream"
  | "response";

// What the server did with a call, as far as can be known from here. "no"
// needs proof: the call was never sent. Everything else that has no answer is
// "unknown".
export type Ran = "yes" | "no" | "unknown";

export type LimitCharge = {
  readonly rule: string;
  readonly per: string;
  // Who or what is counted: a session, a principal, a tool, or "".
  readonly scope: string;
  readonly windowMs: number;
};

export type BudgetCharge = {
  readonly name: string;
  readonly principal: string;
  readonly amount: number;
};

export type Charges = {
  readonly limits: readonly LimitCharge[];
  readonly budgets: readonly BudgetCharge[];
};

// Journal records. The stream is guard:<session>, and the type of the record
// is the name of the field here.
export type GuardRecords = {
  readonly session: {
    readonly principal: string;
    readonly client: string;
    readonly mode: GuardMode;
    readonly policy: string;
  };
  // On disk before the call goes out.
  readonly call: {
    readonly call: string;
    readonly server: string;
    readonly tool: string;
    readonly definition: string;
    readonly principal: string;
    readonly effect: ToolEffect;
    readonly effectSource: EffectSource;
    readonly tainted: boolean;
    // Without secrets. Absent when the configuration leaves arguments out.
    readonly args?: JsonObject;
    readonly argsDigest: string;
    readonly policy: string;
    readonly decision: Effect;
    readonly rule?: string;
    readonly reason: string;
    // What happened to the call.
    readonly action: "forwarded" | "refused" | "held";
    readonly stage?: Stage;
    // In observe mode: what would have stopped the call.
    readonly would?: readonly string[];
    readonly charges: Charges;
    readonly approval?: string;
    // The runtime's key for the call, when it came from there.
    readonly key?: string;
  };
  readonly outcome: {
    readonly call: string;
    readonly status: "ok" | "tool-error" | "failed";
    readonly ran: Ran;
    readonly detail?: string;
    readonly ms: number;
    readonly bytes: number;
    readonly cut: boolean;
    readonly hidden: number;
    readonly secrets: number;
    readonly untrusted: boolean;
  };
  // A canary was seen in an argument. Nothing in this session runs any more.
  readonly tripped: { readonly call: string; readonly tool: string };
};

export type GuardMode = "enforce" | "observe";
