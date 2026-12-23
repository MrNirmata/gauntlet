import type { VirtualClock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import { type Fixed, fromFloat, toNumber } from "../base/fixed.ts";
import type {
  BookLevel,
  CandleSeries,
  FundingSeries,
  Instrument,
  Side,
} from "../market/types.ts";
import type { Exchange } from "./exchange.ts";
import { FUNDING_CAP } from "./market.ts";
import type { MarketUpdate, QuoteFeed } from "./quotes.ts";
import { finestTick, roundPrice, roundSize } from "./rules.ts";

export type CandleMarketOptions = {
  // With external pricing. The feed is one on the same exchange.
  readonly exchange: Exchange;
  readonly feed: QuoteFeed;
  // Moved by step() and by nobody else.
  readonly clock: VirtualClock;
  readonly series: CandleSeries;
  readonly funding?: FundingSeries;
  // The account whose worst case the path takes. Without one the path goes
  // to the near end of the bar first.
  readonly against?: string;
  // Distance from best bid to best ask, as a fraction of the price.
  readonly spread?: number;
  readonly levels?: number;
  // Share of the volume of the bar that each side of the book shows, spread
  // evenly over the points of the path.
  readonly depthShare?: number;
  // Points on each of the three legs of a bar.
  readonly pointsPerLeg?: number;
};

const DEFAULT_SPREAD = 0.0004;
const DEFAULT_LEVELS = 5;
const DEFAULT_DEPTH_SHARE = 0.1;
const DEFAULT_POINTS = 4;

// Turns candles into a book that moves. Candles say how far the price went
// and not in what order, nor what stood in the book, so both are made up
// here, against whoever trades:
//
// The middle of the book goes open, one extreme, the other, close, in
// straight lines. The extreme that hurts the open position comes first, so a
// bar that holds both the stop and the target hits the stop.
//
// The middle reaches the extremes and the quotes stand half a spread away
// from it. A buy order at the low of the bar sees the lowest ask above its
// price and is not filled. The market has to trade through an order.
export class CandleMarket {
  readonly #exchange: Exchange;
  readonly #feed: QuoteFeed;
  readonly #clock: VirtualClock;
  readonly #series: CandleSeries;
  readonly #funding: FundingSeries | undefined;
  readonly #against: string | undefined;
  readonly #instrument: Instrument;
  readonly #spread: number;
  readonly #levels: number;
  readonly #depthShare: number;
  readonly #pointsPerLeg: number;
  #bar = 0;
  #path: number[] = [];
  #point = 0;
  #paid = 0;

  constructor(options: CandleMarketOptions) {
    const { exchange, series } = options;
    const instrument = exchange.instruments.find(
      (item) => item.symbol === series.symbol,
    );
    if (!instrument) {
      throw new GauntletError("not-found", `no market ${series.symbol}`);
    }
    this.#exchange = exchange;
    this.#feed = options.feed;
    this.#clock = options.clock;
    this.#series = series;
    this.#funding = options.funding;
    this.#against = options.against;
    this.#instrument = instrument;
    this.#spread = options.spread ?? DEFAULT_SPREAD;
    this.#levels = options.levels ?? DEFAULT_LEVELS;
    this.#depthShare = options.depthShare ?? DEFAULT_DEPTH_SHARE;
    this.#pointsPerLeg = options.pointsPerLeg ?? DEFAULT_POINTS;
    if (
      !(this.#spread >= 0 && this.#spread < 1) ||
      !(this.#depthShare > 0 && this.#depthShare <= 1) ||
      !Number.isInteger(this.#levels) ||
      this.#levels < 1 ||
      !Number.isInteger(this.#pointsPerLeg) ||
      this.#pointsPerLeg < 1 ||
      series.intervalMs <= 3 * this.#pointsPerLeg
    ) {
      throw new GauntletError(
        "invalid-config",
        "a candle option is out of range",
      );
    }
  }

  // The bar being played. Its high, low and close are not known to anyone who
  // trades in it.
  get bar(): number {
    return this.#bar;
  }

  // Moves to the next point of the path, and gives whoever sleeps on the
  // clock their turn on the way. False when the candles are over.
  async step(): Promise<boolean> {
    const series = this.#series;
    if (this.#bar >= series.length) return false;
    if (this.#point === 0) this.#path = this.#plan();
    const open = series.t[this.#bar] as number;
    const last = this.#path.length - 1;
    // The close is the last millisecond of the bar and not the first of the
    // next one.
    const t = open + Math.floor(((series.intervalMs - 1) * this.#point) / last);
    await this.#payFunding(t);
    await this.#clock.advanceTo(t);
    const middle = this.#path[this.#point] as number;
    this.#show(middle, t);
    this.#point += 1;
    if (this.#point > last) {
      this.#point = 0;
      this.#bar += 1;
    }
    return true;
  }

  // To the end of the bar.
  async playBar(): Promise<boolean> {
    if (!(await this.step())) return false;
    while (this.#point !== 0) await this.step();
    return true;
  }

  #plan(): number[] {
    const at = this.#bar;
    const { open, high, low, close } = this.#series;
    const o = open[at] as number;
    const h = high[at] as number;
    const l = low[at] as number;
    const c = close[at] as number;
    if (!(l > 0 && l <= Math.min(o, c) && h >= Math.max(o, c))) {
      throw new GauntletError(
        "invalid-argument",
        `candle ${at} is not a candle`,
      );
    }
    const downFirst = this.#downFirst(c >= o);
    const corners = downFirst ? [o, l, h, c] : [o, h, l, c];
    const path = [o];
    for (let leg = 1; leg < corners.length; leg += 1) {
      const from = corners[leg - 1] as number;
      const to = corners[leg] as number;
      for (let point = 1; point < this.#pointsPerLeg; point += 1) {
        path.push(from + ((to - from) * point) / this.#pointsPerLeg);
      }
      // The corner itself, without the rounding of the line to it.
      path.push(to);
    }
    return path;
  }

  #downFirst(rose: boolean): boolean {
    if (this.#against === undefined) return rose;
    const { symbol } = this.#instrument;
    const position = this.#exchange
      .account(this.#against)
      .positions.find((item) => item.symbol === symbol);
    return position ? position.size > 0n : rose;
  }

  async #payFunding(until: number): Promise<void> {
    const funding = this.#funding;
    while (funding && this.#paid < funding.length) {
      const t = funding.t[this.#paid] as number;
      if (t > until) return;
      const rate = funding.rate[this.#paid] as number;
      this.#paid += 1;
      // A payment from before the first candle met no position.
      if (t < this.#clock.now()) continue;
      await this.#clock.advanceTo(t);
      this.#feed.push({
        type: "funding",
        t,
        symbol: this.#instrument.symbol,
        rate: Math.min(FUNDING_CAP, Math.max(-FUNDING_CAP, rate)),
      });
    }
  }

  #show(middle: number, t: number): void {
    const { symbol } = this.#instrument;
    const volume = this.#series.volume[this.#bar] as number;
    const share =
      (volume * this.#depthShare) / this.#path.length / this.#levels;
    const size = roundSize(this.#instrument, fromFloat(share, "floor"));
    const mark = fromFloat(middle);
    const updates: MarketUpdate[] = [
      {
        type: "book",
        book: {
          t,
          symbol,
          bids: this.#ladder("buy", middle, size),
          asks: this.#ladder("sell", middle, size),
        },
      },
      { type: "mark", t, symbol, mark },
    ];
    for (const update of updates) this.#feed.push(update);
  }

  // Levels half a spread apart, the first one half a spread from the middle,
  // each rounded away from it.
  #ladder(side: Side, middle: number, size: Fixed): BookLevel[] {
    if (size === 0n) return [];
    const instrument = this.#instrument;
    const step = Math.max(
      (middle * this.#spread) / 2,
      toNumber(finestTick(instrument)),
    );
    const levels: BookLevel[] = [];
    for (let level = 1; level <= this.#levels; level += 1) {
      const away = side === "buy" ? -step * level : step * level;
      const price = roundPrice(
        instrument,
        fromFloat(Math.max(0, middle + away)),
        side === "buy" ? "floor" : "ceil",
      );
      if (price > 0n && price !== levels.at(-1)?.price) {
        levels.push({ price, size });
      }
    }
    return levels;
  }
}

// Plays a recorded stream of updates, each at its own time.
export async function playTape(
  clock: VirtualClock,
  updates: Iterable<MarketUpdate> | AsyncIterable<MarketUpdate>,
  feed: { push(update: MarketUpdate): boolean },
): Promise<number> {
  let used = 0;
  for await (const update of updates) {
    const t = timeOf(update);
    if (t < clock.now()) {
      throw new GauntletError("invalid-argument", "the tape goes back in time");
    }
    await clock.advanceTo(t);
    if (feed.push(update)) used += 1;
  }
  return used;
}

function timeOf(update: MarketUpdate): number {
  switch (update.type) {
    case "book":
      return update.book.t;
    case "trade":
      return update.trade.t;
    case "mark":
    case "funding":
      return update.t;
  }
}
