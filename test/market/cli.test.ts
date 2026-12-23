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
import { VirtualClock } from "../../src/base/clock.ts";
import { findCommand, runCommand } from "../../src/base/command.ts";
import { marketCommands } from "../../src/market/cli.ts";
import recorded from "./fixtures/info.json" with { type: "json" };
import { drive, fakeInfo } from "./support.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "gauntlet-data-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function run(line: string, answers: Record<string, unknown> = recorded) {
  const clock = new VirtualClock(Date.UTC(2026, 11, 23, 1, 31));
  const { fetch } = fakeInfo(clock, (body) => answers[body.type]);
  const argv = line.split(" ");
  const command = findCommand(marketCommands({ fetch }), argv);
  if (!command) throw new Error(`no command for ${line}`);
  let [out, err] = ["", ""];
  const code = await drive(
    clock,
    runCommand(command, argv, {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      cwd: dir,
      env: {},
      signal: new AbortController().signal,
      clock,
    }),
  );
  return { code, out, err };
}

// The funding answer has no pages: the same rows whatever is asked.
function once(answers: Record<string, unknown>) {
  let served = false;
  return Object.defineProperty(
    { ...answers, meta: recorded.metaAndAssetCtxs[0] },
    "fundingHistory",
    {
      get: () => {
        const rows = served ? [] : answers.fundingHistory;
        served = !served;
        return rows;
      },
    },
  );
}

const FETCH =
  "data fetch --symbols BTC --out real --from 2026-12-22T21:00Z --json";

describe("gauntlet data", () => {
  it("fetches, verifies, shows, and checks a dataset", async () => {
    const fetched = await run(FETCH, once(recorded));
    expect(fetched.code).toBe(0);
    const summary = JSON.parse(fetched.out);
    expect(summary).toMatchObject({
      name: "real",
      from: "2026-12-22T22:00:00Z",
      to: "2026-12-23T01:00:00Z",
      conflicts: [],
      missing: [
        { series: "candles", reason: "before-first", rows: 1 },
        { series: "funding", reason: "before-first", rows: 1 },
      ],
    });
    expect((await run("data verify real")).code).toBe(0);
    const shown = await run("data show real --symbol BTC --tail 1");
    expect(shown.out).toContain("2026-12-23T00:00:00Z");
    // The candle of 01:00 was still open.
    expect(shown.out).not.toContain("01:00:00Z");
    expect(
      await run("data quality real --json").then(({ out }) => JSON.parse(out)),
    ).toMatchObject({ ok: true });
  });

  it("exits 1 and keeps what is stored when a merge finds another candle", async () => {
    await run(FETCH, once(recorded));
    const before = readFileSync(path.join(dir, "real/manifest.json"), "utf8");
    const candles = recorded.candleSnapshot.map((row, i) =>
      i === 1 ? { ...row, h: "50000.0" } : row,
    );
    const merged = await run(
      `${FETCH} --merge`,
      once({ ...recorded, candleSnapshot: candles }),
    );
    expect(merged.code).toBe(1);
    expect(JSON.parse(merged.out).conflicts).toEqual([
      expect.objectContaining({
        t: "2026-12-22T23:00:00Z",
        field: "high",
        stored: "48798",
        incoming: "50000",
      }),
    ]);
    const after = readFileSync(path.join(dir, "real/manifest.json"), "utf8");
    expect(JSON.parse(after).files).toEqual(JSON.parse(before).files);
    // Without --merge it does not touch a dataset that is there.
    const refused = await run(FETCH, once(recorded));
    expect([refused.code, refused.err]).toEqual([
      2,
      expect.stringContaining("already holds"),
    ]);
  });

  it("exits 1 on a damaged dataset and 2 when there is none", async () => {
    await run("data synth --process noise --bars 50 --out made");
    const name = readdirSync(path.join(dir, "made")).find((file) =>
      file.startsWith("candles"),
    ) as string;
    writeFileSync(path.join(dir, "made", name), "x");
    const damaged = await run("data verify made --json");
    expect(damaged.code).toBe(1);
    expect(JSON.parse(damaged.out)).toMatchObject({ ok: false });
    expect((await run("data verify nowhere")).code).toBe(2);
  });

  it("makes a synthetic dataset with the parameters it was given", async () => {
    const line =
      "data synth --process momentum --set sharpe=2,lookback=12 --symbols A,B --correlation 0.4 --seed 9 --bars 100 --out made --json";
    const { code, out } = await run(line);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({
      synthetic: {
        seed: 9,
        params: { sharpe: 2, lookback: 12, volatility: 0.6 },
        truth: { sharpe: 2 },
      },
      symbols: [{ symbol: "A", candles: 100 }, { symbol: "B" }],
    });
    for (const bad of [
      "--set sharp=2",
      "--set sharpe=x",
      "--set kind=1",
      "--bars 0",
      "--symbols A,B --correlation 1",
    ]) {
      expect(
        (await run(`data synth --process momentum --out other ${bad}`)).code,
        bad,
      ).toBe(2);
    }
  });

  it("prices a market order against the book", async () => {
    const { code, out } = await run(
      "data book BTC --size 0.18 --levels 2 --json",
    );
    expect(code).toBe(0);
    const result = JSON.parse(out);
    expect(result.bids).toEqual([
      { price: "47394", size: "0.00211" },
      { price: "47392", size: "0.17778" },
    ]);
    // 0.00211 at 47394, 0.17778 at 47392, and 0.00011 at 47388.
    const average =
      (0.00211 * 47394 + 0.17778 * 47392 + 0.00011 * 47388) / 0.18;
    expect(Number(result.sell.average)).toBeCloseTo(average, 6);
    expect(result.sell).toMatchObject({
      complete: true,
      worst: "47388",
      levels: 3,
    });
  });
});
