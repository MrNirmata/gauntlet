import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixed } from "../../src/base/fixed.ts";
import { sha256 } from "../../src/base/json.ts";
import {
  type DatasetInput,
  loadDataset,
  MANIFEST,
  mergeDataset,
  writeDataset,
} from "../../src/market/dataset.ts";
import { type FileOps, nodeFiles } from "../../src/market/files.ts";
import { HOUR_MS } from "../../src/market/interval.ts";
import { checkDataset } from "../../src/market/quality.ts";
import {
  candleSeries,
  fundingSeries,
  tradeSeries,
} from "../../src/market/series.ts";
import { hourlyFunding } from "../../src/market/synth.ts";
import type { Candle } from "../../src/market/types.ts";
import type { MarketData } from "../../src/research/types.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "gauntlet-data-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function candle(hour: number, close = 100 + hour): Candle {
  return {
    t: hour * HOUR_MS,
    open: close - 0.5,
    high: close + 1,
    low: close - 1,
    close,
    volume: 10,
    trades: 3,
  };
}

function input(
  hours: readonly number[],
  extra: Partial<DatasetInput> = {},
): DatasetInput {
  const last = Math.max(...hours);
  return {
    name: "test",
    source: "a test",
    intervalMs: HOUR_MS,
    asOf: (last + 1) * HOUR_MS,
    candles: [
      candleSeries(
        "BTC",
        HOUR_MS,
        hours.map((hour) => candle(hour)),
      ),
    ],
    funding: [
      fundingSeries(
        "BTC",
        hours.map((hour) => ({
          t: hour * HOUR_MS,
          symbol: "BTC",
          rate: 1e-5,
          premium: 0,
        })),
      ),
    ],
    ...extra,
  };
}

const closes = (): number[] =>
  Array.from(loadDataset(dir).candles.get("BTC")?.close ?? []);

describe("a dataset on disk", () => {
  it("comes back as it was written, trades with exact sizes included", () => {
    const trades = [
      {
        t: 5,
        symbol: "kPEPE",
        price: fixed("0.0123"),
        size: fixed("9000000000.00000001"),
        side: "buy",
        id: "7",
      },
      {
        t: 5,
        symbol: "kPEPE",
        price: fixed("0.0124"),
        size: fixed("1"),
        side: "sell",
        id: "8",
      },
    ] as const;
    const written = writeDataset(
      dir,
      input([1, 2, 3], {
        trades: [tradeSeries("kPEPE", trades)],
        fetchedAt: 99,
      }),
    );
    const read: MarketData = loadDataset(dir);
    expect(read).toEqual(written);
    expect(loadDataset(dir).trades.get("kPEPE")?.size[0]).toBe(
      900_000_000_000_000_001n,
    );
    expect(read.manifest).toMatchObject({
      symbols: ["BTC", "kPEPE"],
      from: HOUR_MS,
      to: 4 * HOUR_MS,
      rows: 8,
      fetchedAt: 99,
    });
  });

  it("refuses a candle that had not closed", () => {
    expect(() =>
      writeDataset(dir, input([1, 2], { asOf: 3 * HOUR_MS - 1 })),
    ).toThrow("had not closed");
    writeDataset(dir, input([1, 2]));
    expect(() =>
      mergeDataset(dir, input([2, 3], { asOf: 4 * HOUR_MS - 1 })),
    ).toThrow("had not closed");
    expect(closes()).toEqual([101, 102]);
  });

  it("does not write over a dataset", () => {
    writeDataset(dir, input([1]));
    expect(() => writeDataset(dir, input([2]))).toThrow("already holds");
  });

  it("adds new rows, and keeps the stored one where the two differ", () => {
    writeDataset(dir, input([1, 2, 3]));
    const changed = [candle(2), candle(3, 999), candle(4)];
    const { report } = mergeDataset(
      dir,
      input([2, 3, 4], { candles: [candleSeries("BTC", HOUR_MS, changed)] }),
    );
    expect(report[0]).toEqual({
      symbol: "BTC",
      kind: "candles",
      added: 1,
      identical: 1,
      conflicts: [
        {
          symbol: "BTC",
          t: 3 * HOUR_MS,
          field: "open",
          stored: "102.5",
          incoming: "998.5",
        },
      ],
    });
    expect(closes()).toEqual([101, 102, 103, 104]);
    // The files of the first version are gone.
    expect(readdirSync(dir)).toHaveLength(3);
  });

  it("merges older rows in front and tells trades of one millisecond apart", () => {
    const trade = (t: number, id: string) => ({
      t,
      id,
      symbol: "BTC",
      price: fixed(1),
      size: fixed(1),
      side: "buy" as const,
    });
    writeDataset(
      dir,
      input([5], {
        trades: [tradeSeries("BTC", [trade(9, "a"), trade(9, "b")])],
      }),
    );
    mergeDataset(
      dir,
      input([1, 2], {
        trades: [
          tradeSeries("BTC", [trade(8, "a"), trade(9, "b"), trade(9, "c")]),
        ],
      }),
    );
    expect(closes()).toEqual([101, 102, 105]);
    expect(loadDataset(dir).trades.get("BTC")?.id).toEqual([
      "a",
      "a",
      "b",
      "c",
    ]);
  });

  it("does not mix sources or intervals", () => {
    writeDataset(dir, input([1]));
    expect(() =>
      mergeDataset(dir, input([2], { source: "elsewhere" })),
    ).toThrow("came from");
    const synthetic = { generator: "gbm", seed: 1, params: {}, truth: {} };
    expect(() => mergeDataset(dir, input([2], { synthetic }))).toThrow(
      "synthetic",
    );
  });

  it("notices a file that was changed, cut, removed, or swapped", () => {
    writeDataset(
      dir,
      input([1, 2, 3], {
        candles: ["BTC", "ETH"].map((symbol) =>
          candleSeries(symbol, HOUR_MS, [candle(1), candle(2), candle(3)]),
        ),
      }),
    );
    const names = readdirSync(dir).filter((name) => name.endsWith(".bin"));
    for (const name of names) {
      const file = path.join(dir, name);
      const good = readFileSync(file);
      const bad = Buffer.from(good);
      bad[bad.length - 1] = (bad[bad.length - 1] as number) ^ 1;
      for (const bytes of [bad, good.subarray(1), Buffer.alloc(0)]) {
        writeFileSync(file, bytes);
        expect(() => loadDataset(dir), name).toThrow(
          "does not match its digest",
        );
      }
      rmSync(file);
      expect(() => loadDataset(dir), name).toThrow("is missing");
      writeFileSync(file, good);
    }
    // Right digests, and the file of one symbol under the name of another.
    const manifestFile = path.join(dir, MANIFEST);
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    const btc = names.find((name) => name.startsWith("candles-BTC")) as string;
    const eth = btc.replace("BTC", "ETH");
    writeFileSync(path.join(dir, eth), readFileSync(path.join(dir, btc)));
    const files = Object.fromEntries(
      Object.entries(manifest.files).filter(
        ([name]) => !name.startsWith("candles-ETH"),
      ),
    );
    files[eth] = manifest.files[btc];
    writeFileSync(manifestFile, JSON.stringify({ ...manifest, files }));
    expect(() => loadDataset(dir)).toThrow("another series inside");
  });

  it("does not follow a file name out of its directory", () => {
    writeDataset(dir, input([1]));
    const file = path.join(dir, MANIFEST);
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    const digest = sha256("x");
    for (const name of [
      "../secret",
      "/etc/passwd",
      `candles-../x-${digest.slice(0, 12)}.bin`,
    ]) {
      writeFileSync(
        file,
        JSON.stringify({ ...manifest, files: { [name]: digest } }),
      );
      expect(() => loadDataset(dir), name).toThrowError(
        expect.objectContaining({ code: "corrupt" }),
      );
    }
    for (const change of [
      { rows: 7 },
      { from: 0 },
      { symbols: ["ETH"] },
      { format: 2 },
      { name: 5 },
    ]) {
      writeFileSync(file, JSON.stringify({ ...manifest, ...change }));
      expect(() => loadDataset(dir), JSON.stringify(change)).toThrowError(
        expect.objectContaining({ code: "corrupt" }),
      );
    }
  });
});

class PowerCut extends Error {}

// Stops at the given operation. The write it stops at gets half of its bytes
// to the disk.
function failingAt(limit: number): { files: FileOps; steps(): number } {
  let step = 0;
  const cut = (): boolean => {
    step += 1;
    if (step > limit) throw new PowerCut();
    return step === limit;
  };
  return {
    steps: () => step,
    files: {
      ...nodeFiles,
      write(file, bytes) {
        if (cut()) {
          nodeFiles.write(file, bytes.subarray(0, bytes.length >> 1));
          throw new PowerCut();
        }
        nodeFiles.write(file, bytes);
      },
      rename(from, to) {
        if (cut()) throw new PowerCut();
        nodeFiles.rename(from, to);
      },
      remove(file) {
        if (cut()) throw new PowerCut();
        nodeFiles.remove(file);
      },
      syncDir(at) {
        if (cut()) throw new PowerCut();
        nodeFiles.syncDir(at);
      },
    },
  };
}

describe("a crash while a dataset is written", () => {
  it("leaves the old version or the new one, at every step of a merge", () => {
    const before = [101, 102];
    const after = [101, 102, 103];
    let committed = 0;
    for (let limit = 1; ; limit += 1) {
      rmSync(dir, { recursive: true, force: true });
      writeDataset(dir, input([1, 2]));
      const { files, steps } = failingAt(limit);
      let finished = true;
      try {
        mergeDataset(dir, input([2, 3]), { files });
      } catch (error) {
        if (!(error instanceof PowerCut)) throw error;
        finished = false;
      }
      const found = closes();
      expect([before, after], `cut at step ${limit}`).toContainEqual(found);
      if (found.length === after.length) committed += 1;
      // The next run finishes the job and clears what the crash left.
      mergeDataset(dir, input([2, 3]));
      expect(closes()).toEqual(after);
      expect(readdirSync(dir), `cut at step ${limit}`).toHaveLength(3);
      if (finished) {
        expect(steps()).toBeGreaterThan(8);
        break;
      }
    }
    expect(committed).toBeGreaterThan(1);
  });

  it("leaves no dataset or a whole one when it is the first", () => {
    for (let limit = 1; limit < 50; limit += 1) {
      rmSync(dir, { recursive: true, force: true });
      try {
        writeDataset(dir, input([1, 2]), { files: failingAt(limit).files });
        return;
      } catch (error) {
        if (!(error instanceof PowerCut)) throw error;
      }
      if (readdirSync(dir).includes(MANIFEST)) {
        expect(closes()).toEqual([101, 102]);
      } else {
        writeDataset(dir, input([1, 2]));
        expect(readdirSync(dir)).toHaveLength(3);
      }
    }
    expect.unreachable("the write never got through");
  });

  it("notices a second writer that committed in between", () => {
    writeDataset(dir, input([1]));
    let raced = false;
    const files: FileOps = {
      ...nodeFiles,
      syncDir(at) {
        nodeFiles.syncDir(at);
        if (raced) return;
        raced = true;
        mergeDataset(dir, input([2]));
      },
    };
    expect(() => mergeDataset(dir, input([3]), { files })).toThrow(
      "someone else",
    );
    expect(closes()).toEqual([101, 102]);
  });
});

describe("the committed dataset", () => {
  const dataset = loadDataset(
    path.join(import.meta.dirname, "../../data/hyperliquid-1h"),
  );

  it("matches its manifest, has no gap, and breaks no rule of the exchange", () => {
    const { manifest } = dataset;
    expect(manifest.synthetic).toBeUndefined();
    expect(manifest.symbols).toHaveLength(10);
    expect(manifest.to).toBeLessThanOrEqual(manifest.fetchedAt as number);
    const report = checkDataset(dataset);
    expect(report.issues.filter(({ check }) => check !== "outlier")).toEqual(
      [],
    );
    for (const series of dataset.candles.values()) {
      expect(series.length).toBe((manifest.to - manifest.from) / HOUR_MS);
    }
  });

  // Two columns that were fetched apart from the formula in the documentation.
  // If a column were shifted by a row or read with the wrong scale, this is
  // where it would show.
  it("has funding rates that follow from their premiums", () => {
    let hours = 0;
    let off = 0;
    for (const { rate, premium } of dataset.funding.values()) {
      premium.forEach((value, row) => {
        hours += 1;
        if (Math.abs(hourlyFunding(value) - (rate[row] as number)) > 1e-9)
          off += 1;
      });
    }
    expect(hours).toBe(50_000);
    expect(off).toBe(0);
  });
});
