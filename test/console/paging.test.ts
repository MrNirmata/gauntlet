import path from "node:path";
import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { silentLogger } from "../../src/base/log.ts";
import { Prng } from "../../src/base/prng.ts";
import type { RunView } from "../../src/console/index.ts";
import { newestFirst, type Ordered } from "../../src/console/paging.ts";
import { TIMELINE_ROWS } from "../../src/console/runs.ts";
import type { JournalRecord } from "../../src/journal/index.ts";
import { createRuntime } from "../../src/runtime/index.ts";
import { calls, makeAgent, makeTool, ok } from "../runtime/support.ts";
import {
  journalAt,
  openPage,
  type Page,
  records,
  START,
  sourceId,
  tempDir,
} from "./support.ts";

type Entry = { readonly seq: number; readonly ts: number };

const listOf = (entries: readonly Entry[]): Ordered => ({
  length: entries.length,
  seq: (index) => entries[index]?.seq ?? 0,
  ts: (index) => entries[index]?.ts ?? 0,
});

describe("a list over several journals", () => {
  it("has everything once and in order, however much is added between two pages", () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const prng = new Prng(seed);
      const names = ["a", "b", "c"]
        .slice(0, 1 + prng.int(3))
        .map((name) => name.repeat(10));
      const lists = new Map<string, Entry[]>(names.map((name) => [name, []]));
      let now = 0;
      const grow = (most: number): void => {
        for (let count = prng.int(most); count > 0; count -= 1) {
          // Often the same time in two journals.
          now += prng.int(2);
          const list = lists.get(
            prng.chance(0.5) ? (names[0] ?? "") : (names.at(-1) ?? ""),
          );
          const seq = (list?.at(-1)?.seq ?? 0) + 1 + prng.int(3);
          list?.push({ seq, ts: now });
        }
      };
      grow(60);
      const wanted = [...lists].flatMap(([source, entries]) =>
        entries.map(({ seq, ts }) => ({ source, seq, ts })),
      );
      const limit = 1 + prng.int(9);
      const got: typeof wanted = [];
      let cursor: string | undefined;
      do {
        const { picks, older } = newestFirst(
          [...lists].map(([source, entries]) => ({
            source,
            list: listOf(entries),
          })),
          cursor,
          limit,
        );
        expect(picks.length).toBeLessThanOrEqual(limit);
        for (const { source, index } of picks) {
          const { seq = 0, ts = 0 } = lists.get(source)?.[index] ?? {};
          got.push({ source, seq, ts });
        }
        cursor = older;
        grow(8);
      } while (cursor !== undefined && got.length <= wanted.length);
      const keysOf = (entries: typeof wanted): string[] =>
        entries.map(({ source, seq }) => `${source} ${seq}`).sort();
      expect(keysOf(got), `seed ${seed}`).toEqual(keysOf(wanted));
      expect(got.map(({ ts }) => ts)).toEqual(
        wanted.map(({ ts }) => ts).sort((a, b) => b - a),
      );
    }
  });
});

type Rows = {
  readonly rows: readonly Record<string, unknown>[];
  readonly older?: string;
};

// Every page of a list, with something done between two of them.
async function walk(
  page: Page,
  route: string,
  between: () => Promise<void>,
): Promise<{ rows: Record<string, unknown>[]; pages: number }> {
  const rows: Record<string, unknown>[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const join = route.includes("?") ? "&" : "?";
    const { status, body } = await page.get<Rows & { records?: Rows }>(
      cursor === undefined ? route : `${route}${join}cursor=${cursor}`,
    );
    expect(status).toBe(200);
    const list = body.records ?? body;
    rows.push(...list.rows);
    cursor = list.older;
    pages += 1;
    await between();
  } while (cursor !== undefined && pages < 100);
  return { rows, pages };
}

describe("the pages of a journal that grows", () => {
  it("have each run once, over two journals", async () => {
    const clock = new VirtualClock(START);
    const dir = tempDir();
    const agent = makeAgent([{ text: "done" }], []);
    const runtimes = await Promise.all(
      ["one", "two"].map(async (name) =>
        createRuntime({
          journal: await journalAt(path.join(dir, name), clock),
          clock,
          logger: silentLogger,
        }),
      ),
    );
    let made = 0;
    const run = async (): Promise<string> => {
      made += 1;
      const runId = `r${made}`;
      await clock.advance(1000);
      await runtimes[made % 3 === 0 ? 1 : 0]?.run(agent, "x", { runId });
      return runId;
    };
    const wanted: string[] = [];
    for (let count = 0; count < 120; count += 1) wanted.unshift(await run());
    const page = await openPage(dir, clock);
    const { rows, pages } = await walk(page, "runs", async () => {
      await run();
      await run();
    });
    expect(pages).toBe(3);
    expect(rows.map(({ id }) => id)).toEqual(wanted);
    expect(rows.every(({ status }) => status === "completed")).toBe(true);
  });

  it("have each record once, of the journal and of one stream", async () => {
    const clock = new VirtualClock(START);
    const dir = tempDir();
    const journal = await journalAt(path.join(dir, "j"), clock);
    for (let count = 0; count < 60; count += 1) {
      await journal.append([...records("a:1", 1), ...records("b:1", 2)]);
    }
    const page = await openPage(dir, clock);
    const source = await sourceId(page, "j");
    const all: JournalRecord[] = [];
    for await (const record of journal.read({ from: 1 })) all.push(record);
    for (const stream of [undefined, "a:1", "b:1"]) {
      const wanted = all
        .filter((record) => stream === undefined || record.stream === stream)
        .map(({ seq }) => seq);
      // The journal comes newest first. A stream can only be read from its
      // start, so what is added comes at the end.
      if (stream === undefined) wanted.reverse();
      const given = stream === undefined ? "" : `&stream=${stream}`;
      const { rows } = await walk(
        page,
        `journal?source=${source}${given}`,
        async () => {
          const more = await journal.append(records("a:1", 3));
          all.push(...more);
        },
      );
      const seqs = rows.map(({ seq }) => seq);
      expect(seqs.slice(0, wanted.length)).toEqual(wanted);
      expect(new Set(seqs).size).toBe(seqs.length);
      if (stream === undefined) expect(seqs).toHaveLength(wanted.length);
    }
  });

  it("have the whole timeline of a long run", async () => {
    const clock = new VirtualClock(START);
    const dir = tempDir();
    const journal = await journalAt(path.join(dir, "j"), clock);
    const runtime = createRuntime({ journal, clock, logger: silentLogger });
    const steps = 45;
    const agent = makeAgent(
      Array.from({ length: steps }, (_, at) =>
        calls(
          { name: "look", args: { at } },
          { name: "look", args: { at: -at } },
        ),
      ),
      [makeTool("look", ({ at }) => ok(`saw ${at}`))],
    );
    await runtime.run(agent, "x", { runId: "long" });
    const page = await openPage(dir, clock);
    const source = await sourceId(page, "j");
    const seen: number[] = [];
    let before: number | undefined;
    let pages = 0;
    do {
      const { body } = await page.get<RunView>(
        `run?source=${source}&id=long${before === undefined ? "" : `&before=${before}`}`,
      );
      const seqs = body.items.map(({ seq }) => seq);
      expect(seqs.length).toBeLessThanOrEqual(TIMELINE_ROWS);
      seen.unshift(...seqs);
      before = body.earlier;
      pages += 1;
    } while (before !== undefined && pages < 50);
    expect(pages).toBeGreaterThan(1);
    expect(seen).toEqual([...new Set(seen)].sort((a, b) => a - b));
    const wanted: number[] = [];
    for await (const { seq, type } of journal.read({ stream: "run:long" })) {
      if (type === "call.finished" || type === "model.finished")
        wanted.push(seq);
    }
    const listed = new Set(seen);
    expect(wanted.filter((seq) => !listed.has(seq))).toEqual([]);
  });

  it("refuse a cursor that is not one", async () => {
    const page = await openPage(tempDir());
    for (const cursor of [
      "x",
      "0",
      "aaaaaaaaaa.1_",
      "aaaaaaaaaa.-1",
      "_",
      "a".repeat(4000),
    ]) {
      const { status } = await page.get(`runs?cursor=${cursor}`);
      expect(status, cursor).toBe(400);
    }
  });
});
