import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { fixed } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import { readLedger } from "../../src/desk/attribution.ts";
import { replayStart } from "../../src/desk/replay.ts";
import { reportOf } from "../../src/desk/report.ts";
import { openFileJournal } from "../../src/journal/index.ts";
import { replayDecisions } from "../../src/risk/index.ts";
import { deskConfig, deskEvents, limits, market, play } from "./support.ts";

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("a replay", () => {
  it("gives the same hash for the same data and seed, in memory and on disk", async () => {
    const data = market({ bars: 180 });
    const first = await play(data);
    const second = await play(market({ bars: 180 }));
    expect(second.result).toEqual(first.result);
    const dir = await mkdtemp(path.join(tmpdir(), "desk-"));
    directories.push(dir);
    const clock = new VirtualClock(replayStart(data, 100));
    const journal = await openFileJournal(path.join(dir, "j"), {
      clock,
      id: "replay",
      sync: "never",
    });
    const third = await play(data, { clock, journal });
    expect(third.result).toEqual(first.result);
    await journal.close();
    expect((await first.journal.verify()).ok).toBe(true);
    expect(await deskEvents(first.journal, "order")).not.toEqual([]);
  });

  it("gives another hash for another seed, limit, or price", async () => {
    const data = market({ bars: 130 });
    const { head } = (await play(data)).result;
    const others = [
      await play(data, { seed: 2 }),
      await play(data, { limits: limits({ maxVar: 0.49 }) }),
      await play(data, { capital: fixed(100_001) }),
      await play(market({ bars: 130, seed: 2 })),
    ];
    for (const { result } of others)
      expect(result.head.hash).not.toBe(head.hash);
  });

  it("leaves decisions that the risk module comes to again", async () => {
    const { journal } = await play(market({ bars: 160 }));
    const report = await replayDecisions(journal, "risk:test");
    expect(report.decisions).toBeGreaterThan(50);
    expect(report.differences).toEqual([]);
  });

  it("does not play data with holes", async () => {
    const data = market({ bars: 150 });
    const series = data.candles.get("BBB");
    if (series === undefined) throw new Error("no BBB");
    const without = (column: Float64Array) =>
      Float64Array.from([...column].filter((_, row) => row !== 120));
    const holed = {
      ...series,
      length: 149,
      t: without(series.t),
      open: without(series.open),
      high: without(series.high),
      low: without(series.low),
      close: without(series.close),
      volume: without(series.volume),
      trades: without(series.trades),
    };
    const candles = new Map(data.candles).set("BBB", holed);
    await expect(play({ ...data, candles })).rejects.toThrow(
      /BBB has no candle at bar 120/,
    );
  });
});

// Equity is one number the venue works out by itself. The parts are added up
// from the fills, the funding, and the marks.
describe("attribution", () => {
  it("adds up to the last unit in random sessions", async () => {
    let fills = 0;
    let withTransfers = 0;
    for (let seed = 1; seed <= 12; seed += 1) {
      const prng = new Prng(seed);
      const { journal, result } = await play(market({ seed, bars: 160 }), {
        seed,
        capital: fixed(prng.int(200_000) + 5000),
        config: deskConfig({
          execution: {
            maxGross: 0.1 + prng.next() * 1.2,
            band: prng.next() * 0.01,
            participation: 0.02 + prng.next() * 0.3,
          },
        }),
        // Money comes and goes.
        onPoint: async ({ bar, exchange, session }) => {
          if (prng.next() > 0.02 || bar < 105) return;
          const amount = fixed((prng.next() * 1000 + 1).toFixed(8));
          const isDeposit = prng.next() < 0.7;
          if (isDeposit) exchange.deposit("desk", amount);
          else exchange.withdraw("desk", amount);
          const signed = isDeposit ? amount : (-amount as typeof amount);
          await session.gate.recordTransfer(signed, "ann");
          withTransfers += 1;
        },
      });
      const label = `seed ${seed}`;
      const ledger = await readLedger(journal, "risk:test");
      const found = ledger.result;
      if (found === undefined) throw new Error(label);
      fills += found.fills;
      expect(found.unexplained, label).toBe(0n);
      expect(found.to.equity, label).toBe(result.equity);
      let sum: bigint = found.transfers + found.adopted;
      for (const parts of found.bySymbol.values()) {
        for (const part of Object.values(parts)) sum += part;
      }
      expect(sum, label).toBe(found.change);
      // Costs cost.
      expect(found.parts.fee <= 0n && found.parts.spread <= 0n, label).toBe(
        true,
      );
    }
    expect(fills).toBeGreaterThan(1000);
    expect(withTransfers).toBeGreaterThan(20);
  }, 60_000);

  it("adds up from any moment on", async () => {
    const data = market({ bars: 160 });
    const { journal } = await play(data);
    const start = replayStart(data, 100);
    for (let hour = 0; hour < 60; hour += 7) {
      const from = start + hour * 3_600_000;
      const { account } = await reportOf(journal, "test", { from });
      expect(account?.unexplained, `hour ${hour}`).toBe(0n);
      expect(account?.from.t, `hour ${hour}`).toBeGreaterThanOrEqual(from);
    }
  });

  it("does not hide money that no record explains", async () => {
    const odd = (move: "deposit" | "withdraw") =>
      play(market({ bars: 130 }), {
        onPoint: ({ bar, exchange }) => {
          if (bar === 129) exchange[move]("desk", fixed("0.00000001"));
        },
      });
    const less = await reportOf((await odd("withdraw")).journal, "test");
    expect(less.account?.unexplained).toBeLessThan(0n);
    expect(less.differences).toMatchObject([{ kind: "balance-drift" }]);
    const more = await reportOf((await odd("deposit")).journal, "test");
    expect(more.differences).toMatchObject([{ kind: "balance-drift" }]);
  });
});
