import type { Json, JsonObject } from "../base/json.ts";
import type { Message, ToolSpec, Usage } from "../models/types.ts";
import type { ToolEffect } from "../policy/types.ts";

// What to do about a call that was started before a crash and has no recorded
// result. It may have happened.
export type InDoubt =
  // Safe to send again: it changes nothing, or it takes the idempotency key.
  | "retry"
  // The tool has a reconcile function that can find out.
  | "reconcile"
  // Neither. The run stops and a person decides.
  | "halt";

export type ToolContext = {
  readonly runId: string;
  readonly callId: string;
  // The same for every attempt at the same call, across restarts.
  readonly idempotencyKey: string;
  readonly signal: AbortSignal;
};

export type ToolResult = {
  readonly text: string;
  readonly isError: boolean;
  readonly data?: Json;
  // True when the text holds content a third party could have written.
  readonly untrusted?: boolean;
};

export type Tool = {
  readonly spec: ToolSpec;
  readonly effect: ToolEffect;
  readonly inDoubt: InDoubt;
  readonly timeoutMs?: number;
  execute(args: JsonObject, context: ToolContext): Promise<ToolResult>;
  // The result the earlier attempt had, or undefined when it did not happen.
  reconcile?(
    args: JsonObject,
    context: ToolContext,
  ): Promise<ToolResult | undefined>;
};

export type RunLimits = {
  readonly maxSteps: number;
  readonly maxToolCalls: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly maxCostUsd: number;
  readonly maxWallMs: number;
};

export type RunStatus =
  | "queued"
  | "running"
  // Waiting for a person: an approval, or a call in doubt.
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export type StopCause =
  | "finished"
  | "step-limit"
  | "tool-call-limit"
  | "token-limit"
  | "cost-limit"
  | "time-limit"
  | "loop"
  | "model-error"
  | "refusal"
  | "in-doubt"
  | "cancelled"
  | "internal-error";

export type RunSpec = {
  readonly agent: string;
  readonly input: string;
  readonly principal: string;
  readonly labels: Readonly<Record<string, string>>;
};

export type RunSnapshot = {
  readonly runId: string;
  readonly spec: RunSpec;
  readonly status: RunStatus;
  readonly stop?: StopCause;
  readonly detail?: string;
  readonly messages: readonly Message[];
  readonly usage: Usage;
  // undefined once any step had an unknown price.
  readonly costUsd: number | undefined;
  readonly steps: number;
  readonly toolCalls: number;
  readonly startedAt: number;
  readonly endedAt?: number;
  // The last text the model wrote, once it has finished.
  readonly output?: string;
};
