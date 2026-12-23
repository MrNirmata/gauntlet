import { deferred } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import type { Logger } from "../base/log.ts";
import { type Journal, STREAMS } from "../journal/types.ts";
import type { Agent, DriveSignals } from "./agent.ts";
import { type Item, type Queue, runIdOf } from "./queue.ts";
import type { Runtime } from "./runtime.ts";
import { errorText } from "./text.ts";

export type WorkerOptions = {
  readonly runtime: Runtime;
  readonly queue: Queue;
  readonly journal: Journal;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly agents: readonly Agent[];
  // Runs at once, in all and for one principal.
  readonly concurrency?: number;
  readonly perPrincipal?: number;
  // The first pause before a run is made again. It doubles from there.
  readonly retryMs?: number;
};

const MAX_RETRY_MS = 60 * 60 * 1000;
// Until a run is looked at again that could not be driven.
const TROUBLE_MS = 30_000;
// What a person does to a run that waits.
const WAKING: ReadonlySet<string> = new Set([
  "approval.resolved",
  "doubt.resolved",
  "run.cancel-requested",
]);
const RETRIED_STOPS: ReadonlySet<string | undefined> = new Set([
  "model-error",
  "internal-error",
]);

// Turns the work in a queue into runs. The one with the highest priority goes
// first, and among those the oldest. A run that waits for a person takes no
// place and is picked up again when the person has answered.
export class Worker {
  readonly #options: WorkerOptions;
  readonly #agents: ReadonlyMap<string, Agent>;
  readonly #concurrency: number;
  readonly #perPrincipal: number;
  readonly #active = new Map<
    string,
    { principal: string; done: Promise<void> }
  >();
  // Runs that wait, and when to look again without being called.
  readonly #parked = new Map<string, number>();
  readonly #drain = new AbortController();
  readonly #stop = new AbortController();
  #wake = deferred<void>();
  #failure: { readonly error: unknown } | undefined;
  #running: Promise<void> | undefined;

  constructor(options: WorkerOptions) {
    const { concurrency = 4, perPrincipal = concurrency } = options;
    if (!(concurrency >= 1) || !(perPrincipal >= 1)) {
      throw new GauntletError(
        "invalid-config",
        "a worker runs at least one run at a time",
      );
    }
    this.#options = options;
    this.#agents = new Map(options.agents.map((agent) => [agent.name, agent]));
    this.#concurrency = concurrency;
    this.#perPrincipal = perPrincipal;
  }

  // Works until it is stopped, or until nothing is left to do now or later
  // when `untilIdle` is set. Rejects when the journal fails.
  run(options: { readonly untilIdle?: boolean } = {}): Promise<void> {
    this.#running ??= this.#work(options.untilIdle === true);
    return this.#running;
  }

  // Takes nothing new and lets each run get to a point where it can be left.
  // What is not there by the deadline is told to stop.
  async stop(options: { readonly deadlineMs?: number } = {}): Promise<void> {
    const { clock } = this.#options;
    this.#drain.abort();
    this.#wake.resolve();
    const over = new AbortController();
    const { deadlineMs = 30_000 } = options;
    clock.sleep(deadlineMs, over.signal).then(
      () => this.#stop.abort(),
      () => {},
    );
    try {
      await this.#running;
    } finally {
      over.abort();
    }
  }

  async #work(untilIdle: boolean): Promise<void> {
    const { journal, queue, clock } = this.#options;
    const silence = journal.subscribe(({ stream, type }) => {
      if (stream === queue.stream) this.#wake.resolve();
      if (WAKING.has(type)) this.#unpark(stream);
    });
    try {
      while (!this.#drain.signal.aborted && !this.#failure) {
        // Before anything is read: what happens from here on is not missed.
        this.#wake = deferred();
        const nextTick = await queue.tick();
        const now = clock.now();
        this.#take(now);
        const later = this.#nextTime(now, nextTick);
        if (untilIdle && this.#active.size === 0 && later === undefined) break;
        const timer = new AbortController();
        const sleeping =
          later === undefined
            ? []
            : [clock.sleep(later - now, timer.signal).catch(() => {})];
        await Promise.race([this.#wake.promise, ...sleeping]);
        timer.abort();
      }
    } finally {
      silence();
      await Promise.all([...this.#active.values()].map(({ done }) => done));
    }
    if (this.#failure) throw this.#failure.error;
  }

  #take(now: number): void {
    const waiting = this.#options.queue
      .items()
      .filter((item) => this.#readyAt(item) <= now)
      .sort((a, b) => b.job.priority - a.job.priority || a.seq - b.seq);
    for (const item of waiting) {
      if (this.#active.size >= this.#concurrency) return;
      const { principal } = item.job;
      let same = 0;
      for (const other of this.#active.values()) {
        if (other.principal === principal) same += 1;
      }
      if (same >= this.#perPrincipal) continue;
      const id = runIdOf(item);
      this.#parked.delete(id);
      const done = this.#handle(item)
        .catch((error: unknown) => {
          this.#failure ??= { error };
        })
        .finally(() => {
          this.#active.delete(id);
          this.#wake.resolve();
        });
      this.#active.set(id, { principal, done });
    }
  }

  #readyAt(item: Item): number {
    const id = runIdOf(item);
    if (this.#active.has(id)) return Number.POSITIVE_INFINITY;
    return Math.max(item.notBefore, this.#parked.get(id) ?? 0);
  }

  // When to look again if nothing calls before. Work that only waits for a
  // place is called when a run ends.
  #nextTime(now: number, nextTick: number | undefined): number | undefined {
    const times = this.#options.queue
      .items()
      .map((item) => this.#readyAt(item))
      .filter((time) => time > now && Number.isFinite(time));
    if (nextTick !== undefined) times.push(nextTick);
    return times.length === 0
      ? undefined
      : times.reduce((least, time) => Math.min(least, time));
  }

  #unpark(stream: string): void {
    for (const id of this.#parked.keys()) {
      const own = `${STREAMS.run}${id}`;
      // The answer can be for a run that this one started.
      if (stream !== own && !stream.startsWith(`${own}-`)) continue;
      this.#parked.delete(id);
      this.#wake.resolve();
    }
  }

  async #handle(item: Item): Promise<void> {
    const { runtime, queue, clock, logger } = this.#options;
    const { job } = item;
    const runId = runIdOf(item);
    const agent = this.#agents.get(job.agent);
    if (!agent) return queue.bury(item, `there is no agent ${job.agent}`);
    const signals: DriveSignals = {
      drain: this.#drain.signal,
      stop: this.#stop.signal,
    };
    // Set before the run is looked at. An answer that comes while it is being
    // driven takes it away again, and then the run is looked at once more.
    this.#parked.set(runId, Number.POSITIVE_INFINITY);
    try {
      const { principal, labels, input } = job;
      await runtime.start(agent, input, { runId, principal, labels });
      const { run, wakeAt } = await runtime.drive(agent, runId, signals);
      switch (run.status) {
        case "completed":
        case "cancelled":
          await queue.finish(item, run.status);
          this.#parked.delete(runId);
          return;
        case "failed":
          await this.#failed(item, `${run.stop}: ${run.detail}`);
          this.#parked.delete(runId);
          return;
        case "waiting":
          if (wakeAt !== undefined) this.#park(runId, wakeAt + 1);
          return;
        default:
          // Paused: the model was not there, or the worker is stopping.
          this.#park(runId, wakeAt ?? clock.now());
      }
    } catch (error) {
      if (isGauntletError(error, "corrupt")) {
        this.#parked.delete(runId);
        return queue.bury(item, errorText(error));
      }
      const until = isGauntletError(error) ? error.details.until : undefined;
      if (typeof until !== "number") {
        logger.error("a run could not be driven", { run: runId, error });
      }
      const at = typeof until === "number" ? until : clock.now() + TROUBLE_MS;
      this.#park(runId, at);
    }
  }

  // Not when an answer has come in the meantime.
  #park(runId: string, until: number): void {
    if (this.#parked.has(runId)) this.#parked.set(runId, until);
  }

  // A second run starts from nothing. That is safe only when the first one did
  // nothing but read, and useful only when the fault was not in the work.
  async #failed(item: Item, why: string): Promise<void> {
    const { runtime, queue, clock, retryMs = 5000 } = this.#options;
    const { effects, ended } = await runtime.state(runIdOf(item));
    if (!RETRIED_STOPS.has(ended?.stop)) return queue.bury(item, why);
    if (effects) {
      return queue.bury(item, `${why}. It had begun to change things`);
    }
    if (item.attempt >= item.attempts) return queue.bury(item, why);
    const wait = Math.min(retryMs * 2 ** (item.attempt - 1), MAX_RETRY_MS);
    await queue.retry(item, clock.now() + wait, why);
  }
}
