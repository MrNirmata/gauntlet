import {
  type Decoded,
  type Decoder,
  decoders,
  tryDecode,
} from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import type { Json } from "../base/json.ts";
import {
  type AppendInput,
  type Journal,
  type JournalRecord,
  STREAMS,
} from "../journal/types.ts";
import {
  type Report,
  stopped,
  stopRule,
  storeTrial,
  taskInfo,
  trialResult,
} from "./report.ts";
import { schedule, slotKey, trialSeed } from "./schedule.ts";
import type { TrialResult } from "./types.ts";

const { array, integer, literal, number, object, optional, string, union } =
  decoders;
const place = {
  task: string({ min: 1 }),
  trial: integer({ min: 1 }),
  attempt: integer({ min: 1 }),
};

const created = object({
  format: literal(1),
  suite: string(),
  suiteVersion: string(),
  suiteDigest: string(),
  subject: string(),
  subjectDigest: string(),
  trialsPerTask: integer({ min: 1 }),
  seed: integer({ min: 0 }),
  tasks: array(taskInfo),
  stopRule: optional(stopRule),
});
export type EvalPlan = Decoded<typeof created>;

const EVENTS = {
  created,
  started: object(place),
  // The harness failed. The trial has no result yet.
  failed: object({
    ...place,
    error: string(),
    costUsd: union(number({ min: 0 }), literal(null)),
  }),
  finished: object({ attempt: integer({ min: 1 }), result: trialResult }),
  // No more trials are started in this session.
  stopped,
} as const;
type Events = {
  readonly [K in keyof typeof EVENTS]: Decoded<(typeof EVENTS)[K]>;
};

type Attempts = {
  started: number;
  // Started and never heard of again, or running now.
  open: Set<number>;
  lastError?: string;
};

const ID = /^[A-Za-z0-9._-]{1,120}$/;

// One eval in the journal. The state is folded from the records alone, so an
// eval that was killed and one that was not are the same to a reader.
export class EvalLog {
  readonly id: string;
  readonly #journal: Journal;
  readonly #stream: string;
  #plan: EvalPlan | undefined;
  readonly #results = new Map<string, TrialResult>();
  readonly #attempts = new Map<string, Attempts>();
  #errorCost: number | null = 0;
  #dearest = 0;
  #spent = 0;
  #unpriced = false;
  #stopped: Decoded<typeof stopped> | undefined;
  // Attempts that were open when the log was. Nobody will end them.
  #cutOff = 0;
  #startedAt = 0;
  #endedAt = 0;

  private constructor(journal: Journal, id: string) {
    if (!ID.test(id)) {
      throw new GauntletError(
        "invalid-argument",
        "an eval id has letters, digits, dots, dashes, and underscores",
      );
    }
    this.id = id;
    this.#journal = journal;
    this.#stream = `${STREAMS.eval}${id}`;
  }

  static async open(journal: Journal, id: string): Promise<EvalLog> {
    const log = new EvalLog(journal, id);
    for await (const record of journal.read({ stream: log.#stream })) {
      log.#fold(record);
    }
    log.#cutOff = log.#open();
    return log;
  }

  get plan(): EvalPlan | undefined {
    return this.#plan;
  }

  get results(): ReadonlyMap<string, TrialResult> {
    return this.#results;
  }

  // What is known to be spent, an error of the harness included. An attempt
  // that was killed counts as much as the dearest one that was not.
  get spentUsd(): number | undefined {
    if (this.#unpriced) return undefined;
    return this.#spent + this.#cutOff * this.#dearest;
  }

  attempts(task: string, trial: number): number {
    return this.#attempts.get(slotKey(task, trial))?.started ?? 0;
  }

  async create(plan: EvalPlan): Promise<void> {
    await this.#append("created", plan as Json, "created");
  }

  async started(task: string, trial: number): Promise<number> {
    const attempt = this.attempts(task, trial) + 1;
    await this.#append("started", { task, trial, attempt });
    return attempt;
  }

  async failed(event: Events["failed"]): Promise<void> {
    await this.#append("failed", { ...event });
  }

  // The key makes a second result of one trial impossible, whoever writes
  // it.
  async finished(attempt: number, result: TrialResult): Promise<void> {
    await this.#append(
      "finished",
      { attempt, result: storeTrial(result) } as Json,
      `trial/${slotKey(result.taskId, result.trial)}`,
    );
  }

  async stopped(event: Events["stopped"]): Promise<void> {
    await this.#append("stopped", { ...event });
  }

  async #append(type: string, data: Json, key?: string): Promise<void> {
    const input: AppendInput = {
      stream: this.#stream,
      type,
      data,
      ...(key === undefined ? {} : { key }),
    };
    const [record] = await this.#journal.append([input]);
    if (record) this.#fold(record);
  }

  #fold(record: JournalRecord): void {
    const { type, ts } = record;
    if (type !== "stopped") this.#endedAt = Math.max(this.#endedAt, ts);
    switch (type) {
      case "created":
        this.#plan = read(EVENTS.created, record);
        this.#startedAt = ts;
        return;
      case "started": {
        const { task, trial, attempt } = read(EVENTS.started, record);
        const own = this.#attemptsOf(slotKey(task, trial));
        own.started = Math.max(own.started, attempt);
        own.open.add(attempt);
        this.#stopped = undefined;
        return;
      }
      case "failed": {
        const event = read(EVENTS.failed, record);
        const { costUsd } = event;
        const own = this.#attemptsOf(slotKey(event.task, event.trial));
        own.open.delete(event.attempt);
        own.lastError = event.error;
        this.#errorCost =
          this.#errorCost === null || costUsd === null
            ? null
            : this.#errorCost + costUsd;
        this.#pay(costUsd ?? undefined);
        return;
      }
      case "finished": {
        const { attempt, result } = read(EVENTS.finished, record);
        const key = slotKey(result.taskId, result.trial);
        this.#attemptsOf(key).open.delete(attempt);
        this.#results.set(key, result);
        this.#pay(result.costUsd);
        return;
      }
      case "stopped":
        this.#stopped = read(EVENTS.stopped, record);
        return;
      default:
        throw new GauntletError(
          "corrupt",
          `record ${record.seq} of eval ${this.id} is a ${type}, which this version does not know`,
        );
    }
  }

  #pay(costUsd: number | undefined): void {
    if (costUsd === undefined) {
      this.#unpriced = true;
      return;
    }
    this.#spent += costUsd;
    this.#dearest = Math.max(this.#dearest, costUsd);
  }

  #attemptsOf(key: string): Attempts {
    let own = this.#attempts.get(key);
    if (!own) {
      own = { started: 0, open: new Set() };
      this.#attempts.set(key, own);
    }
    return own;
  }

  #open(): number {
    let count = 0;
    for (const { open } of this.#attempts.values()) count += open.size;
    return count;
  }

  report(): Report {
    const plan = this.#plan;
    if (!plan) {
      throw new GauntletError("not-found", `there is no eval ${this.id}`);
    }
    const { format: _, stopRule: rule, ...rest } = plan;
    const trials: TrialResult[] = [];
    const slots = schedule(
      plan.tasks.map((task) => task.id),
      plan.trialsPerTask,
      plan.seed,
      rule,
    );
    for (const { task, trial } of slots) {
      const key = slotKey(task, trial);
      const result = this.#results.get(key);
      const error = this.#attempts.get(key)?.lastError;
      if (result) trials.push(result);
      else if (error !== undefined) {
        trials.push(errorTrial(plan.seed, task, trial, error));
      }
    }
    return {
      format: 1,
      evalId: this.id,
      ...rest,
      ...(rule ? { stopRule: rule } : {}),
      ...(this.#stopped ? { stopped: this.#stopped } : {}),
      errorCostUsd: this.#errorCost,
      lostAttempts: this.#open(),
      startedAt: this.#startedAt,
      endedAt: this.#endedAt,
      trials,
    };
  }
}

function errorTrial(
  seed: number,
  task: string,
  trial: number,
  error: string,
): TrialResult {
  return {
    taskId: task,
    trial,
    seed: trialSeed(seed, task, trial),
    status: "error",
    grades: [],
    score: 0,
    steps: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: undefined,
    wallMs: 0,
    error,
  };
}

function read<T>(decoder: Decoder<T>, { seq, type, data }: JournalRecord): T {
  const result = tryDecode(decoder, data);
  if (result.ok) return result.value;
  const [first] = result.problems;
  throw new GauntletError(
    "corrupt",
    `record ${seq}, ${type}: ${first?.path}: ${first?.message}`,
  );
}

export function evalIds(journal: Journal): readonly string[] {
  return journal
    .streams(STREAMS.eval)
    .map((stream) => stream.slice(STREAMS.eval.length));
}

export async function readEval(journal: Journal, id: string): Promise<Report> {
  return (await EvalLog.open(journal, id)).report();
}
