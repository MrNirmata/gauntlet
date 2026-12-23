import { randomUUID } from "node:crypto";
import { type Clock, systemClock } from "../base/clock.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import { type IdSource, idSource } from "../base/ids.ts";
import { type Logger, silentLogger } from "../base/log.ts";
import { type Journal, STREAMS } from "../journal/types.ts";
import {
  type Above,
  type Agent,
  type ChildAgent,
  type ChildOutcome,
  type Children,
  childAgentOf,
  type DriveSignals,
  type ReadyAgent,
  readyAgent,
} from "./agent.ts";
import {
  type Charges,
  NO_CHARGES,
  storeCharges,
  sumCharges,
} from "./charges.ts";
import { type Driven, Driver, type DriverDeps } from "./driver.ts";
import type { RunEvent, Spent } from "./events.ts";
import { narrowLimits, storeLimits } from "./limits.ts";
import { RunLog, runStream } from "./run-log.ts";
import {
  type Call,
  type RunState,
  snapshotOf,
  statusOf,
  wakeTime,
} from "./state.ts";
import type { RunLimits, RunSnapshot, RunSpec } from "./types.ts";

export type RuntimeOptions = {
  readonly journal: Journal;
  // The one the journal has. The times of its records and the times read here
  // are compared.
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly ids?: IdSource;
  // Names this worker in the journal. Random when it is left out.
  readonly worker?: string;
  // How long a run stays with a worker that says nothing.
  readonly leaseMs?: number;
  // For a file journal, the head it had when it was opened: only one process
  // can write to it, so whoever held a lease from before is gone.
  readonly abandonedSeq?: number;
  // How long a tool may still take after it was told to stop.
  readonly cleanupMs?: number;
  // How long an approval can be given and used.
  readonly approvalMs?: number;
  // For a tool that does not say.
  readonly toolTimeoutMs?: number;
  readonly maxParallel?: number;
  // How deep agents may start agents.
  readonly maxDepth?: number;
};

export type StartOptions = {
  // For a run that must be started once: a second start with the same id
  // finds the first one.
  readonly runId?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly principal?: string;
};

export type ApprovalAnswer = {
  readonly approval: string;
  readonly verdict: "approve" | "deny";
  readonly by: string;
  readonly note?: string;
};

export type DoubtAnswer = {
  readonly call: string;
  readonly verdict: "happened" | "not-happened";
  readonly by: string;
  // The result for the model, when it happened.
  readonly text?: string;
};

export type Runtime = {
  start(agent: Agent, input: string, options?: StartOptions): Promise<string>;
  // Takes the run and drives it until it ends, waits, or pauses. Throws
  // "conflict" when another worker holds it.
  drive(agent: Agent, runId: string, signals?: DriveSignals): Promise<Driven>;
  // Starts a run and drives it until it ends or waits for a person.
  run(
    agent: Agent,
    input: string,
    options?: StartOptions & DriveSignals,
  ): Promise<RunSnapshot>;
  snapshot(runId: string): Promise<RunSnapshot>;
  state(runId: string): Promise<RunState>;
  list(): readonly string[];
  answerApproval(runId: string, answer: ApprovalAnswer): Promise<RunSnapshot>;
  answerDoubt(runId: string, answer: DoubtAnswer): Promise<RunSnapshot>;
  // Ends the run now when nobody drives it. Otherwise whoever does is told.
  cancel(
    runId: string,
    request: { readonly by: string; readonly reason?: string },
  ): Promise<RunSnapshot>;
};

const RUN_ID = /^[A-Za-z0-9._-]{1,200}$/;

function positive(name: string, value: number): number {
  if (value > 0 && Number.isFinite(value)) return value;
  throw new GauntletError("invalid-config", `${name} is above 0`);
}

export function createRuntime(options: RuntimeOptions): Runtime {
  const {
    journal,
    clock = systemClock,
    logger = silentLogger,
    ids = idSource(clock),
    worker = `worker-${randomUUID()}`,
    leaseMs = 30_000,
    abandonedSeq = 0,
    cleanupMs = 5000,
    approvalMs = 24 * 60 * 60 * 1000,
    toolTimeoutMs = 120_000,
    maxParallel = 8,
    maxDepth = 2,
  } = options;

  const open = (runId: string): Promise<RunLog> =>
    RunLog.open(journal, clock, runId);

  const create = async (
    ready: ReadyAgent,
    runId: string,
    spec: RunSpec,
    rest: {
      readonly limits: RunLimits;
      readonly depth: number;
      readonly taint: RunState["taint"];
      readonly parent?: { readonly runId: string; readonly call: string };
    },
  ): Promise<RunLog> => {
    if (!RUN_ID.test(runId)) {
      throw new GauntletError(
        "invalid-argument",
        "a run id has letters, digits, dots, dashes, and underscores",
      );
    }
    const { system } = ready.agent;
    const event: RunEvent = {
      type: "run.created",
      data: {
        runId,
        spec: { ...spec, input: spec.input.toWellFormed() },
        ...(system === undefined ? {} : { system: system.toWellFormed() }),
        limits: storeLimits(rest.limits),
        depth: rest.depth,
        taint: rest.taint,
        ...(rest.parent ? { parent: rest.parent } : {}),
        definition: ready.digest,
      },
    };
    const log = new RunLog(journal, clock, runId);
    await log.create(event);
    return log;
  };

  const driveLog = async (
    ready: ReadyAgent | undefined,
    log: RunLog,
    signals: DriveSignals,
    above: Above = { session: log.runId, charges: NO_CHARGES },
  ): Promise<Driven> => {
    const { state } = log;
    // Nothing to do. Taking the lease to find that out would write two
    // records each time somebody looks.
    if (state.ended || !(await canGoOn(state))) {
      const wakeAt = wakeTime(state);
      return {
        run: snapshotOf(state),
        ...(wakeAt === undefined ? {} : { wakeAt }),
      };
    }
    return new Driver(deps, log, ready, signals, above).run();
  };

  // Whether a run that waits has got what it waits for.
  const canGoOn = async (state: RunState): Promise<boolean> => {
    if (statusOf(state) !== "waiting") return true;
    const wakeAt = wakeTime(state);
    if (wakeAt !== undefined && wakeAt < clock.now()) return true;
    // A call after one that waits has to wait too.
    const next = state.calls.find((call) => call.phase !== "done");
    if (next?.phase === "suspended" && next.child !== undefined) {
      const child = (await open(next.child)).state;
      return child.ended !== undefined || (await canGoOn(child));
    }
    return !(
      next?.phase === "asked" ||
      (next?.phase === "doubt" && next.doubt?.handling === "halt")
    );
  };

  const runChild: Children["run"] = async (
    parent,
    call,
    tool,
    args,
    signals,
  ): Promise<ChildOutcome> => {
    const definition = childAgentOf(tool) as ChildAgent;
    // The runs of one definition share what was checked about it. Only the
    // authorizer comes from the parent.
    const ready: ReadyAgent = {
      ...readyAgent(definition),
      authorize: parent.ready.authorize,
    };
    const { state } = parent;
    const runId = childRunId(state.runId, call.id);
    const log = await create(
      ready,
      runId,
      {
        agent: definition.name,
        input: args.task as string,
        principal: state.spec.principal,
        labels: state.spec.labels,
      },
      {
        limits: narrowLimits(definition.limits, state, clock.now()),
        depth: state.depth + 1,
        // What led to the task led to everything the child does.
        taint: state.taint,
        parent: { runId: state.runId, call: call.id },
      },
    );
    if (!isChildOf(log.state, state, call)) {
      const text = `Not run: there is another run with the id ${runId}.`;
      return {
        kind: "ended",
        result: { text, isError: true },
        spent: NOTHING_SPENT,
      };
    }
    await driveWhenFree(ready, log, signals, {
      session: parent.above.session,
      charges: sumCharges([parent.above.charges, state.charges]),
    });
    const after = log.state;
    if (!after.ended) {
      const { until, reason = "drain" } = after.paused ?? {};
      return {
        kind: "suspended",
        child: runId,
        reason: statusOf(after) === "waiting" ? "person" : reason,
        ...(until === undefined ? {} : { until }),
      };
    }
    const { status, stop, detail, output } = after.ended;
    const said = output ? `\nIts last words were:\n${output}` : "";
    return {
      kind: "ended",
      result: {
        text:
          status === "completed"
            ? (output ?? "")
            : `The agent ended without an answer (${stop}): ${detail}.${said}`,
        isError: status !== "completed",
        untrusted: after.taint === "untrusted",
        data: { run: runId },
      },
      spent: spentBy(after),
    };
  };

  // The worker that held the parent held the child as well, and its lease on
  // the child can run a little longer.
  const driveWhenFree = async (
    ready: ReadyAgent | undefined,
    log: RunLog,
    signals: DriveSignals,
    above?: Above,
  ): Promise<void> => {
    for (;;) {
      try {
        await driveLog(ready, log, signals, above);
        return;
      } catch (error) {
        const until = isGauntletError(error, "conflict")
          ? error.details.until
          : undefined;
        if (typeof until !== "number") throw error;
        if (signals.stop?.aborted) return;
        const wait = Math.max(1, until - clock.now());
        await sleepUnless(clock, wait, [signals.stop]);
      }
    }
  };

  const requestCancel = (
    log: RunLog,
    by: string,
    reason: string,
  ): Promise<RunState> =>
    log.update((state) =>
      state.cancel || state.ended
        ? []
        : [{ type: "run.cancel-requested", data: { by, reason } }],
    );

  const openChild = async (
    parent: RunState,
    call: Call,
  ): Promise<RunLog | undefined> => {
    const runId = childRunId(parent.runId, call.id);
    if (journal.version(runStream(runId)) === 0) return undefined;
    const log = await open(runId);
    return isChildOf(log.state, parent, call) ? log : undefined;
  };

  const chargesOf: Children["charges"] = async (parent, call) => {
    const log = await openChild(parent, call);
    if (!log) return NO_CHARGES;
    const { state } = log;
    const all: Charges[] = [state.charges];
    for (const open of state.ended ? [] : state.calls) {
      if (open.phase !== "done") all.push(await chargesOf(state, open));
    }
    return sumCharges(all);
  };

  const cancelChild: Children["cancel"] = async (parent, call, reason) => {
    const log = await openChild(parent, call);
    if (!log) return undefined;
    if (!log.state.ended) {
      await requestCancel(log, `run ${parent.runId}`, reason);
      await driveWhenFree(undefined, log, {});
    }
    return spentBy(log.state);
  };

  const deps: DriverDeps = {
    journal,
    clock,
    logger,
    terms: {
      worker,
      leaseMs: positive("leaseMs", leaseMs),
      abandonedSeq,
    },
    cleanupMs: positive("cleanupMs", cleanupMs),
    approvalMs: positive("approvalMs", approvalMs),
    toolTimeoutMs: positive("toolTimeoutMs", toolTimeoutMs),
    maxParallel: positive("maxParallel", maxParallel),
    maxDepth,
    children: { run: runChild, charges: chargesOf, cancel: cancelChild },
  };

  const start: Runtime["start"] = async (agent, input, given = {}) => {
    const ready = readyAgent(agent);
    const runId = given.runId ?? ids("run");
    const { principal = "local", labels = {} } = given;
    await create(
      ready,
      runId,
      { agent: agent.name, input, principal, labels },
      { limits: agent.limits, depth: 0, taint: "trusted" },
    );
    return runId;
  };

  const drive: Runtime["drive"] = async (agent, runId, signals = {}) => {
    const ready = readyAgent(agent);
    const log = await open(runId);
    const { spec, parent, ended } = log.state;
    if (spec.agent !== agent.name) {
      throw new GauntletError(
        "invalid-argument",
        `run ${runId} belongs to agent ${spec.agent}, not ${agent.name}`,
      );
    }
    if (parent && !ended) {
      throw new GauntletError(
        "invalid-argument",
        `run ${runId} is driven by run ${parent.runId}`,
      );
    }
    return driveLog(ready, log, signals);
  };

  return {
    start,
    drive,
    async run(agent, input, given = {}) {
      const { cancel, stop, drain } = given;
      const runId = await start(agent, input, given);
      for (;;) {
        const { run, wakeAt } = await drive(agent, runId, given);
        if (run.status !== "queued" || stop?.aborted || drain?.aborted) {
          return run;
        }
        // The model was not available. A cancel ends the wait as well, and
        // the next round ends the run.
        const wait = Math.max(0, (wakeAt ?? 0) - clock.now());
        await sleepUnless(clock, wait, [cancel, stop, drain]);
      }
    },
    snapshot: async (runId) => snapshotOf((await open(runId)).state),
    state: async (runId) => (await open(runId)).state,
    list: () =>
      journal
        .streams(STREAMS.run)
        .map((stream) => stream.slice(STREAMS.run.length)),

    async answerApproval(runId, { approval, verdict, by, note }) {
      const who = named(by);
      const log = await open(runId);
      const state = await log.update((current) => {
        const call = current.calls.find(
          (item) => item.approval?.id === approval,
        );
        if (!call?.approval || current.ended) {
          throw new GauntletError(
            "not-found",
            `run ${runId} has no open approval ${approval}`,
          );
        }
        if (call.phase !== "asked") {
          throw new GauntletError(
            "conflict",
            `approval ${approval} was answered before`,
          );
        }
        if (clock.now() > call.approval.until) {
          throw new GauntletError("conflict", `approval ${approval} ran out`);
        }
        return [
          {
            type: "approval.resolved",
            data: {
              approval,
              digest: call.approval.digest,
              verdict,
              by: who,
              ...(note === undefined ? {} : { note: note.toWellFormed() }),
            },
          },
        ];
      });
      return snapshotOf(state);
    },

    async answerDoubt(runId, { call: id, verdict, by, text }) {
      const who = named(by);
      const log = await open(runId);
      const state = await log.update((current) => {
        const call = current.calls.find((item) => item.id === id);
        if (
          current.ended ||
          call?.phase !== "doubt" ||
          call.doubt?.handling !== "halt"
        ) {
          throw new GauntletError(
            "not-found",
            `run ${runId} has no call ${id} that waits for a person`,
          );
        }
        return [
          {
            type: "doubt.resolved",
            data: {
              call: id,
              verdict,
              by: who,
              ...(text === undefined ? {} : { text: text.toWellFormed() }),
            },
          },
        ];
      });
      return snapshotOf(state);
    },

    async cancel(runId, { by, reason = "no reason given" }) {
      const who = named(by);
      const log = await open(runId);
      const { parent, ended } = log.state;
      if (parent && !ended) {
        throw new GauntletError(
          "invalid-argument",
          `run ${runId} was started by run ${parent.runId}. Cancel that one`,
        );
      }
      await requestCancel(log, who, reason.toWellFormed());
      try {
        return (await driveLog(undefined, log, {})).run;
      } catch (error) {
        // Someone drives it and has heard.
        if (!isGauntletError(error, "conflict")) throw error;
        return snapshotOf(log.state);
      }
    },
  };
}

// The same for each attempt at the call, so a second attempt finds the child
// of the first.
export function childRunId(runId: string, call: string): string {
  return `${runId}-${call}`;
}

// Anybody can start a run with a name that looks like the one of a child.
function isChildOf(state: RunState, parent: RunState, call: Call): boolean {
  return state.parent?.runId === parent.runId && state.parent.call === call.id;
}

const NOTHING_SPENT: Spent = {
  usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
  costUsd: 0,
  lost: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  steps: 0,
  toolCalls: 0,
  charges: storeCharges(NO_CHARGES),
  effects: false,
};

// Complete once the run has ended: its own children end before it does.
function spentBy(state: RunState): Spent {
  return {
    usage: state.usage,
    costUsd: state.costUsd ?? null,
    lost: state.lost,
    steps: state.steps + state.childSteps,
    toolCalls: state.toolCalls,
    charges: storeCharges(state.charges),
    effects: state.effects,
  };
}

function named(by: string): string {
  if (by.trim() !== "") return by.toWellFormed();
  throw new GauntletError("invalid-argument", "an answer needs a name");
}

async function sleepUnless(
  clock: Clock,
  ms: number,
  signals: readonly (AbortSignal | undefined)[],
): Promise<void> {
  const given = signals.filter((signal) => signal !== undefined);
  try {
    await clock.sleep(ms, AbortSignal.any(given));
  } catch (error) {
    if (!isGauntletError(error, "cancelled")) throw error;
  }
}
