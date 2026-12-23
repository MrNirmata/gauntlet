import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { Prng } from "../../src/base/prng.ts";
import { memoryJournal } from "../../src/journal/index.ts";
import { parseCron, Queue } from "../../src/runtime/index.ts";
import { START } from "./support.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const iso = (time: number): string => new Date(time).toISOString();
const job = { agent: "a", input: "go" };

async function setup() {
  const clock = new VirtualClock(START);
  const journal = memoryJournal({ clock });
  const queue = await Queue.open(journal, clock);
  return { clock, journal, queue, reopen: () => Queue.open(journal, clock) };
}

describe("a cron schedule", () => {
  it.each([
    ["*/15 * * * *", "2026-01-05T09:07:30Z", "2026-01-05T09:15:00.000Z"],
    ["0 9 * * 1-5", "2026-01-09T09:00:00Z", "2026-01-12T09:00:00.000Z"],
    ["30 2 31 * *", "2026-02-01T00:00:00Z", "2026-03-31T02:30:00.000Z"],
    ["0 0 29 2 *", "2096-03-01T00:00:00Z", "2104-02-29T00:00:00.000Z"],
    // Either day will do when both are given.
    ["0 0 13 * 5", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00.000Z"],
    ["0 0 * * 7", "2026-01-05T00:00:00Z", "2026-01-11T00:00:00.000Z"],
    ["5/20 0 1,15 1-3/2 *", "2026-01-01T00:05:00Z", "2026-01-01T00:25:00.000Z"],
  ])("%s after %s comes at %s", (text, after, expected) => {
    expect(iso(parseCron(text).next(Date.parse(after)))).toBe(expected);
  });

  it("agrees with a search minute by minute", () => {
    for (let seed = 0; seed < 60; seed += 1) {
      const prng = new Prng(seed);
      const some = (min: number, max: number): string => {
        if (prng.chance(0.4)) return "*";
        const from = min + prng.int(max - min + 1);
        return prng.chance(0.5)
          ? `${from}`
          : `${from}-${from + prng.int(max - from + 1)}`;
      };
      const text = `${some(0, 59)} ${some(0, 23)} ${some(1, 28)} * ${some(0, 6)}`;
      const [minute, hour, day, , weekday] = text.split(" ") as [
        string,
        string,
        string,
        string,
        string,
      ];
      const has = (field: string, value: number): boolean => {
        const [from = "", to = from] = field.split("-");
        return field === "*" || (value >= Number(from) && value <= Number(to));
      };
      const start = START + prng.int(40 * DAY);
      let at = (Math.floor(start / MINUTE) + 1) * MINUTE;
      for (; ; at += MINUTE) {
        const date = new Date(at);
        const inMonth = has(day, date.getUTCDate());
        const inWeek = has(weekday, date.getUTCDay());
        const both = day !== "*" && weekday !== "*";
        if (
          has(minute, date.getUTCMinutes()) &&
          has(hour, date.getUTCHours()) &&
          (both ? inMonth || inWeek : inMonth && inWeek)
        ) {
          break;
        }
      }
      expect(iso(parseCron(text).next(start)), `seed ${seed}: ${text}`).toBe(
        iso(at),
      );
    }
  });

  it.each([
    "",
    "* * * *",
    "60 * * * *",
    "* * 0 * *",
    "5-1 * * * *",
    "*/0 * * * *",
    "a * * * *",
    "0 0 30 2 *",
    "-1 * * * *",
  ])("refuses %j", (text) => {
    expect(() => parseCron(text)).toThrow("the schedule");
  });
});

describe("a queue", () => {
  it("takes work with a key once, also after it is done and with other content", async () => {
    const { queue, reopen } = await setup();
    const first = await queue.add(job, { dedupeKey: "mail-1" });
    expect(first.added).toBe(true);
    const again = await queue.add(
      { ...job, input: "x" },
      { dedupeKey: "mail-1" },
    );
    expect(again).toEqual({ item: first.item, added: false });
    const [item] = queue.items();
    expect(item?.job.input).toBe("go");
    if (item) await queue.finish(item, "completed");
    const later = await reopen();
    expect((await later.add(job, { dedupeKey: "mail-1" })).added).toBe(false);
    expect(later.items()).toEqual([]);
    // Without a key it is always new.
    await later.add(job);
    await later.add(job);
    expect(later.items()).toHaveLength(2);
  });

  it("is the same when it is opened again", async () => {
    const { queue, reopen, clock } = await setup();
    await queue.add(job, { dedupeKey: "a" });
    await queue.add({ ...job, priority: 5 }, { dedupeKey: "b" });
    await queue.schedule("daily", "0 0 * * *", job, "once");
    const [first] = queue.items();
    if (first) await queue.retry(first, clock.now() + 500, "why");
    const other = await reopen();
    expect(other.items()).toEqual(queue.items());
    expect(other.items()[0]?.attempt).toBe(2);
    expect(other.schedules().map(({ id }) => id)).toEqual(["daily"]);
  });

  it("lets only one of two workers end an attempt", async () => {
    const { queue, reopen, journal } = await setup();
    await queue.add(job);
    const other = await reopen();
    const [mine] = queue.items();
    const [theirs] = other.items();
    if (!mine || !theirs) throw new Error("no item");
    await Promise.all([
      queue.retry(mine, 5, "one"),
      other.retry(theirs, 6, "two"),
    ]);
    await queue.refresh();
    expect(queue.items()[0]?.attempt).toBe(2);
    expect(journal.version(queue.stream)).toBe(2);
  });

  it("keeps dead work until a person revives it", async () => {
    const { queue, reopen } = await setup();
    await queue.add({ ...job, maxAttempts: 2 });
    const [item] = queue.items();
    if (!item) throw new Error("no item");
    await queue.bury(item, "it broke");
    expect(queue.items()).toEqual([]);
    const [dead] = await (await reopen()).dead();
    expect(dead).toMatchObject({ id: item.id, why: "it broke", attempt: 1 });
    await queue.revive(item.id);
    expect(queue.items()[0]).toMatchObject({ attempt: 2, attempts: 3 });
    expect(await queue.dead()).toEqual([]);
    await expect(queue.revive(item.id)).rejects.toThrow("no dead work");
  });
});

describe("times that were missed", () => {
  // Hourly, set at 9:00, and nobody was there until 13:00 and 20 seconds.
  const away = async (missed: "skip" | "once" | "all") => {
    const { clock, queue, reopen } = await setup();
    await queue.schedule("hourly", "0 * * * *", job, missed);
    clock.set(START + 4 * HOUR + 20_000);
    const later = await reopen();
    await later.tick();
    await later.tick();
    await (await reopen()).tick();
    await later.refresh();
    return later.items().map(({ notBefore }) => (notBefore - START) / HOUR);
  };

  it("are dropped, made up for once, or all made up for, as it was said", async () => {
    // The one 20 seconds ago is not missed.
    expect(await away("skip")).toEqual([4]);
    expect(await away("once")).toEqual([3, 4]);
    expect(await away("all")).toEqual([1, 2, 3, 4]);
  });

  it("are made up for at most a hundred times", async () => {
    const { clock, queue } = await setup();
    await queue.schedule("often", "* * * * *", job, "all");
    clock.set(START + 3 * DAY + 90_000);
    await queue.tick();
    expect(queue.items().length).toBeGreaterThanOrEqual(100);
    expect(queue.items().length).toBeLessThanOrEqual(102);
    const count = queue.items().length;
    await queue.tick();
    expect(queue.items()).toHaveLength(count);
  });

  it("do not count from before the schedule was set or changed", async () => {
    const { clock, queue } = await setup();
    await queue.schedule("h", "0 * * * *", job, "all");
    clock.set(START + 2 * HOUR + 10 * MINUTE);
    await queue.schedule("h", "30 * * * *", job, "all");
    await queue.tick();
    expect(queue.items()).toEqual([]);
    // Setting the same thing again does not start over.
    clock.set(START + 3 * HOUR);
    await queue.schedule("h", "30 * * * *", job, "all");
    await queue.tick();
    expect(queue.items()).toHaveLength(1);
    await queue.unschedule("h");
    clock.set(START + 9 * HOUR);
    await queue.tick();
    expect(queue.items()).toHaveLength(1);
  });
});
