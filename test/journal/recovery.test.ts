import {
  copyFileSync,
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { encodeFrame, TAG } from "../../src/journal/frame.ts";
import { nodeFs } from "../../src/journal/fs.ts";
import { createVerifier, generateKeys } from "../../src/journal/keys.ts";
import type { FileJournalOptions } from "../../src/journal/settings.ts";
import { verifyDirectory } from "../../src/journal/verify.ts";
import {
  all,
  codeOf,
  flip,
  input,
  open,
  tempDir,
  unsynced,
} from "./support.ts";

// Thousands of journals are opened one after another. That takes seconds, and
// a busy machine makes it many times that.
const SLOW = 120_000;

const FIRST = "segment-0000000000000001.log";

function copyOf(dir: string): string {
  const copy = path.join(tempDir(), "copy");
  cpSync(dir, copy, { recursive: true });
  rmSync(path.join(copy, "lock"), { force: true });
  return copy;
}

// A journal as a killed process leaves it, and one it closed.
async function sample(options: FileJournalOptions = {}) {
  const dir = tempDir();
  const journal = await open(dir, { fs: unsynced, ...options });
  await journal.append([input("a", 1, "k")]);
  await journal.append([input("a", 2), input("b", 3)]);
  await journal.append([
    input("a", "é"),
    input("b", 5),
    input("c", { six: 6 }),
  ]);
  const killed = copyOf(dir);
  await journal.close();
  return { killed, closed: dir };
}

function lineEnds(file: string): number[] {
  const ends: number[] = [];
  const bytes = readFileSync(file);
  for (const [at, byte] of bytes.entries()) if (byte === 10) ends.push(at + 1);
  return ends;
}

test(
  "a write cut off at any byte leaves whole batches and a journal that goes on",
  async () => {
    const { killed } = await sample();
    const [header, one, , three, , , six] = lineEnds(path.join(killed, FIRST));
    const size = statSync(path.join(killed, FIRST)).size;
    expect(six).toBe(size);
    const dir = copyOf(killed);
    const file = path.join(dir, FIRST);
    for (let cut = header as number; cut <= size; cut += 1) {
      copyFileSync(path.join(killed, FIRST), file);
      truncateSync(file, cut);
      rmSync(path.join(dir, "index.cache"), { force: true });
      const [kept, end] =
        cut === size
          ? [6, six]
          : cut >= (three as number)
            ? [3, three]
            : cut >= (one as number)
              ? [1, one]
              : [0, header];
      const journal = await open(dir, { fs: unsynced });
      const { torn } = journal.recovery;
      expect(journal.head().seq, `cut at ${cut}`).toBe(kept);
      expect(torn?.bytes ?? 0, `cut at ${cut}`).toBe(cut - (end as number));
      const [next] = await journal.append([input("a", "next")]);
      expect(next?.seq).toBe(kept + 1);
      expect((await journal.verify()).problems).toEqual([]);
      await journal.close();
    }
  },
  SLOW,
);

test("a header that is cut off is damage, because a segment gets its name after its header", async () => {
  const { killed } = await sample();
  truncateSync(path.join(killed, FIRST), 50);
  expect(await codeOf(open(killed))).toBe("corrupt");
});

test("a reader leaves a torn tail alone and verify reports it", async () => {
  const { killed } = await sample();
  const file = path.join(killed, FIRST);
  truncateSync(file, statSync(file).size - 5);
  const reader = await open(killed, { readOnly: true });
  expect(reader.head().seq).toBe(3);
  expect(reader.recovery.torn).toMatchObject({ reason: "incomplete record" });
  const report = await reader.verify();
  expect(report.ok).toBe(false);
  expect(report.problems).toHaveLength(1);
  await reader.close();
  await (await open(killed)).close();
  expect((await verifyDirectory(nodeFs, killed, { verifiers: [] })).ok).toBe(
    true,
  );
});

test("zeros and noise behind the last batch are a torn write", async () => {
  const prng = new Prng(11);
  for (const fill of [() => 0, () => prng.int(256), () => 10, () => 32]) {
    const { killed } = await sample();
    const file = path.join(killed, FIRST);
    const noise = Buffer.from(Array.from({ length: 3000 }, fill));
    writeFileSync(file, Buffer.concat([readFileSync(file), noise]));
    const journal = await open(killed);
    expect(journal.head().seq).toBe(6);
    expect(journal.recovery.torn?.bytes).toBe(3000);
    await journal.close();
  }
});

test(
  "a flipped bit in any byte of a closed journal is found, and never costs a record in silence",
  async () => {
    const { privateKey, publicKey } = generateKeys();
    const { closed } = await sample({
      signingKey: privateKey,
      checkpointEvery: 2,
      segmentBytes: 1024,
    });
    const names = readdirSync(closed).filter((name) => name.endsWith(".log"));
    expect(names).toHaveLength(3);
    const prng = new Prng("bit flips");
    const verifiers = [createVerifier(publicKey)];
    const dir = copyOf(closed);
    for (const name of names) {
      const whole = path.join(closed, name);
      const file = path.join(dir, name);
      const marksFrom = lineEnds(whole).at(-2) as number;
      for (let at = 0; at < statSync(whole).size; at += 1) {
        // Bit 5 turns a digit of a hash from lower to upper case.
        for (const bit of [5, prng.int(8)]) {
          const where = `${name}, byte ${at}, bit ${bit}`;
          cpSync(closed, dir, { recursive: true });
          flip(file, at, bit);
          const report = await verifyDirectory(nodeFs, dir, { verifiers });
          expect(report.ok, where).toBe(false);
          rmSync(path.join(dir, "index.cache"));
          if (at % 7 !== 0) continue;
          try {
            const journal = await open(dir, { fs: unsynced });
            // Only the closing mark, or the last checkpoint, can pass for a
            // torn write.
            expect(at, where).toBeGreaterThanOrEqual(marksFrom);
            expect(journal.head().seq, where).toBe(6);
            await journal.close();
          } catch (error) {
            expect(error, where).toMatchObject({ code: "corrupt" });
          }
        }
      }
    }
  },
  SLOW,
);

test("the index is dropped when any byte of it is wrong", async () => {
  const { closed } = await sample();
  const whole = path.join(closed, "index.cache");
  const dir = copyOf(closed);
  const prng = new Prng("index");
  const good = await open(dir, { readOnly: true });
  expect(good.recovery).toMatchObject({ scanned: 0, indexRejected: undefined });
  const expected = await all(good);
  for (let at = 0; at < statSync(whole).size; at += 1) {
    copyFileSync(whole, path.join(dir, "index.cache"));
    flip(path.join(dir, "index.cache"), at, prng.int(8));
    const journal = await open(dir, { readOnly: true });
    expect(journal.recovery.scanned, `byte ${at}`).toBe(6);
    expect(journal.recovery.indexRejected).toBeDefined();
    expect(await all(journal)).toEqual(expected);
  }
});

test("an index from before the last records saves reading what it covers", async () => {
  const { closed } = await sample();
  const index = readFileSync(path.join(closed, "index.cache"));
  const journal = await open(closed);
  await journal.append([input("d", 7, "late")]);
  await journal.close();
  writeFileSync(path.join(closed, "index.cache"), index);
  const again = await open(closed);
  expect(again.recovery).toMatchObject({
    scanned: 1,
    indexRejected: undefined,
  });
  expect(again.version("d")).toBe(1);
  // Keys from both sides of the index are known.
  expect(await codeOf(again.append([input("a", 0, "k")]))).toBe("conflict");
  expect(await codeOf(again.append([input("d", 0, "late")]))).toBe("conflict");
  await again.close();
});

test("an index of another history is dropped", async () => {
  const { closed } = await sample();
  const other = tempDir();
  const journal = await open(other);
  for (let index = 0; index < 6; index += 1) {
    await journal.append([input("z", index)]);
  }
  await journal.close();
  copyFileSync(
    path.join(other, "index.cache"),
    path.join(closed, "index.cache"),
  );
  const again = await open(closed);
  expect(again.recovery.indexRejected).toBeDefined();
  expect(again.streams()).toEqual(["a", "b", "c"]);
  await again.close();
});

test("a segment that is missing, moved, or from another journal is damage", async () => {
  const { closed } = await sample({ segmentBytes: 1024 });
  const [first, second] = readdirSync(closed)
    .filter((name) => name.startsWith("segment-"))
    .sort() as [string, string];

  const withoutFirst = copyOf(closed);
  rmSync(path.join(withoutFirst, first));
  expect(await codeOf(open(withoutFirst))).toBe("corrupt");

  const withoutLast = copyOf(closed);
  rmSync(path.join(withoutLast, second));
  rmSync(path.join(withoutLast, "index.cache"));
  // Sealed segments and nothing behind them is also what a crash between a
  // seal and the next segment leaves. Only a checkpoint tells.
  const shorter = await open(withoutLast);
  expect(shorter.head().seq).toBeLessThan(6);
  await shorter.close();

  const foreign = copyOf(closed);
  const { closed: other } = await sample({ segmentBytes: 1024, id: "other" });
  copyFileSync(path.join(other, second), path.join(foreign, second));
  expect(await codeOf(open(foreign))).toBe("corrupt");
  const report = await verifyDirectory(nodeFs, foreign, { verifiers: [] });
  expect(report.problems[0]?.problem).toContain("belongs to journal other");
});

test("verify goes on after damage and names every place", async () => {
  const { closed } = await sample();
  const file = path.join(closed, FIRST);
  const ends = lineEnds(file);
  flip(file, (ends[1] as number) + 100, 0);
  flip(file, (ends[4] as number) + 100, 0);
  const report = await verifyDirectory(nodeFs, closed, { verifiers: [] });
  const damaged = report.problems.filter(({ problem }) =>
    problem.includes("are damaged"),
  );
  expect(damaged).toHaveLength(2);
  expect(report.head.seq).toBe(6);
});

test("opening what is not a journal says so and makes nothing", async () => {
  const dir = path.join(tempDir(), "nothing");
  expect(await codeOf(open(dir, { readOnly: true }))).toBe("not-found");
  expect(existsSync(dir)).toBe(false);
  expect(await codeOf(open(dir, { segmentBytes: 5 }))).toBe("invalid-config");
  await (await open(dir)).close();
  expect(await codeOf(open(dir, { id: "another" }))).toBe("conflict");
});

test("verify refuses a record that hashes and chains and is not in canonical form", async () => {
  const dir = tempDir();
  const journal = await open(dir);
  await journal.append([input("a", 1)]);
  await journal.close();
  const file = path.join(dir, FIRST);
  const [header, record] = lineEnds(file) as [number, number];
  const bytes = readFileSync(file);
  const canonical = bytes.subarray(header + 94, record - 1).toString();
  // Two readers of the same bytes could see two values here.
  const twice = canonical.replace('{"data":1,', '{"data":2,"data":1,');
  const frame = encodeFrame(TAG.record, header, twice);
  writeFileSync(file, Buffer.concat([bytes.subarray(0, header), frame]));
  const { problems } = await verifyDirectory(nodeFs, dir, { verifiers: [] });
  expect(problems.map((item) => item.problem)).toEqual([
    "record 1 is not canonical JSON",
  ]);
});

test("a damaged line break does not hide the record behind it", async () => {
  const dir = tempDir();
  const journal = await open(dir);
  await journal.append([input("a", 1)]);
  await journal.append([input("a", 2)]);
  const killed = copyOf(dir);
  await journal.close();
  const file = path.join(killed, FIRST);
  flip(file, (lineEnds(file)[1] as number) - 1, 0);
  // Taken for a torn write, the first record would be cut off, and the second
  // one with it.
  expect(await codeOf(open(killed))).toBe("corrupt");
});
