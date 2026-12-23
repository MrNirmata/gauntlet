import { expect, test } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { canonicalJson, type Json } from "../../src/base/json.ts";
import { Prng } from "../../src/base/prng.ts";
import { memoryJournal } from "../../src/journal/memory.ts";
import type {
  AppendInput,
  AppendOptions,
  Journal,
  ReadOptions,
} from "../../src/journal/types.ts";
import { all, codeOf, open, silent, tempDir, unsynced } from "./support.ts";

// Thousands of journals are opened one after another. That takes seconds, and
// a busy machine makes it many times that.
const SLOW = 120_000;

type Row = AppendInput & { readonly seq: number; readonly version: number };

// The contract in the plainest form: a list, searched from the front.
class Model {
  rows: Row[] = [];

  append(
    inputs: readonly AppendInput[],
    { expectedVersion }: AppendOptions,
  ): Row[] | "conflict" {
    const rows = [...this.rows];
    let isNew = false;
    const results = inputs.map((input) => {
      const { stream, type, key, data } = input;
      const same = rows.find(
        (row) => key !== undefined && row.stream === stream && row.key === key,
      );
      if (same) {
        const isEqual =
          same.type === type &&
          canonicalJson(same.data) === canonicalJson(data);
        return isEqual ? same : undefined;
      }
      isNew = true;
      const version = rows.filter((row) => row.stream === stream).length + 1;
      const row = { ...input, seq: rows.length + 1, version };
      rows.push(row);
      return row;
    });
    if (results.includes(undefined)) return "conflict";
    if (isNew && expectedVersion !== undefined) {
      const stream = inputs[0]?.stream;
      const at = this.rows.filter((row) => row.stream === stream).length;
      if (at !== expectedVersion) return "conflict";
    }
    this.rows = rows;
    return results as Row[];
  }

  read(options: ReadOptions): Row[] {
    const { stream, streamPrefix = "", types, from = 1, limit } = options;
    return this.rows
      .filter((row) => stream === undefined || row.stream === stream)
      .filter((row) => row.stream.startsWith(streamPrefix))
      .filter((row) => types === undefined || types.includes(row.type))
      .filter((row) => row.seq >= from)
      .slice(0, limit);
  }
}

const STREAMS = ["run:1", "run:2", "eval:1", "x"];
const TYPES = ["start", "step", "end"];

function randomData(prng: Prng): Json {
  switch (prng.int(5)) {
    case 0:
      return prng.int(3);
    case 1:
      return { b: prng.int(2), a: [null, true] };
    case 2:
      return "é\u2028".repeat(prng.int(40));
    case 3:
      return { size: "x".repeat(prng.int(700)) };
    default:
      return null;
  }
}

function randomInput(prng: Prng, stream: string): AppendInput {
  return {
    stream,
    type: prng.pick(TYPES),
    data: randomData(prng),
    ...(prng.chance(0.4) ? { key: `k${prng.int(12)}` } : {}),
  };
}

function randomRead(prng: Prng, head: number): ReadOptions {
  return {
    ...(prng.chance(0.4) ? { stream: prng.pick(STREAMS) } : {}),
    ...(prng.chance(0.3) ? { streamPrefix: prng.pick(["run:", "e", ""]) } : {}),
    ...(prng.chance(0.3) ? { types: [prng.pick(TYPES), "none"] } : {}),
    ...(prng.chance(0.5) ? { from: 1 + prng.int(head + 2) } : {}),
    ...(prng.chance(0.4) ? { limit: prng.int(8) } : {}),
  };
}

test(
  "file, memory, and a list agree on random appends and reads",
  async () => {
    let conflicts = 0;
    for (let seed = 0; seed < 40; seed += 1) {
      const prng = new Prng(`model ${seed}`);
      const clock = new VirtualClock(5);
      const dir = tempDir();
      const reopen = () =>
        open(dir, { clock, fs: unsynced, segmentBytes: 1024 + prng.int(4000) });
      const model = new Model();
      const memory = memoryJournal({ clock, logger: silent, id: "test" });
      let file = await reopen();
      const reader = await open(dir, { readOnly: true });
      for (let step = 0; step < 80; step += 1) {
        const where = `seed ${seed}, step ${step}`;
        clock.set(clock.now() + prng.int(3));
        const choice = prng.int(20);
        if (choice < 12) {
          // Some at once, so that they share a group and see each other.
          const calls = Array.from({ length: 1 + prng.int(4) }, () => {
            const stream = prng.pick(STREAMS);
            const isGuarded = prng.chance(0.4);
            const inputs = Array.from({ length: 1 + prng.int(4) }, () =>
              randomInput(prng, isGuarded ? stream : prng.pick(STREAMS)),
            );
            const expectedVersion = Math.max(
              0,
              memory.version(stream) + prng.int(3) - 1,
            );
            return { inputs, options: isGuarded ? { expectedVersion } : {} };
          });
          const run = (journal: Journal) =>
            Promise.all(
              calls.map(({ inputs, options }) =>
                journal
                  .append(inputs, options)
                  .catch((error: { code: string }) => error.code),
              ),
            );
          const [fromFile, fromMemory] = [await run(file), await run(memory)];
          expect(fromFile, where).toEqual(fromMemory);
          const expected = calls.map(({ inputs, options }) =>
            model.append(inputs, options),
          );
          for (const [index, answer] of expected.entries()) {
            if (answer === "conflict") {
              conflicts += 1;
              expect(fromFile[index], where).toBe("conflict");
            } else expect(fromFile[index], where).toMatchObject(answer);
          }
        } else if (choice < 17) {
          const options = randomRead(prng, model.rows.length);
          const records = await all(file, options);
          expect(records, where).toEqual(await all(memory, options));
          expect(records, where).toMatchObject(model.read(options));
          expect(records, where).toHaveLength(model.read(options).length);
        } else if (choice === 17) {
          await file.seal();
        } else if (choice === 18) {
          await reader.refresh();
          expect(reader.head(), where).toEqual(memory.head());
        } else {
          await file.close();
          file = await reopen();
        }
        expect(file.head(), where).toEqual(memory.head());
        expect(file.streams(), where).toEqual(memory.streams());
      }
      await reader.refresh();
      expect(await all(reader)).toEqual(await all(memory));
      expect((await file.verify()).problems, `seed ${seed}`).toEqual([]);
      expect((await memory.verify()).ok).toBe(true);
      expect(await codeOf(reader.append([]))).toBe("denied");
      await file.close();
    }
    expect(conflicts).toBeGreaterThan(200);
  },
  SLOW,
);
