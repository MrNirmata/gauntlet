import { GauntletError, isGauntletError } from "../base/errors.ts";
import type { JournalRecord } from "../journal/types.ts";
import type { Above, DriveSignals, ReadyAgent } from "./agent.ts";
import { CallStep, type CallStepDeps } from "./call-step.ts";
import { type DataOf, runEvents } from "./events.ts";
import { plainResult } from "./execute.ts";
import { elapsedMs, findLoop, type Stop } from "./limits.ts";
import { ModelStep } from "./model-step.ts";
import {
  isLeaseLost,
  type LeaseTerms,
  type RunLog,
  runStream,
} from "./run-log.ts";
import { type RunState, snapshotOf, wakeTime } from "./state.ts";
import { errorText } from "./text.ts";
import type { RunSnapshot } from "./types.ts";

// A pause for a model that does not answer doubles from the first to the last.
const FIRST_PAUSE_MS = 10_000;
const LAST_PAUSE_MS = 5 * 60_000;

export type Driven = {
  readonly run: RunSnapshot;
  // When it can go on without anyone's help.
  readonly wakeAt?: number;
};

export type DriverDeps = CallStepDeps & { readonly terms: LeaseTerms };

type Interrupt = "cancel" | "time-limit" | "stop" | "lost" | "broken";

// Drives one run for as long as this worker holds it. What to do next is read
// from the state alone, so a new driver goes on where the last one was,
// however that one ended.
export class Driver {
  readonly #deps: DriverDeps;
  readonly #log: RunLog;
  readonly #ready: ReadyAgent | undefined;
  readonly #signals: DriveSignals;
  // Fires for everything that is under way.
  readonly #abort = new AbortController();
  readonly #childCancel = new AbortController();
  readonly #childStop = new AbortController();
  readonly #over = new AbortController();
  #interrupt: Interrupt | undefined;
  #failure: unknown;
  #epoch: number | undefined;
  readonly #calls: CallStep | undefined;

  // Without an agent it can only end a run that was cancelled.
  constructor(
    deps: DriverDeps,
    log: RunLog,
    ready: ReadyAgent | undefined,
    signals: DriveSignals,
    above: Above,
  ) {
    this.#deps = deps;
    this.#log = log;
    this.#ready = ready;
    this.#signals = signals;
    this.#calls =
      ready &&
      new CallStep(
        deps,
        log,
        ready,
        {
          abort: this.#abort.signal,
          childCancel: this.#childCancel.signal,
          childStop: this.#childStop.signal,
          drain: signals.drain,
        },
        above,
      );
  }

  async run(): Promise<Driven> {
    const { journal, terms } = this.#deps;
    const { cancel, stop } = this.#signals;
    const onCancel = (): void => this.#stopWork("cancel");
    const onStop = (): void => this.#stopWork("stop");
    const stopListening = journal.subscribe((record) => this.#hear(record));
    cancel?.addEventListener("abort", onCancel, { once: true });
    stop?.addEventListener("abort", onStop, { once: true });
    try {
      if (cancel?.aborted) onCancel();
      if (stop?.aborted) onStop();
      this.#epoch = await this.#log.acquire(terms);
      void this.#keepLease();
      void this.#watchTime();
      await this.#loop();
    } catch (error) {
      await this.#endBroken(error);
    } finally {
      stopListening();
      cancel?.removeEventListener("abort", onCancel);
      stop?.removeEventListener("abort", onStop);
      this.#over.abort();
    }
    const { state } = this.#log;
    const wakeAt = wakeTime(state);
    return {
      run: snapshotOf(state),
      ...(wakeAt === undefined ? {} : { wakeAt }),
    };
  }

  async #loop(): Promise<void> {
    for (;;) {
      const { state } = this.#log;
      if (state.ended || state.lease?.epoch !== this.#epoch) return;
      if (this.#interrupt === "broken") throw this.#failure;
      // Throws when the lease is gone.
      if (this.#interrupt === "lost") await this.#log.renew();
      if (state.cancel) {
        await this.#endCancelled(state.cancel);
        continue;
      }
      if (this.#interrupt === "cancel") {
        await this.#log.own((now) =>
          now.cancel
            ? []
            : [
                {
                  type: "run.cancel-requested",
                  data: { by: "caller", reason: "the caller cancelled it" },
                },
              ],
        );
        continue;
      }
      const elapsed = elapsedMs(state, this.#deps.clock.now());
      if (elapsed >= state.limits.maxWallMs) {
        await this.#end({
          stop: "time-limit",
          detail: `the run took more than ${state.limits.maxWallMs}ms`,
        });
        continue;
      }
      if (this.#interrupt === "stop" || this.#signals.drain?.aborted) {
        await this.#pause("drain");
        continue;
      }
      const stop = await this.#next(state);
      if (stop) await this.#end(stop);
    }
  }

  async #next(state: RunState): Promise<Stop | undefined> {
    const ready = this.#ready;
    if (!ready || !this.#calls) {
      throw new GauntletError(
        "invalid-argument",
        `run ${state.runId} needs its agent to go on`,
      );
    }
    if (state.calls.length > 0) {
      const outcome = await this.#calls.run(state);
      if (!outcome || "stop" in outcome) return outcome;
      await this.#pause(outcome.pause, outcome.until);
      return undefined;
    }
    if (state.answer !== undefined) return this.#answered(state, state.answer);
    const loop = findLoop(state.signatures, ready.loopRepeats);
    if (loop) return { stop: "loop", detail: loop };
    if (state.steps + state.childSteps >= state.limits.maxSteps) {
      return {
        stop: "step-limit",
        detail: `all ${state.limits.maxSteps} steps are used`,
      };
    }
    const step = new ModelStep(this.#log, ready, {
      clock: this.#deps.clock,
      signal: this.#abort.signal,
    });
    const outcome = await step.run(state);
    if (outcome !== "unavailable") return outcome;
    const { failures } = this.#log.state;
    const wait = Math.min(FIRST_PAUSE_MS * 2 ** (failures - 1), LAST_PAUSE_MS);
    await this.#pause("model-unavailable", this.#deps.clock.now() + wait);
    return undefined;
  }

  async #answered(state: RunState, text: string): Promise<Stop | undefined> {
    switch (state.stop) {
      case "end":
        await this.#log.own((_, epoch) => [
          {
            type: "run.ended",
            data: {
              epoch,
              status: "completed",
              stop: "finished",
              detail: "",
              output: text,
            },
          },
        ]);
        return undefined;
      case "length":
        return {
          stop: "token-limit",
          detail: "the last answer was cut off at its token limit",
        };
      case "refusal":
        return { stop: "refusal", detail: "the model refused" };
      default:
        return {
          stop: "model-error",
          detail: "the model stopped without an answer and without a call",
        };
    }
  }

  // A run does not end before the runs it started. Nobody would drive them on,
  // and what they used would be missing from the count.
  async #endChildren(reason: string): Promise<void> {
    for (const call of this.#log.state.calls) {
      if (!["started", "doubt", "suspended"].includes(call.phase)) continue;
      const spent = await this.#deps.children.cancel(
        this.#log.state,
        call,
        reason,
      );
      if (!spent) continue;
      await this.#log.own((_, epoch) => [
        {
          type: "call.finished",
          data: {
            epoch,
            call: call.id,
            attempt: call.attempt,
            source: "runtime",
            ...plainResult("The run it started was cancelled.", true),
            spent,
          },
        },
      ]);
    }
  }

  async #end({ stop, detail }: Stop): Promise<void> {
    await this.#endChildren(detail);
    await this.#log.own(({ answer }, epoch) => [
      {
        type: "run.ended",
        data: {
          epoch,
          status: "failed",
          stop,
          detail,
          ...(answer === undefined ? {} : { output: answer }),
        },
      },
    ]);
  }

  async #endCancelled(cancel: {
    readonly by: string;
    readonly reason: string;
  }): Promise<void> {
    await this.#endChildren(cancel.reason);
    await this.#log.own((state, epoch) => {
      const open = state.calls.filter(
        (call) =>
          call.effect !== "read" && ["started", "doubt"].includes(call.phase),
      );
      const doubt =
        open.length === 0
          ? ""
          : `. In doubt: ${open.map((call) => `${call.id} ${call.part.name}`).join(", ")}`;
      return [
        {
          type: "run.ended",
          data: {
            epoch,
            status: "cancelled",
            stop: "cancelled",
            detail: `${cancel.by}: ${cancel.reason}${doubt}`,
          },
        },
      ];
    });
  }

  // A run that cannot go on because of a bug here is ended, or every worker
  // would try it again. A journal that does not take records is no reason:
  // the run is as good as it was.
  async #endBroken(error: unknown): Promise<void> {
    if (
      isLeaseLost(error) ||
      (isGauntletError(error) &&
        (error.retryable ||
          ["unavailable", "corrupt", "conflict"].includes(error.code)))
    ) {
      throw error;
    }
    this.#deps.logger.error("a run failed inside the runtime", {
      run: this.#log.runId,
      error,
    });
    try {
      await this.#end({ stop: "internal-error", detail: errorText(error) });
    } catch {
      throw error;
    }
  }

  async #pause(
    reason: DataOf<"run.paused">["reason"],
    until?: number,
  ): Promise<void> {
    await this.#log.own((state, epoch) => {
      if (state.cancel) return [];
      // The answer may have come while this was on its way.
      if (reason === "person" && !isBlocked(state)) return [];
      return [
        {
          type: "run.paused",
          data: { epoch, reason, ...(until === undefined ? {} : { until }) },
        },
      ];
    });
  }

  #stopWork(kind: Interrupt): void {
    if (this.#interrupt) return;
    this.#interrupt = kind;
    const reason = new GauntletError("cancelled", `the run stops: ${kind}`);
    const child =
      kind === "cancel" || kind === "time-limit"
        ? this.#childCancel
        : this.#childStop;
    child.abort(reason);
    this.#abort.abort(reason);
  }

  // Runs inside someone else's append, so it only raises a flag.
  #hear(record: JournalRecord): void {
    if (record.stream !== runStream(this.#log.runId)) return;
    if (record.type === "run.cancel-requested") this.#stopWork("cancel");
    if (record.type !== "lease.acquired" || this.#epoch === undefined) return;
    const event = runEvents.decode(record);
    if (event.type === "lease.acquired" && event.data.epoch > this.#epoch) {
      this.#stopWork("lost");
    }
  }

  async #keepLease(): Promise<void> {
    const { clock, terms } = this.#deps;
    try {
      for (;;) {
        await clock.sleep(terms.leaseMs / 3, this.#over.signal);
        await this.#log.renew();
      }
    } catch (error) {
      if (this.#over.signal.aborted) return;
      this.#failure = error;
      this.#stopWork(isLeaseLost(error) ? "lost" : "broken");
    }
  }

  async #watchTime(): Promise<void> {
    const { clock } = this.#deps;
    const { state } = this.#log;
    const left = state.limits.maxWallMs - elapsedMs(state, clock.now());
    if (!Number.isFinite(left)) return;
    try {
      await clock.sleep(Math.max(0, left), this.#over.signal);
      this.#stopWork("time-limit");
    } catch {}
  }
}

function isBlocked(state: RunState): boolean {
  return state.calls.some(
    (call) =>
      call.phase === "asked" ||
      call.phase === "suspended" ||
      (call.phase === "doubt" && call.doubt?.handling === "halt"),
  );
}
