import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { Prng } from "../../src/base/prng.ts";
import { generateKeys } from "../../src/journal/keys.ts";
import type {
  FileJournal,
  FileJournalOptions,
} from "../../src/journal/settings.ts";
import {
  all,
  codeOf,
  errno,
  type Faults,
  faultyFs,
  input,
  open,
  PowerCutFs,
  tempDir,
} from "./support.ts";

const isSegment = (name: string): boolean => name.startsWith("segment-");

test("appends that wait together share one sync", async () => {
  const syncs: string[] = [];
  const fs = faultyFs({
    sync: (name) => {
      syncs.push(name);
      return undefined;
    },
  });
  const journal = await open(tempDir(), { fs });
  syncs.length = 0;
  const first = journal.append([input("a", 0)]);
  await Promise.resolve();
  await Promise.resolve();
  const rest = Array.from({ length: 500 }, (_, index) =>
    journal.append([input("a", index)]),
  );
  await Promise.all([first, ...rest]);
  expect(syncs.length).toBeLessThanOrEqual(2);
  expect(syncs.length).toBeGreaterThan(0);
  await journal.close();
});

test("a failed sync ends all writing, even when the next sync would succeed", async () => {
  let failures = 0;
  const faults: Faults = {};
  const dir = tempDir();
  const journal = await open(dir, { fs: faultyFs(faults) });
  await journal.append([input("a", 1)]);
  const seen: number[] = [];
  journal.subscribe((record) => seen.push(record.seq));
  faults.sync = (name) => {
    if (!isSegment(name)) return undefined;
    failures += 1;
    return failures === 1 ? errno("EIO") : undefined;
  };
  const doomed = [
    journal.append([input("a", 2)]),
    journal.append([input("b", 3)]),
  ];
  await Promise.resolve();
  const queued = journal.append([input("c", 4)]);
  for (const append of [...doomed, queued, journal.append([input("d", 5)])]) {
    await expect(append).rejects.toMatchObject({
      code: "unavailable",
      retryable: false,
    });
  }
  expect(failures).toBe(1);
  expect(seen).toEqual([]);
  expect(journal.head().seq).toBe(1);
  expect((await all(journal)).map((record) => record.data)).toEqual([1]);
  await journal.close();

  // What the failed group left on disk is whole batches or nothing.
  const again = await open(dir);
  await again.append([input("a", "after")]);
  expect((await again.verify()).problems).toEqual([]);
  await again.close();
});

test("a full disk refuses an append, leaves no trace, and lets the next one through", async () => {
  const faults: Faults = {};
  const dir = tempDir();
  const journal = await open(dir, { fs: faultyFs(faults) });
  await journal.append([input("a", 1)]);
  for (const room of [0, 1, 93, 150]) {
    let left = room;
    faults.write = (_name, bytes) => {
      if (left === 0) return errno("ENOSPC");
      const count = Math.min(left, bytes.length);
      left -= count;
      return count;
    };
    await expect(
      journal.append([input("a", "too much"), input("b", "to hold")]),
    ).rejects.toMatchObject({ code: "unavailable", retryable: true });
    delete faults.write;
    expect(journal.streams()).not.toContain("b");
    await journal.append([input("a", room)]);
  }
  expect((await journal.verify()).problems).toEqual([]);
  await journal.close();
  const again = await open(dir);
  expect((await all(again)).map((r) => r.data)).toEqual([1, 0, 1, 93, 150]);
  await again.close();
});

test("a full disk that cannot be undone ends all writing", async () => {
  const faults: Faults = {};
  const journal = await open(tempDir(), { fs: faultyFs(faults) });
  faults.write = () => errno("ENOSPC");
  faults.truncate = () => errno("EIO");
  const failed = journal.append([input("a", 1)]);
  await expect(failed).rejects.toMatchObject({ retryable: false });
  delete faults.write;
  expect(await codeOf(journal.append([input("a", 1)]))).toBe("unavailable");
  await journal.close();
});

test("a full disk while a segment is changed refuses the append and keeps the journal", async () => {
  // The writes of an append that opens a segment: seal, index, header, record.
  for (let failing = 0; failing < 4; failing += 1) {
    const faults: Faults = {};
    const dir = tempDir();
    const journal = await open(dir, {
      fs: faultyFs(faults),
      segmentBytes: 1024,
    });
    await journal.append([input("a", "x".repeat(900))]);
    let count = 0;
    faults.write = (_name, bytes) => {
      count += 1;
      return count - 1 === failing ? errno("ENOSPC") : bytes.length;
    };
    const outcome = await codeOf(journal.append([input("a", 2)]));
    // The index is a cache. It is no reason to refuse a record.
    expect(outcome, `write ${failing}`).toBe(
      failing === 1 ? "resolved" : "unavailable",
    );
    delete faults.write;
    await journal.append([input("a", 3)]);
    const data = (await all(journal)).map((record) => record.data).slice(1);
    expect(data).toEqual(failing === 1 ? [2, 3] : [3]);
    expect((await journal.verify()).problems).toEqual([]);
    await journal.close();
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual(
      [],
    );
    const again = await open(dir);
    expect(again.version("a")).toBe(data.length + 1);
    await again.close();
  }
});

test("a disk that takes a few bytes at a time gets all of them", async () => {
  const prng = new Prng("short writes");
  const fs = faultyFs({
    write: (_name, bytes) => Math.min(bytes.length, 1 + prng.int(40)),
  });
  const dir = tempDir();
  const journal = await open(dir, { fs, segmentBytes: 2048 });
  for (let index = 0; index < 20; index += 1) {
    await journal.append([input("a", index), input("b", "x".repeat(index))]);
  }
  await journal.close();
  const again = await open(dir);
  expect(again.head().seq).toBe(40);
  expect((await again.verify()).problems).toEqual([]);
  await again.close();
});

test("interval syncs in the background, and a sync that fails there is not kept quiet", async () => {
  const faults: Faults = {};
  let syncs = 0;
  faults.sync = () => {
    syncs += 1;
    return undefined;
  };
  const clock = new VirtualClock();
  const options: FileJournalOptions = {
    clock,
    fs: faultyFs(faults),
    sync: "interval",
    syncIntervalMs: 100,
  };
  const journal = await open(tempDir(), options);
  syncs = 0;
  await journal.append([input("a", 1)]);
  await journal.append([input("a", 2)]);
  expect(syncs).toBe(0);
  await clock.advance(100);
  // The timer hands the sync to the writer, which takes a few turns.
  await journal.append([]);
  await expect.poll(() => syncs).toBe(1);
  await clock.advance(1000);
  expect(syncs).toBe(1);

  await journal.append([input("a", 3)]);
  faults.sync = () => errno("EIO");
  await clock.advance(100);
  await expect
    .poll(() => codeOf(journal.append([input("a", 4)])))
    .toBe("unavailable");
  expect(await codeOf(journal.close())).toBe("unavailable");
});

test("a checkpoint that cannot be written does not undo the append it follows", async () => {
  const { privateKey } = generateKeys();
  const faults: Faults = {
    write: (name, bytes) =>
      name.startsWith("checkpoints") && bytes.length > 0
        ? errno("ENOSPC")
        : bytes.length,
  };
  const journal = await open(tempDir(), {
    fs: faultyFs(faults),
    signingKey: privateKey,
    checkpointEvery: 1,
  });
  await journal.append([input("a", 1)]);
  await expect(journal.checkpoint()).rejects.toMatchObject({ retryable: true });
  delete faults.write;
  await journal.append([input("a", 2)]);
  await expect
    .poll(async () => (await journal.verify()).checkpoints.last?.seq)
    .toBe(2);
  await journal.close();
});

test("records read back after a failed sync are put on disk before the journal builds on them", async () => {
  const dir = tempDir();
  const disk = new PowerCutFs();
  const first = await open(dir, { fs: disk });
  await first.append([input("a", 1)]);
  disk.failNextSync = true;
  const failed = first.append([input("a", "in the cache only")], {});
  expect(await codeOf(failed)).toBe("unavailable");
  await first.close();

  // A new process, the same kernel, and so the same cache.
  const second = await open(dir, { fs: disk });
  expect(second.head().seq).toBe(2);
  await second.append([input("a", 3)]);
  rmSync(path.join(dir, "lock"));

  const third = await open(dir, { fs: disk.cut(new Prng(1)) });
  expect(third.head().seq).toBe(3);
  expect((await third.verify()).problems).toEqual([]);
  await third.close();
});

// The central promise, tried against a disk that forgets. The power goes at
// any step, also in the middle of opening, sealing, and closing. Sometimes only
// the process goes, and then no policy may lose what it acknowledged.
test.each(["always", "never"] as const)(
  "after a power cut with sync %s the journal opens on whole batches",
  async (sync) => {
    const { privateKey } = generateKeys();
    let lost = 0;
    let torn = 0;
    let refused = 0;
    for (let seed = 0; seed < 200; seed += 1) {
      const prng = new Prng(`power cut ${sync} ${seed}`);
      const dir = tempDir();
      let disk = new PowerCutFs();
      let written: { batch: string[]; state: "open" | "kept" | "refused" }[] =
        [];
      let isPowerLost = false;
      const crash = (prng: Prng): void => {
        if (prng.chance(0.3)) disk = disk.restart();
        else {
          disk = disk.cut(prng);
          isPowerLost = true;
        }
      };
      for (let life = 0; life < 6; life += 1) {
        const where = `seed ${seed}, life ${life}`;
        rmSync(path.join(dir, "lock"), { force: true });
        if (life < 5) disk.powerFor(prng.int(60));
        let journal: FileJournal;
        try {
          journal = await open(dir, {
            fs: disk,
            sync,
            segmentBytes: 4096,
            signingKey: privateKey,
            checkpointEvery: 7,
          });
        } catch (error) {
          expect(error, where).toMatchObject({ code: "unavailable" });
          crash(prng);
          continue;
        }
        const { head, problems } = await journal.verify();
        expect(problems, where).toEqual([]);
        const found = (await all(journal)).map((record) => String(record.data));
        written = written.filter((item) => item.state !== "refused");
        let batches = 0;
        let count = 0;
        while (count < head.seq) {
          count += written[batches]?.batch.length ?? Number.POSITIVE_INFINITY;
          batches += 1;
        }
        expect(count, where).toBe(head.seq);
        const expected = written.slice(0, batches);
        expect(found, where).toEqual(expected.flatMap((item) => item.batch));
        if (sync === "always" || !isPowerLost) {
          const gone = written.slice(batches);
          expect(
            gone.filter((item) => item.state === "kept"),
            where,
          ).toEqual([]);
        }
        if (journal.recovery.torn) torn += 1;
        lost += written.length - batches;
        written = expected.map((item) => ({ ...item, state: "kept" }));

        disk.isFull = () => prng.chance(0.05);
        const pending: Promise<unknown>[] = [];
        for (let index = prng.int(20); index > 0; index -= 1) {
          const batch = Array.from({ length: 1 + prng.int(4) }, (_, item) => {
            const filler = "x".repeat(prng.int(1200));
            return `${life}/${index}/${item}/${filler}`;
          });
          const item: (typeof written)[number] = { batch, state: "open" };
          written.push(item);
          const append = journal
            .append(batch.map((text) => input(`s${text.length % 3}`, text)))
            .then(
              () => {
                item.state = "kept";
              },
              (error: { retryable: boolean }) => {
                // Retryable means that nothing was stored, and that is held
                // against the disk too.
                if (error.retryable) {
                  item.state = "refused";
                  refused += 1;
                }
              },
            );
          pending.push(append);
          if (prng.chance(0.5)) await append;
        }
        await Promise.all(pending);
        if (prng.chance(0.3)) await journal.close().catch(() => {});
        isPowerLost = false;
        crash(prng);
      }
    }
    // The run is worth something only if the disk did forget.
    expect(lost).toBeGreaterThan(200);
    expect(torn).toBeGreaterThan(25);
    expect(refused).toBeGreaterThan(50);
  },
);
