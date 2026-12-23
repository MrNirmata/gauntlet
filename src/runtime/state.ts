import type {
  Message,
  StopReason,
  ToolCallPart,
  Usage,
} from "../models/types.ts";
import type { Decision, ToolEffect } from "../policy/types.ts";
import type { Charges, Paid } from "./charges.ts";
import type { DataOf, Reserved } from "./events.ts";
import type {
  InDoubt,
  RunLimits,
  RunSnapshot,
  RunSpec,
  RunStatus,
  StopCause,
} from "./types.ts";

// new: the model asked for it and nobody has looked at it.
// asked: a person has to say yes. approved: one did.
// authorized: it may be started. started: it may have happened.
// doubt: it may have happened, and whoever would know is gone.
// suspended: the child run it started waits for a person.
export type CallPhase =
  | "new"
  | "requested"
  | "asked"
  | "approved"
  | "authorized"
  | "started"
  | "doubt"
  | "suspended"
  | "done";

export type Approval = {
  readonly id: string;
  readonly digest: string;
  readonly until: number;
  readonly by?: string;
};

export type Call = {
  readonly id: string;
  readonly part: ToolCallPart;
  readonly phase: CallPhase;
  // How often it was started.
  readonly attempt: number;
  readonly altered?: DataOf<"model.responded">["altered"][number];
  readonly effect?: ToolEffect;
  readonly digest?: string;
  readonly decision?: Decision;
  // Of the limits and budgets of the policy, over all decisions on it.
  readonly paid?: Paid;
  readonly approval?: Approval;
  // What the tool said about doubt when the call was started.
  readonly inDoubt?: InDoubt;
  readonly doubt?: { readonly why: string; readonly handling: InDoubt };
  readonly child?: string;
  readonly result?: { readonly text: string; readonly isError: boolean };
};

export type Lease = {
  readonly epoch: number;
  readonly worker: string;
  readonly until: number;
  // Of the record that began it.
  readonly seq: number;
};

export type RunState = {
  readonly runId: string;
  readonly spec: RunSpec;
  readonly limits: RunLimits;
  readonly depth: number;
  readonly parent?: { readonly runId: string; readonly call: string };
  readonly definition: string;
  readonly version: number;
  // Of the last lease there was. 0 before the first.
  readonly epoch: number;
  readonly lease?: Lease;
  readonly paused?: {
    readonly reason: DataOf<"run.paused">["reason"];
    readonly until?: number;
  };
  readonly cancel?: { readonly by: string; readonly reason: string };
  readonly taint: "trusted" | "untrusted";
  readonly messages: readonly Message[];
  readonly usage: Usage;
  readonly costUsd: number | undefined;
  // The most that model calls without an answer can have used. The limits
  // count it, and the snapshot does not.
  readonly lost: Reserved;
  readonly steps: number;
  // Of child runs.
  readonly childSteps: number;
  readonly toolCalls: number;
  // Whether a call that does more than read was ever started.
  readonly effects: boolean;
  // The request that is with the model.
  readonly inflight?: Reserved;
  readonly attempts: number;
  // Model calls that failed in a row.
  readonly failures: number;
  // The calls of the last response, until each has a result.
  readonly calls: readonly Call[];
  // Why the last response ended.
  readonly stop?: StopReason;
  // The text of the last response, when it asked for no tool.
  readonly answer?: string;
  // What the provider counted for the first messages of the context.
  readonly counted?: { readonly messages: number; readonly tokens: number };
  // One digest for each step with calls, of the calls and their results.
  readonly signatures: readonly string[];
  readonly charges: Charges;
  // Where the results are that the model saw only a part of.
  readonly cutResults: ReadonlyMap<string, number>;
  readonly createdAt: number;
  readonly firstLeaseAt?: number;
  readonly waitedMs: number;
  readonly waitingSince?: number;
  readonly updatedAt: number;
  readonly ended?: {
    readonly at: number;
    readonly status: "completed" | "failed" | "cancelled";
    readonly stop: StopCause;
    readonly detail: string;
    readonly output?: string;
  };
};

// The first message a compaction may remove: what comes after the system
// prompt and the task.
export function firstStepIndex(messages: readonly Message[]): number {
  return messages[0]?.role === "system" ? 2 : 1;
}

// The calls nobody but a person can move.
export function waitsForPerson(state: RunState): boolean {
  return state.calls.some(
    (call) =>
      call.phase === "asked" ||
      (call.phase === "doubt" && call.doubt?.handling === "halt") ||
      (call.phase === "suspended" && state.paused?.reason === "person"),
  );
}

// When there is something to do again without anyone's help, if that has a
// time.
export function wakeTime(state: RunState): number | undefined {
  if (state.ended || state.lease) return undefined;
  const times = state.calls.flatMap((call) =>
    call.phase === "asked" && call.approval ? [call.approval.until] : [],
  );
  if (state.paused?.until !== undefined) times.push(state.paused.until);
  return times.length === 0 ? undefined : Math.min(...times);
}

export function statusOf(state: RunState): RunStatus {
  if (state.ended) return state.ended.status;
  if (state.lease) return "running";
  return !state.cancel && waitsForPerson(state) ? "waiting" : "queued";
}

export function snapshotOf(state: RunState): RunSnapshot {
  const { ended } = state;
  const status = statusOf(state);
  const doubt =
    status === "waiting"
      ? state.calls.find((call) => call.doubt?.handling === "halt")
      : undefined;
  return {
    runId: state.runId,
    spec: state.spec,
    status,
    ...(ended ? { stop: ended.stop, detail: ended.detail } : {}),
    ...(doubt?.phase === "doubt"
      ? { stop: "in-doubt", detail: `call ${doubt.id}: ${doubt.doubt?.why}` }
      : {}),
    messages: state.messages,
    usage: state.usage,
    costUsd: state.costUsd,
    steps: state.steps + state.childSteps,
    toolCalls: state.toolCalls,
    startedAt: state.createdAt,
    ...(ended ? { endedAt: ended.at } : {}),
    ...(ended?.output === undefined ? {} : { output: ended.output }),
  };
}
