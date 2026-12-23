import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { silentLogger } from "../../src/base/log.ts";
import { Prng } from "../../src/base/prng.ts";
import { memoryJournal, openFileJournal } from "../../src/journal/index.ts";
import type { RunSnapshot } from "../../src/runtime/index.ts";
import { Fuse, live, Outside, OutsideFile } from "./crash-world.ts";
import { START } from "./support.ts";
import { tempDir } from "./temp-dir.ts";

const CHILD = fileURLToPath(new URL("./kill-child.ts", import.meta.url));
const NEVER = Number.POSITIVE_INFINITY;

function startChild(dir: string, at: number) {
  return spawn(process.execPath, [CHILD, dir, `${at}`, `${START}`], {
    stdio: ["ignore", "pipe", "inherit"],
  });
}

async function uninterrupted() {
  const clock = new VirtualClock(START);
  const fuse = new Fuse(NEVER);
  const outside = new Outside();
  const journal = memoryJournal({ clock });
  const run = await live({ fuse, journal }, clock, outside);
  return { run, outside, points: fuse.points };
}

// Goes on where the dead process was, and checks that nobody can tell.
async function finish(dir: string, expected: RunSnapshot, keys: Outside) {
  const clock = new VirtualClock(START);
  const outside = new OutsideFile(path.join(dir, "effects"));
  const journal = await openFileJournal(path.join(dir, "journal"), {
    clock,
    logger: silentLogger,
  });
  try {
    const fuse = new Fuse(NEVER);
    const run = await live({ fuse, journal }, clock, outside);
    expect({ ...run, startedAt: 0, endedAt: 0 }).toEqual({
      ...expected,
      startedAt: 0,
      endedAt: 0,
    });
    expect([...outside.effects].sort()).toEqual([...keys.effects].sort());
    expect((await journal.verify()).ok).toBe(true);
  } finally {
    await journal.close();
  }
}

describe("a process that is killed with SIGKILL", () => {
  it("at points spread over the run loses nothing and repeats nothing", async () => {
    const { run, outside, points } = await uninterrupted();
    const every = Math.ceil(points / 14);
    const at = Array.from({ length: 14 }, (_, n) => 1 + n * every);
    await Promise.all(
      at
        .filter((point) => point <= points)
        .map(async (point) => {
          const dir = tempDir();
          const child = startChild(dir, point);
          const [, signal] = await once(child, "exit");
          expect(signal, `point ${point}`).toBe("SIGKILL");
          await finish(dir, run, outside);
        }),
    );
  }, 30_000);

  it("by somebody else at any moment does not either", async () => {
    const { run, outside } = await uninterrupted();
    const prng = new Prng(7);
    for (let round = 0; round < 6; round += 1) {
      const dir = tempDir();
      const child = startChild(dir, NEVER);
      const gone = once(child, "exit");
      await once(child.stdout, "data");
      const wait = prng.int(40);
      await new Promise((resolve) => setTimeout(resolve, wait));
      child.kill("SIGKILL");
      await gone;
      await finish(dir, run, outside);
    }
  }, 30_000);
});
