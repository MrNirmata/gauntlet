import { VirtualClock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import { fixed, fromFloat, toNumber, ZERO } from "../base/fixed.ts";
import {
  CandleMarket,
  Exchange,
  type MarketSpec,
  perpMarket,
  QuoteFeed,
  roundPrice,
  roundSize,
  tickAt,
} from "../venue/index.ts";
import { type backtest, checkExecution, type Execution } from "./backtest.ts";
import type { Grid } from "./data.ts";
import type { TargetTable } from "./decide.ts";
import type { CostModel } from "./types.ts";

export type Replay = {
  // Account value at the close of each bar, in units of the start.
  readonly equity: Float64Array;
  // How far apart this equity and that of the backtester may be, from lot and
  // tick sizes alone, in the same units.
  readonly bound: Float64Array;
  readonly fills: number;
  readonly fees: number;
};

export type Reconciliation = Replay & {
  readonly largestGap: number;
  // Of the bars, how many are inside the bound.
  readonly within: number;
  readonly agrees: boolean;
};

const ACCOUNT = "study";
const LEVERAGE = 50;
// The candle market shows a quarter of the bar's volume at each of its four
// points, on one level.
const POINTS = 4;
// Far enough from the quote to always cross it, and inside the price band.
const CROSS = 0.02;

// The settings under which both engines describe the same thing. The candle
// market has no impact, and a band would let a rounding error decide whether
// there is a trade.
export function comparable(
  costs: CostModel,
  execution: Execution,
): { costs: CostModel; execution: Execution } {
  return {
    costs: { ...costs, impact: 0 },
    execution: { ...execution, band: 0 },
  };
}

// Trades the same targets as orders on the simulated exchange, which has its
// own ledger in integers, its own matching, fees, and funding. Nothing of the
// backtester is used. Orders are sized from what the exchange says the
// account is worth and holds.
export async function replayThroughVenue(
  grid: Grid,
  targets: TargetTable,
  costs: CostModel,
  execution: Execution,
): Promise<Replay> {
  checkExecution(execution);
  if (costs.impact !== 0 || execution.band !== 0) {
    throw new GauntletError(
      "invalid-argument",
      "the exchange has no impact and no band, see comparable()",
    );
  }
  const { from, to } = targets;
  if (grid.symbols.some(({ present }) => present.includes(0))) {
    throw new GauntletError(
      "invalid-argument",
      "the exchange plays candles without holes only",
    );
  }
  const clock = new VirtualClock((grid.t[from] as number) - 1);
  const specs = grid.symbols.map(
    ({ symbol, candles }): MarketSpec =>
      perpMarket(symbol, {
        sizeDecimals: decimalsFor(candles.open[from] as number),
        maxLeverage: LEVERAGE,
        minNotional: ZERO,
      }),
  );
  const exchange = new Exchange({
    clock,
    markets: specs,
    pricing: "external",
    insuranceFund: fixed(1_000_000_000),
    fees: {
      tiers: [{ above: ZERO, taker: fromFloat(costs.takerFee), maker: ZERO }],
      rebates: [],
    },
  });
  const feed = new QuoteFeed({ exchange, now: () => clock.now() });
  exchange.openAccount(ACCOUNT);
  exchange.deposit(ACCOUNT, fromFloat(execution.capital));
  const markets = grid.symbols.map(({ symbol, candles, funding }) => {
    exchange.setLeverage(ACCOUNT, symbol, LEVERAGE);
    const cut = (column: Float64Array): Float64Array =>
      column.subarray(from, to);
    return new CandleMarket({
      exchange,
      feed,
      clock,
      series: {
        symbol,
        intervalMs: grid.intervalMs,
        length: to - from,
        t: cut(candles.t),
        open: cut(candles.open),
        high: cut(candles.high),
        low: cut(candles.low),
        close: cut(candles.close),
        volume: cut(candles.volume),
      },
      ...(costs.funding && funding ? { funding } : {}),
      spread: 2 * costs.halfSpread,
      levels: 1,
      depthShare: 1,
      pointsPerLeg: 1,
    });
  });

  const rows = to - from;
  const equity = new Float64Array(rows);
  const bound = new Float64Array(rows);
  let fills = 0;
  let error = 0;
  let last = 1;
  const width = specs.length;
  for (let row = 0; row < rows; row += 1) {
    const bar = from + row;
    // Every market shows its open before anything trades.
    for (const market of markets) await market.step();
    const decision = row - execution.delayBars;
    const account = exchange.account(ACCOUNT);
    const worth = toNumber(account.equity);
    const holds = new Map(
      account.positions.map((item) => [item.symbol, toNumber(item.size)]),
    );
    let slack = 0;
    const weights = specs.map((_, s) =>
      decision < 0 ? 0 : (targets.values[decision * width + s] as number),
    );
    const wanted = weights.reduce((sum, item) => sum + Math.abs(item), 0);
    const scale = Math.min(1, execution.maxGross / Math.max(wanted, 1e-300));
    for (const [s, spec] of specs.entries()) {
      const { instrument } = spec;
      const { candles, funding, fundingRow } = grid.symbols[
        s
      ] as Grid["symbols"][number];
      const open = candles.open[bar] as number;
      const lot = 10 ** -instrument.sizeDecimals;
      const held = holds.get(instrument.symbol) ?? 0;
      // What a rounded lot can be off by until the next trade.
      const next = candles.open[bar + 1] ?? (candles.close[bar] as number);
      slack +=
        lot *
        (Math.abs((candles.close[bar] as number) - open) +
          Math.abs(next - (candles.close[bar] as number)));
      if (decision < 0) continue;
      // Funding is paid at the last mark here and at the open there.
      const rate = funding?.rate[fundingRow[bar - 1] ?? -1] ?? 0;
      const before = candles.close[bar - 1] ?? open;
      slack +=
        Math.abs(rate * (held * (open - before))) + Math.abs(rate) * lot * open;
      const most = execution.maxParticipation * (candles.volume[bar] as number);
      const change = ((weights[s] as number) * scale * worth) / open - held;
      const units = Math.sign(change) * Math.min(Math.abs(change), most);
      const size = roundSize(instrument, fromFloat(Math.abs(units), "down"));
      if (size === 0n) continue;
      const side = units > 0 ? "buy" : "sell";
      const order = exchange.place(ACCOUNT, {
        clientId: `${row}/${instrument.symbol}`,
        symbol: instrument.symbol,
        side,
        size,
        price: roundPrice(
          instrument,
          fromFloat(open * (side === "buy" ? 1 + CROSS : 1 - CROSS)),
          side === "buy" ? "ceil" : "floor",
        ),
        tif: "ioc",
        reduceOnly: false,
      });
      if (order.status !== "filled") {
        throw new GauntletError(
          "internal",
          `the exchange left an order for ${instrument.symbol} ${order.status} at bar ${bar}: ${order.reject ?? order.cancelReason ?? ""}`,
        );
      }
      fills += 1;
      const traded = toNumber(size);
      const tick = toNumber(tickAt(instrument, order.averagePrice));
      slack +=
        // The quote is rounded away from the middle to a valid price.
        traded * tick * (1 + costs.takerFee) +
        // The fee is on the price paid here and on the middle there.
        traded * open * costs.halfSpread * costs.takerFee +
        lot * open * (costs.takerFee + costs.halfSpread);
    }
    for (let point = 1; point < POINTS; point += 1) {
      for (const market of markets) await market.step();
    }
    const now = toNumber(exchange.account(ACCOUNT).equity) / execution.capital;
    // An error once made grows and shrinks with the account.
    error = error * (1 + Math.abs(now / last - 1)) + slack / execution.capital;
    equity[row] = now;
    bound[row] = error;
    last = now;
  }
  return { equity, bound, fills, fees: toNumber(exchange.feesCollected) };
}

export function compareEngines(
  replay: Replay,
  result: Pick<ReturnType<typeof backtest>, "returns">,
): Reconciliation {
  let mine = 1;
  let largestGap = 0;
  let within = 0;
  result.returns.forEach((value, row) => {
    mine *= 1 + value;
    const gap = Math.abs(mine - (replay.equity[row] as number));
    largestGap = Math.max(largestGap, gap);
    if (gap <= (replay.bound[row] as number) + 1e-9) within += 1;
  });
  return {
    ...replay,
    largestGap,
    within,
    agrees: within === result.returns.length,
  };
}

// Lots worth about a unit of the quote currency, as the exchange lists them.
function decimalsFor(price: number): number {
  return Math.max(0, Math.min(5, Math.ceil(Math.log10(price))));
}
