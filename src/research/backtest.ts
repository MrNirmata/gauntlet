import { GauntletError } from "../base/errors.ts";
import { YEAR_MS } from "../market/index.ts";
import type { Grid } from "./data.ts";
import type { TargetTable } from "./decide.ts";
import type { BacktestResult, CostModel, StrategyParams } from "./types.ts";

export type Execution = {
  // A decision at the close of bar t trades at the open of bar t + delayBars.
  readonly delayBars: number;
  // Account size in quote currency. Impact and capacity depend on it.
  readonly capital: number;
  // Targets whose absolute sum is above this are scaled down together.
  readonly maxGross: number;
  // A position within this distance of its target, as a fraction of equity,
  // is left alone. A target of 0 is always traded.
  readonly band: number;
  // Share of a bar's volume that one trade can take. The rest waits for the
  // next bar.
  readonly maxParticipation: number;
  // A symbol without candles for this many bars counts as gone.
  readonly staleBars: number;
};

export const DEFAULT_EXECUTION: Execution = {
  delayBars: 1,
  capital: 100_000,
  maxGross: 2,
  band: 0.01,
  maxParticipation: 0.1,
  staleBars: 48,
};

export type Backtest = BacktestResult & {
  // Part of `costs`. Negative when it was received.
  readonly funding: Float64Array;
  // Net return by symbol, one column each. A row adds up to `returns`.
  readonly contributions: Float64Array;
  readonly symbols: readonly string[];
  readonly trades: number;
  // Share of the bar's volume, one value for each trade.
  readonly participation: Float64Array;
  // Trades that waited because the symbol had no candle or no volume.
  readonly blocked: number;
  // Symbols that disappeared while they were held. They were closed at their
  // last price.
  readonly settled: readonly string[];
  // The equity reached zero. Everything after that is 0.
  readonly ruined: boolean;
};

const MAX_DELAY = 1000;

export function checkExecution(execution: Execution): void {
  const { delayBars, capital, maxGross, band, maxParticipation, staleBars } =
    execution;
  const bad =
    !Number.isInteger(delayBars) || delayBars < 1 || delayBars > MAX_DELAY
      ? "delayBars is a whole number from 1: the close that decides is not a price to trade at"
      : !(capital > 0 && capital < Number.POSITIVE_INFINITY)
        ? "capital is above 0"
        : !(maxGross > 0 && maxGross <= 50)
          ? "maxGross is above 0 and at most 50"
          : !(band >= 0 && band < 1)
            ? "band is from 0 to under 1"
            : !(maxParticipation > 0 && maxParticipation <= 1)
              ? "maxParticipation is above 0 and at most 1"
              : !Number.isInteger(staleBars) || staleBars < 1
                ? "staleBars is a whole number from 1"
                : undefined;
  if (bad) throw new GauntletError("invalid-config", bad);
}

export function checkCosts(costs: CostModel): void {
  const { takerFee, halfSpread, impact, makerFee } = costs;
  for (const value of [takerFee, halfSpread, impact]) {
    if (!(value >= 0 && value < 1)) {
      throw new GauntletError("invalid-config", `a cost of ${value}`);
    }
  }
  if (!(Math.abs(makerFee) < 1)) {
    throw new GauntletError("invalid-config", `a maker fee of ${makerFee}`);
  }
}

// Fees, spread, and impact by a factor. Funding is a transfer at a rate that
// is known, and does not grow with bad execution.
export function scaleCosts(costs: CostModel, factor: number): CostModel {
  return {
    ...costs,
    takerFee: costs.takerFee * factor,
    halfSpread: costs.halfSpread * factor,
    impact: costs.impact * factor,
  };
}

// Goes bar by bar from the close before to the close. In each bar, in this
// order: the old position moves to the open, funding stamped at the open is
// paid on it, the trade is done at the open, funding stamped inside the bar
// is paid at the open price, and the new position moves to the close. All
// trades take liquidity.
export function backtest(
  grid: Grid,
  targets: TargetTable,
  costs: CostModel,
  execution: Execution,
  label: { readonly strategy: string; readonly params: StrategyParams },
): Backtest {
  checkExecution(execution);
  checkCosts(costs);
  const { from, to, symbols } = targets;
  const width = symbols.length;
  if (
    width !== grid.symbols.length ||
    symbols.some((symbol, at) => symbol !== grid.symbols[at]?.symbol) ||
    to > grid.length
  ) {
    throw new GauntletError(
      "invalid-argument",
      "the targets are for another grid",
    );
  }
  const { delayBars, capital, maxGross, band } = execution;
  const rows = to - from;
  const returns = new Float64Array(rows);
  const gross = new Float64Array(rows);
  const paidCosts = new Float64Array(rows);
  const fundingPaid = new Float64Array(rows);
  const turnover = new Float64Array(rows);
  const exposure = new Float64Array(rows);
  const contributions = new Float64Array(rows * width);
  const participation: number[] = [];
  const settled: string[] = [];
  let blocked = 0;
  let ruined = false;

  // Money, in units of the starting equity.
  let equity = 1;
  const held = new Float64Array(width);
  const mark = new Float64Array(width);
  const missing = new Uint32Array(width);
  const profit = new Float64Array(width);
  const nextFunding = grid.symbols.map(({ funding }) => {
    const start = grid.t[from] as number;
    let row = 0;
    while (
      funding &&
      row < funding.length &&
      (funding.t[row] as number) < start
    )
      row += 1;
    return row;
  });
  const payFunding = (s: number, until: number): number => {
    const funding = grid.symbols[s]?.funding;
    if (!funding) return 0;
    let row = nextFunding[s] as number;
    let paid = 0;
    while (row < funding.length && (funding.t[row] as number) < until) {
      paid += (held[s] as number) * (funding.rate[row] as number);
      row += 1;
    }
    nextFunding[s] = row;
    return costs.funding ? paid : 0;
  };

  for (let row = 0; row < rows && !ruined; row += 1) {
    const bar = from + row;
    const start = grid.t[bar] as number;
    let moved = 0;
    let funding = 0;
    let cost = 0;
    profit.fill(0);
    const gain = (s: number, amount: number): void => {
      profit[s] = (profit[s] as number) + amount;
    };
    for (let s = 0; s < width; s += 1) {
      const { candles, present } = grid.symbols[s] as Grid["symbols"][number];
      const value = held[s] as number;
      if (present[bar] === 1) {
        const open = candles.open[bar] as number;
        if (value !== 0) {
          const change = value * (open / (mark[s] as number) - 1);
          held[s] = value + change;
          moved += change;
          gain(s, change);
        }
        mark[s] = open;
        missing[s] = 0;
      } else {
        missing[s] = (missing[s] as number) + 1;
      }
      // One millisecond past the open: a stamp at the open meets the old
      // position.
      const paid = payFunding(s, start + 1);
      funding += paid;
      gain(s, -paid);
      if (missing[s] === execution.staleBars && held[s] !== 0) {
        const fee =
          Math.abs(held[s] as number) * (costs.takerFee + costs.halfSpread);
        cost += fee;
        gain(s, -fee);
        held[s] = 0;
        settled.push(symbols[s] as string);
      }
    }
    const before = equity + moved - funding - cost;
    const decision = row - delayBars;
    if (decision >= 0 && before > 0) {
      let wanted = 0;
      for (let s = 0; s < width; s += 1) {
        wanted += Math.abs(targets.values[decision * width + s] as number);
      }
      const scale = wanted > maxGross ? maxGross / wanted : 1;
      for (let s = 0; s < width; s += 1) {
        const target = targets.values[decision * width + s] as number;
        let trade = target * scale * before - (held[s] as number);
        if (trade === 0) continue;
        if (target !== 0 && Math.abs(trade) <= band * before) continue;
        const { candles, present } = grid.symbols[s] as Grid["symbols"][number];
        const available =
          present[bar] === 1
            ? (candles.volume[bar] as number) * (candles.open[bar] as number)
            : 0;
        if (!(available > 0)) {
          blocked += 1;
          continue;
        }
        const most = (execution.maxParticipation * available) / capital;
        if (Math.abs(trade) > most) trade = Math.sign(trade) * most;
        const size = Math.abs(trade);
        const share = (size * capital) / available;
        const paid =
          size *
          (costs.takerFee + costs.halfSpread + costs.impact * Math.sqrt(share));
        held[s] = (held[s] as number) + trade;
        cost += paid;
        gain(s, -paid);
        turnover[row] = (turnover[row] as number) + size / before;
        participation.push(share);
      }
    }
    let grossHeld = 0;
    for (let s = 0; s < width; s += 1) {
      const paid = payFunding(s, start + grid.intervalMs);
      funding += paid;
      gain(s, -paid);
      const value = held[s] as number;
      const { candles, present } = grid.symbols[s] as Grid["symbols"][number];
      if (value === 0 && present[bar] !== 1) continue;
      if (present[bar] === 1) {
        const close = candles.close[bar] as number;
        const change = value * (close / (mark[s] as number) - 1);
        held[s] = value + change;
        moved += change;
        gain(s, change);
        mark[s] = close;
      }
      grossHeld += Math.abs(held[s] as number);
    }
    const after = equity + moved - funding - cost;
    ruined = after <= 0;
    // An account cannot lose more than it holds. The venue closes it first.
    const net = ruined ? -1 : after / equity - 1;
    returns[row] = net;
    paidCosts[row] = (cost + funding) / equity;
    gross[row] = net + (paidCosts[row] as number);
    fundingPaid[row] = funding / equity;
    exposure[row] = ruined ? 0 : grossHeld / after;
    const share = ruined ? 1 / (equity - after) : 1 / equity;
    for (let s = 0; s < width; s += 1) {
      contributions[row * width + s] = (profit[s] as number) * share;
    }
    equity = after;
  }
  return {
    ...label,
    t: grid.t.slice(from, to),
    returns,
    gross,
    costs: paidCosts,
    funding: fundingPaid,
    turnover,
    exposure,
    contributions,
    symbols,
    trades: participation.length,
    participation: Float64Array.from(participation),
    blocked,
    settled,
    ruined,
    barsPerYear: YEAR_MS / grid.intervalMs,
  };
}

export function equityCurve(returns: Float64Array): Float64Array {
  let equity = 1;
  return returns.map((value) => {
    equity *= 1 + value;
    return equity;
  });
}
