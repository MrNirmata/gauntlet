// node bench/journal.ts [records]
//
// Appends per second for each sync policy, one at a time and many at once,
// and how long a journal takes to open and to verify. The files go to the
// system temp directory, so the numbers are those of that disk.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { systemClock } from "../src/base/clock.ts";
import {
  type FileJournalOptions,
  type Journal,
  memoryJournal,
  openFileJournal,
} from "../src/journal/index.ts";

const records = Number(process.argv[2] ?? 200_000);
if (!Number.isSafeInteger(records) || records < 1000) {
  process.stderr.write("usage: node bench/journal.ts [records, from 1000]\n");
  process.exit(2);
}
const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-bench-"));

// About 300 bytes, the size of a gateway decision.
const data = {
  tool: "write_file",
  verdict: "allow",
  rule: "workspace-only",
  args: { path: "src/main.ts", bytes: 1834 },
  trace: "4bf92f3577b34da6a3ce929d0e0e4736",
  note: "x".repeat(140),
};

async function timed(task: () => Promise<unknown>): Promise<number> {
  const start = systemClock.monotonic();
  await task();
  return systemClock.monotonic() - start;
}

function print(label: string, value: string): void {
  process.stdout.write(`${label.padEnd(44)}${value.padStart(14)}\n`);
}

const rate = (count: number, ms: number): string =>
  `${Math.round((count / ms) * 1000).toLocaleString("en")}/s`;

// `writers` loops, each of which waits for its append before the next one.
async function append(
  journal: Journal,
  count: number,
  writers: number,
): Promise<number> {
  let left = count;
  const loop = async (_: unknown, writer: number): Promise<void> => {
    while (left > 0) {
      left -= 1;
      await journal.append([
        { stream: `run:${writer}`, type: "decision", data },
      ]);
    }
  };
  return timed(() => Promise.all(Array.from({ length: writers }, loop)));
}

async function appendTo(
  label: string,
  options: FileJournalOptions,
  count: number,
  writers: number,
): Promise<string> {
  const dir = path.join(root, label.replaceAll(/\W+/g, "-"));
  const journal = await openFileJournal(dir, options);
  print(label, rate(count, await append(journal, count, writers)));
  await journal.close();
  return dir;
}

try {
  await appendTo("always, 1 writer", { sync: "always" }, 500, 1);
  await appendTo("always, 64 writers", { sync: "always" }, 20_000, 64);
  const big = await appendTo(
    "always, 1024 writers",
    { sync: "always" },
    records,
    1024,
  );
  await appendTo("interval, 64 writers", { sync: "interval" }, records, 64);
  await appendTo("never, 64 writers", { sync: "never" }, records, 64);
  const memory = memoryJournal();
  print("memory, 64 writers", rate(records, await append(memory, records, 64)));

  const open = async (label: string): Promise<void> => {
    let scanned = 0;
    const ms = await timed(async () => {
      const journal = await openFileJournal(big, { readOnly: true });
      scanned = journal.recovery.scanned;
      await journal.close();
    });
    print(`${label}, ${scanned} records read`, `${ms.toFixed(0)} ms`);
  };
  await open(`open ${records} records with index`);
  const journal = await openFileJournal(big, { readOnly: true });
  print("verify", `${(await timed(() => journal.verify())).toFixed(0)} ms`);
  const read = await timed(async () => {
    for await (const _ of journal.read());
  });
  print("read all", rate(records, read));
  rmSync(path.join(big, "index.cache"));
  await open(`open ${records} records without`);
} finally {
  rmSync(root, { recursive: true });
}
