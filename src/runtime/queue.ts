import { KeyedMutex } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { type Decoded, decoders } from "../base/decode.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import { canonicalJson, sha256 } from "../base/json.ts";
import type { AppendInput, Journal } from "../journal/types.ts";
import { type EventOf, eventCodec } from "./codec.ts";
import { type Cron, parseCron } from "./cron.ts";

const {
  boolean,
  enumeration,
  integer,
  number,
  object,
  optional,
  record,
  string,
} = decoders;

// Work that is waiting or under way. Past this many the queue says no: a
// source that adds faster than the workers work has to hear of it.
const MAX_OPEN = 100_000;
const MAX_SCHEDULES = 1000;
// A time this far in the past counts as missed.
const GRACE_MS = 60_000;
// The most missed times that are made up for, and how far back one looks.
const MAX_CATCH_UP = 100;
const MAX_LOOK_BACK_MS = 366 * 24 * 60 * 60 * 1000;

const job = object({
  agent: string({ min: 1 }),
  input: string(),
  principal: string(),
  labels: record(string()),
  // Higher goes first.
  priority: integer(),
  // Runs in all, the first one included.
  maxAttempts: integer({ min: 1, max: 100 }),
});
const missed = enumeration(["skip", "once", "all"]);
const id = string({ min: 1 });
const time = number();

const EVENTS = {
  "queue.added": object({
    item: id,
    job,
    notBefore: time,
    schedule: optional(object({ id, time })),
  }),
  "queue.retried": object({ item: id, notBefore: time, why: string() }),
  "queue.done": object({ item: id, status: string() }),
  "queue.dead": object({ item: id, why: string() }),
  "queue.revived": object({
    item: id,
    job,
    attempt: integer({ min: 1 }),
    attempts: integer({ min: 1 }),
  }),
  "schedule.set": object({ id, cron: string(), missed, job }),
  "schedule.removed": object({ id }),
  // Times up to this one do not run.
  "schedule.skipped": object({ id, until: time, some: boolean }),
};

type QueueEvent = EventOf<typeof EVENTS>;
const events = eventCodec(EVENTS);

export type MissedPolicy = Decoded<typeof missed>;
type StoredJob = Decoded<typeof job>;

export type Job = Pick<StoredJob, "agent" | "input"> &
  Partial<Omit<StoredJob, "agent" | "input">>;

export type AddOptions = {
  // Work with a key is added once, however often its source says so.
  readonly dedupeKey?: string;
  readonly notBefore?: number;
};

export type Item = {
  readonly id: string;
  readonly job: StoredJob;
  readonly notBefore: number;
  // From 1. Each attempt is a run of its own.
  readonly attempt: number;
  // The last attempt there will be.
  readonly attempts: number;
  // Its place in the line.
  readonly seq: number;
};

export type DeadItem = Item & { readonly why: string; readonly at: number };

export type Schedule = {
  readonly id: string;
  readonly cron: Cron;
  readonly missed: MissedPolicy;
  readonly job: StoredJob;
  // Everything up to here has run or was skipped.
  readonly handled: number;
};

const completed = (given: Job): StoredJob => ({
  principal: "local",
  labels: {},
  priority: 0,
  maxAttempts: 3,
  ...given,
});

export function runIdOf(item: Item): string {
  return `${item.id}-${item.attempt}`;
}

// Work for the runs to come, in one stream of the journal. What a worker does
// with it is on record there, so a queue that is opened again is where it was.
// Several queues over one stream agree, because each step has a key and the
// first one to write it wins.
export class Queue {
  readonly #journal: Journal;
  readonly #clock: Clock;
  readonly #name: string;
  readonly #stream: string;
  readonly #order = new KeyedMutex();
  readonly #open = new Map<string, Item>();
  readonly #schedules = new Map<string, Schedule>();
  #seq = 0;

  private constructor(journal: Journal, clock: Clock, name: string) {
    this.#journal = journal;
    this.#clock = clock;
    this.#name = name;
    this.#stream = `queue:${name}`;
  }

  static async open(
    journal: Journal,
    clock: Clock,
    name = "main",
  ): Promise<Queue> {
    const queue = new Queue(journal, clock, name);
    await queue.refresh();
    return queue;
  }

  get stream(): string {
    return this.#stream;
  }

  items(): readonly Item[] {
    return [...this.#open.values()];
  }

  schedules(): readonly Schedule[] {
    return [...this.#schedules.values()];
  }

  async refresh(): Promise<void> {
    await this.#order.run("", () => this.#read());
  }

  // Says which run the work becomes. `added` is false when the key was there
  // before: then the work is the one of the first time.
  async add(
    given: Job,
    { dedupeKey, notBefore }: AddOptions = {},
  ): Promise<{ readonly item: string; readonly added: boolean }> {
    const now = this.#clock.now();
    // Without a key nothing is the same work.
    const key = dedupeKey ?? `${now}/${crypto.randomUUID()}`;
    const item = this.#idOf(key);
    const added = await this.#write(`add:${key}`, {
      type: "queue.added",
      data: { item, job: completed(given), notBefore: notBefore ?? now },
    });
    return { item, added };
  }

  async retry(item: Item, notBefore: number, why: string): Promise<void> {
    await this.#write(`end:${runIdOf(item)}`, {
      type: "queue.retried",
      data: { item: item.id, notBefore, why },
    });
  }

  async finish(item: Item, status: string): Promise<void> {
    await this.#write(`end:${runIdOf(item)}`, {
      type: "queue.done",
      data: { item: item.id, status },
    });
  }

  async bury(item: Item, why: string): Promise<void> {
    await this.#write(`end:${runIdOf(item)}`, {
      type: "queue.dead",
      data: { item: item.id, why },
    });
  }

  // What was given up. Read from the journal each time, since it only grows.
  async dead(): Promise<readonly DeadItem[]> {
    const open = new Map<string, Item>();
    const dead = new Map<string, DeadItem>();
    for await (const entry of this.#journal.read({ stream: this.#stream })) {
      const event = events.decode(entry);
      if (event.type === "queue.dead") {
        const item = open.get(event.data.item);
        const { why } = event.data;
        if (item) dead.set(item.id, { ...item, why, at: entry.ts });
      }
      if (event.type === "queue.revived") dead.delete(event.data.item);
      applyToItems(open, event, entry.seq);
    }
    return [...dead.values()];
  }

  // Gives dead work as many attempts again as it had. Only for a person to
  // ask for: the last run may have done part of the work.
  async revive(id: string): Promise<void> {
    const item = (await this.dead()).find((dead) => dead.id === id);
    if (!item) {
      throw new GauntletError("not-found", `there is no dead work ${id}`);
    }
    const attempt = item.attempt + 1;
    await this.#write(`revive:${id}:${attempt}`, {
      type: "queue.revived",
      data: {
        item: id,
        job: item.job,
        attempt,
        attempts: item.attempt + item.job.maxAttempts,
      },
    });
  }

  // Setting the same schedule again changes nothing, so a program can do it
  // each time it starts.
  async schedule(
    scheduleId: string,
    cron: string,
    given: Job,
    policy: MissedPolicy = "skip",
  ): Promise<void> {
    parseCron(cron);
    const data = {
      id: scheduleId,
      cron,
      missed: policy,
      job: completed(given),
    };
    await this.#order.run("", async () => {
      await this.#read();
      const known = this.#schedules.get(scheduleId);
      if (
        known &&
        canonicalJson([known.cron.text, known.missed, known.job]) ===
          canonicalJson([cron, policy, data.job])
      ) {
        return;
      }
      if (!known && this.#schedules.size >= MAX_SCHEDULES) {
        throw new GauntletError(
          "limit-exceeded",
          `there are ${MAX_SCHEDULES} schedules already`,
        );
      }
      await this.#append([{ event: { type: "schedule.set", data } }]);
    });
  }

  async unschedule(scheduleId: string): Promise<void> {
    await this.#order.run("", async () => {
      await this.#read();
      if (!this.#schedules.has(scheduleId)) {
        throw new GauntletError(
          "not-found",
          `there is no schedule ${scheduleId}`,
        );
      }
      const data = { id: scheduleId };
      await this.#append([{ event: { type: "schedule.removed", data } }]);
    });
  }

  // Adds the work of each schedule whose time has come. Returns when to ask
  // again.
  async tick(): Promise<number | undefined> {
    return this.#order.run("", async () => {
      await this.#read();
      const now = this.#clock.now();
      let next: number | undefined;
      for (const schedule of [...this.#schedules.values()]) {
        const writes = this.#due(schedule, now);
        if (writes.length > 0) await this.#append(writes);
        const at = schedule.cron.next(now);
        next = Math.min(next ?? at, at);
      }
      return next;
    });
  }

  #due({ id, cron, missed, job, handled }: Schedule, now: number) {
    const writes: { key?: string; event: QueueEvent }[] = [];
    const late: number[] = [];
    const onTime: number[] = [];
    let some = handled < now - MAX_LOOK_BACK_MS;
    let at = cron.next(Math.max(handled, now - MAX_LOOK_BACK_MS));
    for (; at <= now; at = cron.next(at)) {
      if (now - at <= GRACE_MS) onTime.push(at);
      else late.push(at);
      if (late.length > MAX_CATCH_UP) {
        late.shift();
        some = true;
      }
    }
    const kept = { skip: 0, once: 1, all: MAX_CATCH_UP }[missed];
    const dropped = late.slice(0, Math.max(0, late.length - kept));
    const made = late.slice(dropped.length);
    const until = dropped.at(-1) ?? (some ? (made[0] ?? now) - 1 : undefined);
    if (until !== undefined && until > handled) {
      writes.push({
        event: { type: "schedule.skipped", data: { id, until, some: true } },
      });
    }
    for (const time of [...made, ...onTime]) {
      const key = `schedule:${id}:${time}`;
      writes.push({
        key: `add:${key}`,
        event: {
          type: "queue.added",
          data: {
            item: this.#idOf(key),
            job,
            notBefore: time,
            schedule: { id, time },
          },
        },
      });
    }
    return writes;
  }

  #idOf(key: string): string {
    return `q-${sha256(`${this.#name}\n${key}`).slice(0, 24)}`;
  }

  // False when the key was written before, with whatever content.
  #write(key: string, event: QueueEvent): Promise<boolean> {
    return this.#order.run("", async () => {
      await this.#read();
      if (event.type === "queue.added" && this.#open.size >= MAX_OPEN) {
        throw new GauntletError(
          "limit-exceeded",
          `the queue holds ${MAX_OPEN} items`,
        );
      }
      return this.#append([{ key, event }]);
    });
  }

  async #append(
    writes: readonly { readonly key?: string; readonly event: QueueEvent }[],
  ): Promise<boolean> {
    const inputs = writes.map(
      ({ key, event }): AppendInput => ({
        stream: this.#stream,
        ...events.encode(event),
        ...(key === undefined ? {} : { key }),
      }),
    );
    const before = this.#seq;
    try {
      const [first] = await this.#journal.append(inputs);
      await this.#read();
      return first !== undefined && first.seq > before;
    } catch (error) {
      if (!isGauntletError(error, "conflict")) throw error;
      await this.#read();
      return false;
    }
  }

  async #read(): Promise<void> {
    for await (const entry of this.#journal.read({
      stream: this.#stream,
      from: this.#seq + 1,
    })) {
      const event = events.decode(entry);
      applyToItems(this.#open, event, entry.seq);
      this.#applyToSchedules(event, entry.ts);
      this.#seq = entry.seq;
    }
  }

  #applyToSchedules(event: QueueEvent, ts: number): void {
    if (event.type === "schedule.set") {
      const { id, cron, missed, job } = event.data;
      this.#schedules.set(id, {
        id,
        cron: parseCron(cron),
        missed,
        job,
        handled: ts,
      });
    } else if (event.type === "schedule.removed") {
      this.#schedules.delete(event.data.id);
    } else if (event.type === "schedule.skipped") {
      this.#handled(event.data.id, event.data.until);
    } else if (event.type === "queue.added" && event.data.schedule) {
      this.#handled(event.data.schedule.id, event.data.schedule.time);
    }
  }

  #handled(id: string, time: number): void {
    const schedule = this.#schedules.get(id);
    if (!schedule) return;
    const handled = Math.max(schedule.handled, time);
    this.#schedules.set(id, { ...schedule, handled });
  }
}

function applyToItems(
  open: Map<string, Item>,
  event: QueueEvent,
  seq: number,
): void {
  switch (event.type) {
    case "queue.added": {
      const { item: id, job, notBefore } = event.data;
      const attempts = job.maxAttempts;
      open.set(id, { id, job, notBefore, attempt: 1, attempts, seq });
      return;
    }
    case "queue.revived": {
      const { item: id, job, attempt, attempts } = event.data;
      open.set(id, { id, job, notBefore: 0, attempt, attempts, seq });
      return;
    }
    case "queue.retried": {
      const item = open.get(event.data.item);
      if (!item) return;
      const { notBefore } = event.data;
      open.set(item.id, { ...item, notBefore, attempt: item.attempt + 1 });
      return;
    }
    case "queue.done":
    case "queue.dead":
      open.delete(event.data.item);
      return;
    default:
  }
}
