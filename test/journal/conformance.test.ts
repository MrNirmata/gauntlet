import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { canonicalJson } from "../../src/base/json.ts";
import { memoryJournal } from "../../src/journal/memory.ts";
import type { Journal } from "../../src/journal/types.ts";
import {
  all,
  codeOf,
  input,
  open,
  silent,
  tempDir,
  unsynced,
} from "./support.ts";

type Make = (clock: VirtualClock) => Promise<Journal>;

const kinds: [string, Make][] = [
  [
    "memory",
    async (clock) => memoryJournal({ clock, logger: silent, id: "test" }),
  ],
  ["file", (clock) => open(tempDir(), { clock })],
  [
    "file with tiny segments",
    (clock) => open(tempDir(), { clock, fs: unsynced, segmentBytes: 1024 }),
  ],
];

describe.each(kinds)("%s journal", (_name, make) => {
  const start = (): Promise<Journal> => make(new VirtualClock(1_000));

  test("numbers records across the journal and within each stream", async () => {
    const journal = await start();
    await journal.append([input("a", 1), input("b", 2), input("a", 3)]);
    await journal.append([input("b", 4)]);
    const records = await all(journal);
    expect(records.map((r) => [r.seq, r.stream, r.version, r.data])).toEqual([
      [1, "a", 1, 1],
      [2, "b", 1, 2],
      [3, "a", 2, 3],
      [4, "b", 2, 4],
    ]);
    expect(journal.version("a")).toBe(2);
    expect(journal.version("nobody")).toBe(0);
    expect(journal.streams()).toEqual(["a", "b"]);
    expect(journal.streams("b")).toEqual(["b"]);
    await journal.close();
  });

  test("chains records the way the contract says, by an independent count", async () => {
    const journal = await start();
    await journal.append([input("a", { z: 1, a: "é\n" }, "k"), input("b", [])]);
    let prev = createHash("sha256")
      .update("gauntlet-journal-genesis-v1\ntest")
      .digest("hex");
    for (const { hash, ...body } of await all(journal)) {
      expect(body.prev).toBe(prev);
      prev = createHash("sha256").update(canonicalJson(body)).digest("hex");
      expect(hash).toBe(prev);
    }
    expect(journal.head()).toEqual({ seq: 2, hash: prev });
    expect(await journal.verify()).toMatchObject({ ok: true, records: 2 });
    await journal.close();
  });

  test("refuses a stream that is not at the expected version and writes nothing", async () => {
    const journal = await start();
    await journal.append([input("a", 1)], { expectedVersion: 0 });
    const late = journal.append([input("a", 2), input("a", 3)], {
      expectedVersion: 0,
    });
    await expect(late).rejects.toMatchObject({
      code: "conflict",
      details: { stream: "a", expected: 0, actual: 1 },
    });
    expect(journal.head().seq).toBe(1);
    await journal.append([input("a", 2)], { expectedVersion: 1 });
    expect(journal.version("a")).toBe(2);
    await journal.close();
  });

  test("lets one of many concurrent writers of a version win", async () => {
    const journal = await start();
    const codes = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        codeOf(journal.append([input("a", index)], { expectedVersion: 0 })),
      ),
    );
    expect(codes.filter((code) => code === "resolved")).toHaveLength(1);
    expect(codes.filter((code) => code === "conflict")).toHaveLength(19);
    await journal.close();
  });

  test("returns the first record for a key that is used again", async () => {
    const journal = await start();
    const [first] = await journal.append([input("a", { x: 1, y: 2 }, "k")]);
    const [again] = await journal.append([input("a", { y: 2, x: 1 }, "k")]);
    expect(again).toEqual(first);
    // The stream moved on, and the retry still carries the old version.
    const [retry] = await journal.append([input("a", { x: 1, y: 2 }, "k")], {
      expectedVersion: 0,
    });
    expect(retry).toEqual(first);
    expect(journal.head().seq).toBe(1);
    await journal.append([input("b", "other stream", "k")]);
    expect(journal.head().seq).toBe(2);
    await journal.close();
  });

  test("refuses a key that is used again for something else", async () => {
    const journal = await start();
    await journal.append([input("a", 1, "k")]);
    expect(await codeOf(journal.append([input("a", 2, "k")]))).toBe("conflict");
    const otherType = { stream: "a", type: "other", data: 1, key: "k" };
    expect(await codeOf(journal.append([otherType]))).toBe("conflict");
    const batch = [input("b", 1), input("a", 2, "k")];
    expect(await codeOf(journal.append(batch))).toBe("conflict");
    const inOne = [input("c", 1, "k"), input("c", 2, "k")];
    expect(await codeOf(journal.append(inOne))).toBe("conflict");
    expect(journal.streams()).toEqual(["a"]);
    await journal.close();
  });

  test("writes only what is new of a batch with keys in it", async () => {
    const journal = await start();
    const [one] = await journal.append([input("a", 1, "k1")]);
    const records = await journal.append([
      input("a", 1, "k1"),
      input("a", 2, "k2"),
      input("a", 2, "k2"),
    ]);
    expect(records[0]).toEqual(one);
    expect(records[1]).toEqual(records[2]);
    expect(records.map((record) => record.version)).toEqual([1, 2, 2]);
    expect(journal.version("a")).toBe(2);
    await journal.close();
  });

  test("answers concurrent appends with one key with one record", async () => {
    const journal = await start();
    const answers = await Promise.all(
      Array.from({ length: 10 }, () => journal.append([input("a", 1, "k")])),
    );
    expect(new Set(answers.map(([record]) => record?.hash)).size).toBe(1);
    expect(journal.head().seq).toBe(1);
    await journal.close();
  });

  test("keeps the order of concurrent appends and their batches whole", async () => {
    const journal = await start();
    await Promise.all(
      Array.from({ length: 200 }, (_, index) =>
        journal.append([input("a", [index, 0]), input("b", [index, 1])]),
      ),
    );
    const data = (await all(journal)).map((record) => record.data);
    expect(data).toEqual(
      Array.from({ length: 200 }, (_, index) => [
        [index, 0],
        [index, 1],
      ]).flat(),
    );
    expect((await journal.verify()).ok).toBe(true);
    await journal.close();
  });

  test("tells subscribers about every record in order before the append resolves", async () => {
    const journal = await start();
    const seen: number[] = [];
    journal.subscribe(() => {
      throw new Error("a listener with a bug");
    });
    const stop = journal.subscribe((record) => {
      seen.push(record.seq);
      expect(journal.head().seq).toBeGreaterThanOrEqual(record.seq);
    });
    const appends = Array.from({ length: 50 }, async (_, index) => {
      const [record] = await journal.append([input(`s${index % 3}`, index)]);
      expect(seen).toContain(record?.seq);
    });
    await Promise.all(appends);
    expect(seen).toEqual(Array.from({ length: 50 }, (_, index) => index + 1));
    stop();
    await journal.append([input("a", 1)]);
    expect(seen).toHaveLength(50);
    await journal.close();
  });

  test("lets a subscriber append", async () => {
    const journal = await start();
    let echoed: Promise<unknown> = Promise.resolve();
    journal.subscribe((record) => {
      if (record.stream === "a") {
        echoed = journal.append([input("echo", record.seq)]);
      }
    });
    await journal.append([input("a", 1)]);
    await echoed;
    expect((await all(journal, { stream: "echo" }))[0]?.data).toBe(1);
    await journal.close();
  });

  test("filters a read by stream, prefix, type, position, and count", async () => {
    const journal = await start();
    for (let index = 1; index <= 30; index += 1) {
      const stream = ["run:1", "run:2", "eval:1"][index % 3] as string;
      const type = index % 2 === 0 ? "even" : "odd";
      await journal.append([{ stream, type, data: index }]);
    }
    const seqs = async (options: Parameters<Journal["read"]>[0]) =>
      (await all(journal, options)).map((record) => record.seq);
    expect(await seqs({ stream: "run:2", from: 5, limit: 2 })).toEqual([7, 10]);
    expect(await seqs({ streamPrefix: "run:", from: 26 })).toEqual([
      27, 28, 30,
    ]);
    expect(await seqs({ types: ["even"], from: 25 })).toEqual([26, 28, 30]);
    expect(await seqs({ types: ["even"], limit: 3 })).toEqual([2, 4, 6]);
    expect(await seqs({ stream: "eval:1", streamPrefix: "run:" })).toEqual([]);
    expect(await seqs({ stream: "nobody" })).toEqual([]);
    expect(await seqs({ from: 31 })).toEqual([]);
    expect(await seqs({ limit: 0 })).toEqual([]);
    expect(await seqs({ types: [] })).toEqual([]);
    expect(await codeOf(all(journal, { from: 0 }))).toBe("invalid-argument");
    expect(await codeOf(all(journal, { limit: -1 }))).toBe("invalid-argument");
    await journal.close();
  });

  test("ends a read where the journal ended when the read began", async () => {
    const journal = await start();
    await journal.append([input("a", 1), input("a", 2)]);
    const seen: number[] = [];
    for await (const record of journal.read()) {
      seen.push(record.seq);
      await journal.append([input("a", "more")]);
    }
    expect(seen).toEqual([1, 2]);
    await journal.close();
  });

  test("stores what the data was at the time of the call", async () => {
    const journal = await start();
    const data = { list: [1, 2] };
    const appended = journal.append([input("a", data)]);
    data.list.push(3);
    const [record] = await appended;
    expect(record?.data).toEqual({ list: [1, 2] });
    const [read] = await all(journal);
    const mine = read?.data as { list: number[] } | undefined;
    mine?.list.push(9);
    expect((await all(journal))[0]?.data).toEqual({ list: [1, 2] });
    await journal.close();
  });

  test("keeps awkward values as they are", async () => {
    const journal = await start();
    const awkward = JSON.parse(
      '{"__proto__":{"a":1},"":"","\\u2028":"\\u0000\\n","n":[1e21,-0.5,5e-324,9007199254740993]}',
    );
    const stream = "run:ü\n\u202e";
    await journal.append([{ stream, type: "type with space", data: awkward }]);
    const [record] = await all(journal, { stream });
    expect(JSON.stringify(record?.data)).toBe(canonicalJson(awkward));
    expect(Object.hasOwn(record?.data as object, "__proto__")).toBe(true);
    expect((await journal.verify()).ok).toBe(true);
    await journal.close();
  });

  test("refuses input it could not give back", async () => {
    const journal = await start();
    const holes = new Array(2) as number[];
    const wrong = [
      input("", 1),
      { stream: "a", type: "", data: 1 },
      input("a", 1, ""),
      input("a\ud800", 1),
      input("a", "\udc00"),
      input("a", Number.NaN),
      input("a", holes),
      input("x".repeat(1025), 1),
    ];
    for (const item of wrong) {
      expect(await codeOf(journal.append([item, input("a", 1)]))).toBe(
        "invalid-argument",
      );
    }
    const twoStreams = [input("a", 1), input("b", 1)];
    expect(
      await codeOf(journal.append(twoStreams, { expectedVersion: 0 })),
    ).toBe("invalid-argument");
    const big = input("a", "x".repeat(16 * 1024 * 1024));
    expect(await codeOf(journal.append([big]))).toBe("limit-exceeded");
    expect(await journal.append([])).toEqual([]);
    expect(journal.head().seq).toBe(0);
    await journal.close();
  });

  test("finishes what was appended before close and refuses what comes after", async () => {
    const journal = await start();
    const before = journal.append([input("a", 1)]);
    const closing = journal.close();
    const after = codeOf(journal.append([input("a", 2)]));
    expect((await before)[0]?.seq).toBe(1);
    expect(await after).toBe("unavailable");
    await closing;
    await journal.close();
    expect(await codeOf(all(journal))).toBe("unavailable");
  });
});
