import { GauntletError, unreachable } from "../base/errors.ts";
import { digest, sha256 } from "../base/json.ts";
import type { Message, ToolResultPart, Usage } from "../models/types.ts";
import {
  addCharges,
  NO_CHARGES,
  NOTHING_PAID,
  readCharges,
  sumCharges,
} from "./charges.ts";
import type { DataOf, Reserved, RunEvent, Spent } from "./events.ts";
import {
  type Call,
  type CallPhase,
  firstStepIndex,
  type Lease,
  type RunState,
} from "./state.ts";
import { shownResult } from "./text.ts";
import type { RunLimits } from "./types.ts";

export type Entry = {
  readonly event: RunEvent;
  readonly seq: number;
  readonly version: number;
  readonly ts: number;
};

const MAX_SIGNATURES = 64;
const NO_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
};

export const SUMMARY_HEADING = "Summary of the work so far:";

function illegal(entry: Entry, why: string): GauntletError {
  return new GauntletError(
    "corrupt",
    `${entry.event.type} at version ${entry.version}: ${why}`,
    { details: { seq: entry.seq } },
  );
}

// Folds one record into the state. It reads nothing but its arguments, so the
// state after a restart is the state before it. An event that cannot follow
// from the state is refused: the driver runs each event through here before
// it writes it, and a journal that holds one was not written by a driver.
export function reduce(state: RunState | undefined, entry: Entry): RunState {
  const { event, ts, version } = entry;
  if (event.type === "run.created") {
    if (state) throw illegal(entry, "the run was created before");
    return create(event.data, entry);
  }
  if (!state) throw illegal(entry, "the run was not created");
  if (state.ended) throw illegal(entry, "the run has ended");
  if (version !== state.version + 1) {
    throw illegal(entry, `it follows version ${state.version}`);
  }
  if (event.type !== "lease.acquired" && "epoch" in event.data) {
    if (state.lease?.epoch !== event.data.epoch) {
      throw illegal(entry, `lease ${event.data.epoch} is not held`);
    }
  }
  return { ...step(state, entry), version, updatedAt: ts };
}

function create(data: DataOf<"run.created">, entry: Entry): RunState {
  const { spec, system, limits } = data;
  return {
    runId: data.runId,
    spec,
    limits: readLimits(limits),
    depth: data.depth,
    ...(data.parent ? { parent: data.parent } : {}),
    definition: data.definition,
    version: entry.version,
    epoch: 0,
    taint: data.taint,
    messages: [
      ...(system === undefined
        ? []
        : [
            {
              role: "system" as const,
              content: [{ type: "text" as const, text: system }],
            },
          ]),
      { role: "user", content: [{ type: "text", text: spec.input }] },
    ],
    usage: NO_USAGE,
    costUsd: 0,
    lost: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    steps: 0,
    childSteps: 0,
    toolCalls: 0,
    effects: false,
    attempts: 0,
    failures: 0,
    calls: [],
    signatures: [],
    charges: NO_CHARGES,
    cutResults: new Map(),
    createdAt: entry.ts,
    waitedMs: 0,
    updatedAt: entry.ts,
  };
}

function step(state: RunState, entry: Entry): RunState {
  const { event, ts, seq } = entry;
  const inPhase = (id: string, ...phases: readonly CallPhase[]): Call => {
    const found = state.calls.find((item) => item.id === id);
    if (!found) throw illegal(entry, `there is no open call ${id}`);
    if (!phases.includes(found.phase)) {
      throw illegal(entry, `call ${id} is ${found.phase}`);
    }
    return found;
  };
  const theRequest = (step: number): Reserved => {
    if (!state.inflight) throw illegal(entry, "no request is with the model");
    if (step !== state.steps + 1) {
      throw illegal(entry, `step ${step} follows ${state.steps}`);
    }
    return state.inflight;
  };
  const refuseWhenCancelled = (): void => {
    if (state.cancel) throw illegal(entry, "the run is being cancelled");
  };

  switch (event.type) {
    case "run.created":
      throw illegal(entry, "the run was created before");

    case "lease.acquired": {
      const { epoch, worker, until } = event.data;
      if (epoch !== state.epoch + 1) {
        throw illegal(entry, `lease ${epoch} follows ${state.epoch}`);
      }
      const { inflight, paused: _, waitingSince, ...rest } = state;
      return {
        ...rest,
        epoch,
        lease: { epoch, worker, until, seq },
        firstLeaseAt: state.firstLeaseAt ?? ts,
        waitedMs:
          state.waitedMs +
          (waitingSince === undefined ? 0 : Math.max(0, ts - waitingSince)),
        // The answer was lost with the worker that asked.
        lost: inflight ? addReserved(state.lost, inflight) : state.lost,
      };
    }
    case "lease.renewed":
      return {
        ...state,
        lease: { ...(state.lease as Lease), until: event.data.until },
      };
    case "run.paused": {
      const { reason, until } = event.data;
      if (state.inflight) throw illegal(entry, "a request is with the model");
      const { lease: _, ...rest } = state;
      return {
        ...rest,
        paused: { reason, ...(until === undefined ? {} : { until }) },
        ...(reason === "person" ? { waitingSince: ts } : {}),
      };
    }
    case "run.cancel-requested":
      if (state.cancel) throw illegal(entry, "it was requested before");
      return { ...state, cancel: event.data };
    case "run.ended":
      return end(state, event.data, ts);

    case "step.started": {
      const { data } = event;
      refuseWhenCancelled();
      if (state.inflight) throw illegal(entry, "a request is with the model");
      if (state.calls.length > 0) throw illegal(entry, "calls are open");
      if (state.answer !== undefined)
        throw illegal(entry, "the model has answered");
      if (data.step !== state.steps + 1) {
        throw illegal(entry, `step ${data.step} follows ${state.steps}`);
      }
      if (data.attempt !== state.attempts + 1) {
        throw illegal(
          entry,
          `attempt ${data.attempt} follows ${state.attempts}`,
        );
      }
      return { ...state, inflight: data.reserved, attempts: data.attempt };
    }
    case "model.failed": {
      const inflight = theRequest(event.data.step);
      const { inflight: _, ...rest } = state;
      const { code } = event.data;
      return {
        ...rest,
        // The provider was still at work, and bills what it did.
        lost: ["cancelled", "timeout"].includes(code)
          ? addReserved(state.lost, inflight)
          : state.lost,
        attempts: 0,
        failures: state.failures + (code === "cancelled" ? 0 : 1),
      };
    }
    case "model.responded":
      theRequest(event.data.step);
      return respond(state, event.data);
    case "context.compacted": {
      const { keepFrom, summary } = event.data;
      theRequest(event.data.step);
      const { inflight: _, counted: __, ...rest } = state;
      const messages = compacted(state.messages, keepFrom, summary);
      if (!messages) {
        throw illegal(entry, `message ${keepFrom} does not begin a step`);
      }
      return { ...rest, ...spend(state, event.data), attempts: 0, messages };
    }

    case "call.requested": {
      const { call, effect, digest: of } = event.data;
      inPhase(call, "new");
      return withCall(state, call, { phase: "requested", effect, digest: of });
    }
    case "call.rejected":
      inPhase(event.data.call, "new");
      return finish(state, event.data.call, event.data.text, true);
    case "call.authorized": {
      const { call, decision, approval } = event.data;
      // The later phases are of a call that is decided on again before its
      // next attempt. It stays in the phase it is in.
      const found = inPhase(
        call,
        "requested",
        "approved",
        "authorized",
        "doubt",
        "suspended",
      );
      if (found.phase === "doubt" && found.doubt?.handling === "halt") {
        throw illegal(entry, `call ${call} waits for a person`);
      }
      const yes = found.approval?.by === undefined ? undefined : found.approval;
      if (approval !== yes?.id) {
        throw illegal(entry, "the approval is for another call");
      }
      if (decision.effect !== "allow" && !(yes && decision.effect === "ask")) {
        throw illegal(entry, `the decision is ${decision.effect}`);
      }
      const { charges, paid } = addCharges(
        state.charges,
        found.paid ?? NOTHING_PAID,
        decision.obligations,
        ts,
      );
      const again = found.phase === "doubt" || found.phase === "suspended";
      const phase = again ? found.phase : "authorized";
      return { ...withCall(state, call, { phase, decision, paid }), charges };
    }
    case "call.denied":
      inPhase(event.data.call, "requested", "approved", "authorized");
      return finish(
        withCall(state, event.data.call, { decision: event.data.decision }),
        event.data.call,
        event.data.text,
        true,
      );
    case "approval.requested": {
      const { call, approval, digest: of, until, decision } = event.data;
      const found = inPhase(call, "requested", "authorized");
      if (found.digest !== of)
        throw illegal(entry, "the digest is of another call");
      return withCall(state, call, {
        phase: "asked",
        decision,
        approval: { id: approval, digest: of, until },
      });
    }
    case "approval.resolved":
    case "approval.expired": {
      const found = state.calls.find(
        (item) =>
          item.phase === "asked" && item.approval?.id === event.data.approval,
      );
      const approval = found?.approval;
      if (!found || !approval) {
        throw illegal(entry, `approval ${event.data.approval} is not open`);
      }
      if (event.type === "approval.expired" || ts > approval.until) {
        return finish(state, found.id, NOBODY_ANSWERED, true);
      }
      const { digest: of, verdict, by, note } = event.data;
      if (of !== approval.digest) {
        throw illegal(entry, "the digest is of another call");
      }
      const said = note ? `: ${note}` : ".";
      return verdict === "approve"
        ? withCall(state, found.id, {
            phase: "approved",
            approval: { ...approval, by },
          })
        : finish(state, found.id, `A person denied this call${said}`, true);
    }
    case "call.started": {
      const { call, attempt, inDoubt } = event.data;
      refuseWhenCancelled();
      const found = inPhase(call, "authorized", "doubt", "suspended");
      if (attempt !== found.attempt + 1) {
        throw illegal(entry, `attempt ${attempt} follows ${found.attempt}`);
      }
      if (found.phase === "doubt" && found.doubt?.handling === "halt") {
        throw illegal(entry, `call ${call} waits for a person`);
      }
      return {
        ...withCall(state, call, { phase: "started", attempt, inDoubt }),
        toolCalls: state.toolCalls + (attempt === 1 ? 1 : 0),
        effects: state.effects || found.effect !== "read",
      };
    }
    case "call.in-doubt": {
      const { call, attempt, why, handling } = event.data;
      const found = inPhase(call, "started", "doubt", "suspended");
      if (attempt !== found.attempt) {
        throw illegal(entry, `attempt ${attempt} is not the last`);
      }
      return withCall(state, call, {
        phase: "doubt",
        doubt: { why, handling },
      });
    }
    case "doubt.resolved": {
      const { call, verdict, text } = event.data;
      const found = inPhase(call, "doubt");
      if (found.doubt?.handling !== "halt") {
        throw illegal(entry, `call ${call} does not wait for a person`);
      }
      return verdict === "happened"
        ? finish(state, call, text ?? CONFIRMED, false)
        : withCall(state, call, { phase: "authorized" });
    }
    case "call.suspended": {
      inPhase(event.data.call, "started");
      return withCall(state, event.data.call, {
        phase: "suspended",
        child: event.data.child,
      });
    }
    case "call.finished": {
      const { data } = event;
      const found = inPhase(data.call, "started", "doubt", "suspended");
      if (data.attempt !== found.attempt) {
        throw illegal(entry, `attempt ${data.attempt} is not the last`);
      }
      const cut = data.shown < data.text.length;
      return finish(
        {
          ...state,
          ...(data.spent ? rollUp(state, data.spent) : {}),
          taint: data.untrusted ? "untrusted" : state.taint,
          cutResults: cut
            ? new Map(state.cutResults).set(data.call, seq)
            : state.cutResults,
        },
        data.call,
        shownResult(data.text, data.shown, data.dropped, data.call),
        data.isError,
      );
    }
    default:
      return unreachable(event);
  }
}

const NOBODY_ANSWERED =
  "Not run: it needs the approval of a person, and nobody answered in time.";
const CONFIRMED =
  "The answer of this call was lost. A person confirmed that it took effect.";

function readLimits(limits: DataOf<"run.created">["limits"]): RunLimits {
  const of = (value: number | null): number =>
    value ?? Number.POSITIVE_INFINITY;
  return {
    maxSteps: of(limits.maxSteps),
    maxToolCalls: of(limits.maxToolCalls),
    maxInputTokens: of(limits.maxInputTokens),
    maxOutputTokens: of(limits.maxOutputTokens),
    maxCostUsd: of(limits.maxCostUsd),
    maxWallMs: of(limits.maxWallMs),
  };
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
  };
}

function addMoney(
  a: number | null | undefined,
  b: number | null | undefined,
): number | undefined {
  return a === undefined || a === null || b === undefined || b === null
    ? undefined
    : a + b;
}

function addReserved(a: Reserved, b: Reserved): Reserved {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costUsd: addMoney(a.costUsd, b.costUsd) ?? null,
  };
}

function spend(
  state: RunState,
  used: { readonly usage: Usage; readonly costUsd: number | null },
): Pick<RunState, "usage" | "costUsd"> {
  return {
    usage: addUsage(state.usage, used.usage),
    costUsd: addMoney(state.costUsd, used.costUsd),
  };
}

function rollUp(state: RunState, spent: Spent): Partial<RunState> {
  return {
    ...spend(state, spent),
    lost: addReserved(state.lost, spent.lost),
    childSteps: state.childSteps + spent.steps,
    toolCalls: state.toolCalls + spent.toolCalls,
    effects: state.effects || spent.effects,
    charges: sumCharges([state.charges, readCharges(spent.charges)]),
  };
}

function respond(state: RunState, data: DataOf<"model.responded">): RunState {
  const { inflight: _, ...rest } = state;
  const parts = data.content.filter((part) => part.type === "tool-call");
  const calls = parts.map((part, index): Call => {
    const altered = data.altered.find((item) => item.index === index);
    return {
      id: `${data.step}.${index + 1}`,
      part,
      phase: "new",
      attempt: 0,
      ...(altered ? { altered } : {}),
    };
  });
  const messages: readonly Message[] = [
    ...state.messages,
    { role: "assistant", content: data.content },
  ];
  const text = data.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
  return {
    ...rest,
    ...spend(state, data),
    messages,
    steps: data.step,
    attempts: 0,
    failures: 0,
    calls,
    stop: data.stop,
    ...(calls.length === 0 ? { answer: text } : {}),
    counted: {
      messages: messages.length,
      tokens: data.usage.inputTokens + data.usage.outputTokens,
    },
  };
}

function withCall(
  state: RunState,
  id: string,
  change: Partial<Call>,
): RunState {
  return {
    ...state,
    calls: state.calls.map((item) =>
      item.id === id ? { ...item, ...change } : item,
    ),
  };
}

// Gives a call its result. The results go into the context together, in the
// order of the calls and not in the order they came.
function finish(
  state: RunState,
  id: string,
  text: string,
  isError: boolean,
): RunState {
  const next = withCall(state, id, {
    phase: "done",
    result: { text, isError },
  });
  if (next.calls.some((call) => call.phase !== "done")) return next;
  return {
    ...next,
    calls: [],
    messages: [...next.messages, resultMessage(next.calls)],
    signatures: [...next.signatures, signatureOf(next.calls)].slice(
      -MAX_SIGNATURES,
    ),
  };
}

function resultMessage(calls: readonly Call[]): Message {
  return {
    role: "user",
    content: calls.map(
      ({ part, result }): ToolResultPart => ({
        type: "tool-result",
        id: part.id,
        name: part.name,
        text: result?.text ?? "",
        isError: result?.isError ?? true,
      }),
    ),
  };
}

function signatureOf(calls: readonly Call[]): string {
  return digest(
    calls.map(({ part, result }) => [
      part.name,
      sha256(part.rawArguments),
      sha256(result?.text ?? ""),
    ]),
  );
}

// The task, the summary, and the steps from keepFrom on. A step begins with
// what the model said, and the results of its calls follow it, so a cut there
// parts no call from its result.
function compacted(
  messages: readonly Message[],
  keepFrom: number,
  summary: string,
): readonly Message[] | undefined {
  const first = firstStepIndex(messages);
  if (keepFrom <= first || messages[keepFrom]?.role !== "assistant") {
    return undefined;
  }
  const head = messages.slice(0, first);
  const task = head.at(-1);
  const [input] = task?.role === "user" ? task.content : [];
  if (input?.type !== "text") return undefined;
  return [
    ...head.slice(0, -1),
    {
      role: "user",
      content: [
        input,
        { type: "text", text: `${SUMMARY_HEADING}\n${summary}` },
      ],
    },
    ...messages.slice(keepFrom),
  ];
}

function end(state: RunState, data: DataOf<"run.ended">, at: number): RunState {
  const { lease: _, inflight, paused: __, ...rest } = state;
  const { status, stop, detail, output } = data;
  // Every call gets a result, so that the messages stay a valid conversation.
  const calls = state.calls.map((call): Call => {
    if (call.phase === "done") return call;
    const maybe = ["started", "doubt", "suspended"].includes(call.phase);
    const text = maybe
      ? "The run ended while this call had no answer. It may have taken effect."
      : "Not run: the run ended first.";
    return { ...call, result: { text, isError: true } };
  });
  return {
    ...rest,
    lost: inflight ? addReserved(state.lost, inflight) : state.lost,
    messages:
      calls.length === 0
        ? state.messages
        : [...state.messages, resultMessage(calls)],
    ended: {
      at,
      status,
      stop,
      detail,
      ...(output === undefined ? {} : { output }),
    },
  };
}
