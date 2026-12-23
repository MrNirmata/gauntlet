import { statSync, truncateSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { codeOf, input, open, tempDir } from "./support.ts";

test("a reader follows a writer over segments, and hears of each record once", async () => {
  const dir = tempDir();
  const writer = await open(dir, { segmentBytes: 1024 });
  await writer.append([input("a", 0)]);
  const reader = await open(dir, { readOnly: true });
  const seen: number[] = [];
  reader.subscribe((record) => seen.push(record.seq));
  let total = 0;
  for (let index = 1; index <= 30; index += 1) {
    await writer.append([
      input("a", "x".repeat(index * 10)),
      input("b", index),
    ]);
    if (index % 4 === 0) total += await reader.refresh();
    if (index % 7 === 0) await writer.seal();
  }
  total += await reader.refresh();
  expect(total).toBe(60);
  expect(seen).toEqual(Array.from({ length: 60 }, (_, index) => index + 2));
  expect(reader.head()).toEqual(writer.head());
  expect(await reader.refresh()).toBe(0);
  expect((await reader.verify()).problems).toEqual([]);
  await writer.close();
  expect(await reader.refresh()).toBe(0);
  await reader.close();
});

test("a reader opens and scans while a writer is at full speed", async () => {
  const dir = tempDir();
  const writer = await open(dir, { segmentBytes: 8192 });
  let writing = true;
  const work = (async () => {
    for (let index = 0; index < 300; index += 1) {
      await Promise.all([
        writer.append([input("a", index), input("a", "x".repeat(300))]),
        writer.append([input("b", index)]),
      ]);
    }
    writing = false;
  })();
  let opened = 0;
  while (writing) {
    const reader = await open(dir, { readOnly: true });
    const before = reader.head().seq;
    await reader.refresh();
    expect(reader.head().seq).toBeGreaterThanOrEqual(before);
    // Whole batches only.
    expect(reader.version("a") % 2).toBe(0);
    await reader.close();
    opened += 1;
  }
  await work;
  expect(opened).toBeGreaterThan(5);
  await writer.close();
});

test("a reader that saw records a crash then took back is told to open again", async () => {
  const dir = tempDir();
  const file = path.join(dir, "segment-0000000000000001.log");
  const writer = await open(dir, { sync: "never" });
  await writer.append([input("a", 1)]);
  const size = statSync(file).size;
  await writer.append([input("a", "not on disk yet")]);
  const reader = await open(dir, { readOnly: true });
  expect(reader.head().seq).toBe(2);
  await writer.close();
  truncateSync(file, size);
  expect(await codeOf(reader.refresh())).toBe("unavailable");
  const next = await open(dir);
  await next.append([input("a", "something else 1")]);
  expect(await codeOf(reader.refresh())).toBe("unavailable");
  await next.close();
});

test("a reader whose records went to the archive is told to open again", async () => {
  const root = tempDir();
  const dir = path.join(root, "live");
  const writer = await open(dir);
  await writer.append([input("a", 1)]);
  await writer.seal();
  const reader = await open(dir, { readOnly: true });
  await writer.append([input("a", 2)]);
  await writer.seal();
  await writer.append([input("a", 3)]);
  await writer.archive({ to: path.join(root, "old") });
  expect(await codeOf(reader.refresh())).toBe("unavailable");
  const again = await open(dir, { readOnly: true });
  expect(again.version("a")).toBe(3);
  expect(again.firstSeq()).toBe(3);
  await writer.close();
});
