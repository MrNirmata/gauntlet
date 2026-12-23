import { GauntletError } from "../base/errors.ts";
import type { CandleSeries } from "../market/index.ts";
import type { Grid, GridSymbol } from "./data.ts";
import type { MarketView } from "./types.ts";

type Field = "open" | "high" | "low" | "close" | "volume";

// The view of one run. The runner moves it forward one bar at a time. What it
// returns are copies, so a strategy cannot reach the columns behind it.
//
// A candle that is missing reads as NaN. A symbol without a candle at the
// current bar is not in `symbols`, so a coin that is not listed yet and one
// that is gone look the same as they did at the time.
export class GridView implements MarketView {
  readonly #grid: Grid;
  readonly #bySymbol: ReadonlyMap<string, GridSymbol>;
  #index: number;
  #symbols: readonly string[] = [];

  constructor(grid: Grid, index: number) {
    this.#grid = grid;
    this.#bySymbol = new Map(grid.symbols.map((item) => [item.symbol, item]));
    this.#index = -1;
    this.moveTo(index);
  }

  moveTo(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.#grid.length) {
      throw new GauntletError("invalid-argument", `there is no bar ${index}`);
    }
    if (index < this.#index) {
      throw new GauntletError("invalid-argument", "a view does not go back");
    }
    this.#index = index;
    const listed = this.#grid.symbols.filter(
      (item) => item.present[index] === 1,
    );
    // The same array while nothing changes, which is nearly always.
    if (
      listed.length !== this.#symbols.length ||
      listed.some((item, at) => item.symbol !== this.#symbols[at])
    ) {
      this.#symbols = Object.freeze(listed.map((item) => item.symbol));
    }
  }

  get index(): number {
    return this.#index;
  }

  get now(): number {
    return (this.#grid.t[this.#index] as number) + this.#grid.intervalMs;
  }

  get symbols(): readonly string[] {
    return this.#symbols;
  }

  open(symbol: string, back = 0): number {
    return this.#read("open", symbol, back);
  }

  high(symbol: string, back = 0): number {
    return this.#read("high", symbol, back);
  }

  low(symbol: string, back = 0): number {
    return this.#read("low", symbol, back);
  }

  close(symbol: string, back = 0): number {
    return this.#read("close", symbol, back);
  }

  volume(symbol: string, back = 0): number {
    return this.#read("volume", symbol, back);
  }

  closes(symbol: string, count: number): Float64Array {
    const { close } = this.#candles(symbol);
    if (!Number.isInteger(count) || count < 0) {
      throw new GauntletError("invalid-argument", `${count} is not a count`);
    }
    const from = this.#index + 1 - count;
    if (from < 0) this.#tooEarly(count);
    return close.slice(from, this.#index + 1);
  }

  funding(symbol: string): number | undefined {
    const item = this.#item(symbol);
    const row = item.fundingRow[this.#index] as number;
    return item.funding?.rate[row];
  }

  #read(field: Field, symbol: string, back: number): number {
    const column = this.#candles(symbol)[field];
    if (!Number.isInteger(back)) {
      throw new GauntletError("invalid-argument", `back is ${back}`);
    }
    if (back < 0) {
      throw new GauntletError(
        "denied",
        `look-ahead: ${symbol} was read ${-back} bars past the last closed candle`,
      );
    }
    if (back > this.#index) this.#tooEarly(back + 1);
    return column[this.#index - back] as number;
  }

  #candles(symbol: string): CandleSeries {
    return this.#item(symbol).candles;
  }

  #item(symbol: string): GridSymbol {
    const item = this.#bySymbol.get(symbol);
    if (!item) throw new GauntletError("not-found", `no symbol ${symbol}`);
    return item;
  }

  #tooEarly(count: number): never {
    throw new GauntletError(
      "invalid-argument",
      `${count} candles were asked for and ${this.#index + 1} have closed. Raise the warmup`,
    );
  }
}
