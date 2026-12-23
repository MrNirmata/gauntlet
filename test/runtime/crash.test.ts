import { afterEach, describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { silentLogger } from "../../src/base/log.ts";
import { Prng } from "../../src/base/prng.ts";
import {
  type FileJournal,
  memoryJournal,
  openFileJournal,
} from "../../src/journal/index.ts";
import type { RunSnapshot } from "../../src/runtime/index.ts";
import { Crash, Fuse, live, Outside } from "./crash-world.ts";
import { recordsOf, START } from "./support.ts";
import { tempDir } from "./temp-dir.ts";

const NEVER = Number.POSITIVE_INFINITY;

const opened: FileJournal[] = [];

afterEach(async () => {
  for (const journal of opened.splice(0)) await journal.close();
});

async function openIn(dir: string, clock: VirtualClock) {
  const options = { clock, logger: silentLogger, sync: "never" } as const;
  const journal = await openFileJournal(dir, options);
  opened.push(journal);
  return journal;
}

// What must not depend on how often the process died.
function outcome({ startedAt: _, endedAt: __, ...rest }: RunSnapshot) {
  return rest;
}

function checkEffects(outside: Outside, expected: Outside, where: string) {
  expect([...outside.effects.keys()].sort(), where).toEqual(
    [...expected.effects.keys()].sort(),
  );
  for (const [key, count] of outside.effects) {
    expect(count, `${where}: ${key}`).toBe(1);
  }
}

async function uninterrupted() {
  const clock = new VirtualClock(START);
  const outside = new Outside();
  const fuse = new Fuse(NEVER);
  const journal = memoryJournal({ clock });
  const run = await live({ fuse, journal }, clock, outside);
  return { run, outside, points: fuse.points, names: fuse.names };
}

describe("a process that dies", () => {
  it("at any one point leaves a run that ends the same, with each effect once", async () => {
    const expected = await uninterrupted();
    expect(expected.run.status).toBe("completed");
    expect(expected.outside.effects.size).toBe(5);
    const doubted = { retry: 0, reconcile: 0, halt: 0 };

    for (let point = 1; point <= expected.points; point += 1) {
      const where = `point ${point}, ${expected.names[point - 1]}`;
      const dir = tempDir();
      const clock = new VirtualClock(START);
      const outside = new Outside();
      const first = await openIn(dir, clock);
      const died = await live(
        { fuse: new Fuse(point), journal: first },
        clock,
        outside,
      ).then(
        () => false,
        (error) => {
          if (!isCrash(error)) throw error;
          return true;
        },
      );
      expect(died, where).toBe(true);
      await first.close();

      const second = await openIn(dir, clock);
      const run = await live(
        { fuse: new Fuse(NEVER), journal: second },
        clock,
        outside,
      );
      expect(outcome(run), where).toEqual(outcome(expected.run));
      checkEffects(outside, expected.outside, where);

      // A request that was made twice was announced in between.
      const records = [
        ...(await recordsOf(second, "r")),
        ...(await recordsOf(second, "r-3.3")),
      ];
      const announced = records.filter(({ type }) => type === "call.in-doubt");
      for (const { data } of announced) {
        const { handling } = data as { handling: keyof typeof doubted };
        doubted[handling] += 1;
      }
      const again = outside.requests.length - new Set(outside.requests).size;
      expect(again, where).toBeLessThanOrEqual(announced.length);
      expect((await second.verify()).ok, where).toBe(true);
      await second.close();
    }
    // The crashes reached every way to handle doubt.
    expect(doubted.retry).toBeGreaterThan(0);
    expect(doubted.reconcile).toBeGreaterThan(0);
    expect(doubted.halt).toBeGreaterThan(0);
  });

  it("again and again at random points still gets there", async () => {
    const expected = await uninterrupted();
    let lives = 0;
    for (let seed = 0; seed < 150; seed += 1) {
      const prng = new Prng(seed);
      const clock = new VirtualClock(START);
      const outside = new Outside();
      const journal = memoryJournal({ clock });
      let run: RunSnapshot | undefined;
      while (!run) {
        lives += 1;
        const fuse = new Fuse(1 + prng.int(60));
        run = await live({ fuse, journal }, clock, outside).catch((error) => {
          if (!isCrash(error)) throw error;
          return undefined;
        });
      }
      expect(outcome(run), `seed ${seed}`).toEqual(outcome(expected.run));
      checkEffects(outside, expected.outside, `seed ${seed}`);
    }
    expect(lives).toBeGreaterThan(300);
  });
});

function isCrash(error: unknown): boolean {
  return (
    error instanceof Crash ||
    (error instanceof Error && error.cause instanceof Crash)
  );
}
