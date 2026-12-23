import { GauntletError } from "../base/errors.ts";
import type { Fixed } from "../base/fixed.ts";
import type {
  Candle,
  CandleSeries,
  FundingRate,
  FundingSeries,
  Side,
  Trade,
} from "./types.ts";

// The contract's series plus the columns the exchange sends with them, so a
// file holds what was fetched.
export type StoredCandles = CandleSeries & { readonly trades: Float64Array };
export type StoredFunding = FundingSeries & { readonly premium: Float64Array };

export type StoredTrades = {
  readonly symbol: string;
  readonly length: number;
  readonly t: Float64Array;
  readonly price: readonly Fixed[];
  readonly size: readonly Fixed[];
  readonly side: readonly Side[];
  // Unique together with t, not alone.
  readonly id: readonly string[];
};

export function candleSeries(
  symbol: string,
  intervalMs: number,
  rows: readonly Candle[],
): StoredCandles {
  const column = (key: keyof Candle): Float64Array =>
    Float64Array.from(rows, (row) => row[key]);
  return {
    symbol,
    intervalMs,
    length: rows.length,
    t: column("t"),
    open: column("open"),
    high: column("high"),
    low: column("low"),
    close: column("close"),
    volume: column("volume"),
    trades: column("trades"),
  };
}

export function candleAt(series: StoredCandles, index: number): Candle {
  if (!(index >= 0 && index < series.length)) {
    throw new GauntletError("invalid-argument", `no candle ${index}`);
  }
  return {
    t: series.t[index] as number,
    open: series.open[index] as number,
    high: series.high[index] as number,
    low: series.low[index] as number,
    close: series.close[index] as number,
    volume: series.volume[index] as number,
    trades: series.trades[index] as number,
  };
}

export function fundingSeries(
  symbol: string,
  rows: readonly FundingRate[],
): StoredFunding {
  return {
    symbol,
    length: rows.length,
    t: Float64Array.from(rows, (row) => row.t),
    rate: Float64Array.from(rows, (row) => row.rate),
    premium: Float64Array.from(rows, (row) => row.premium),
  };
}

export function tradeSeries(
  symbol: string,
  rows: readonly Trade[],
): StoredTrades {
  return {
    symbol,
    length: rows.length,
    t: Float64Array.from(rows, (row) => row.t),
    price: rows.map((row) => row.price),
    size: rows.map((row) => row.size),
    side: rows.map((row) => row.side),
    id: rows.map((row) => row.id),
  };
}

// Two rows for one key that do not agree. The stored one was kept.
export type Conflict = {
  readonly symbol: string;
  readonly t: number;
  readonly field: string;
  readonly stored: string;
  readonly incoming: string;
};

export type Merged<T> = {
  readonly series: T;
  readonly added: number;
  // Rows that were already there with the same values.
  readonly identical: number;
  readonly conflicts: readonly Conflict[];
};

type Cell = number | bigint | string;
type Column = {
  readonly name: string;
  readonly stored: ArrayLike<Cell>;
  readonly incoming: ArrayLike<Cell>;
};

type Plan = {
  // Row numbers. An incoming row is written as -1 - row.
  readonly order: readonly number[];
  readonly added: number;
  readonly identical: number;
  readonly conflicts: readonly Conflict[];
};

export function mergeCandles(
  stored: StoredCandles,
  incoming: StoredCandles,
): Merged<StoredCandles> {
  sameSymbol(stored, incoming);
  if (stored.intervalMs !== incoming.intervalMs) {
    throw new GauntletError(
      "conflict",
      `${stored.symbol}: candles of ${stored.intervalMs}ms and ${incoming.intervalMs}ms do not merge`,
    );
  }
  const names = ["open", "high", "low", "close", "volume", "trades"] as const;
  const plan = planMerge(
    stored.symbol,
    stored.t,
    incoming.t,
    names.map((name) => ({
      name,
      stored: stored[name],
      incoming: incoming[name],
    })),
  );
  const take = (name: (typeof names)[number] | "t"): Float64Array =>
    takeFloats(plan, stored[name], incoming[name]);
  return {
    ...outcome(plan),
    series: {
      symbol: stored.symbol,
      intervalMs: stored.intervalMs,
      length: plan.order.length,
      t: take("t"),
      open: take("open"),
      high: take("high"),
      low: take("low"),
      close: take("close"),
      volume: take("volume"),
      trades: take("trades"),
    },
  };
}

export function mergeFunding(
  stored: StoredFunding,
  incoming: StoredFunding,
): Merged<StoredFunding> {
  sameSymbol(stored, incoming);
  const plan = planMerge(
    stored.symbol,
    stored.t,
    incoming.t,
    (["rate", "premium"] as const).map((name) => ({
      name,
      stored: stored[name],
      incoming: incoming[name],
    })),
  );
  return {
    ...outcome(plan),
    series: {
      symbol: stored.symbol,
      length: plan.order.length,
      t: takeFloats(plan, stored.t, incoming.t),
      rate: takeFloats(plan, stored.rate, incoming.rate),
      premium: takeFloats(plan, stored.premium, incoming.premium),
    },
  };
}

export function mergeTrades(
  stored: StoredTrades,
  incoming: StoredTrades,
): Merged<StoredTrades> {
  sameSymbol(stored, incoming);
  const plan = planMerge(
    stored.symbol,
    stored.t,
    incoming.t,
    (["price", "size", "side"] as const).map((name) => ({
      name,
      stored: stored[name],
      incoming: incoming[name],
    })),
    { stored: stored.id, incoming: incoming.id },
  );
  const take = <T>(mine: readonly T[], theirs: readonly T[]): T[] =>
    plan.order.map((row) => (row >= 0 ? mine[row] : theirs[-1 - row]) as T);
  return {
    ...outcome(plan),
    series: {
      symbol: stored.symbol,
      length: plan.order.length,
      t: takeFloats(plan, stored.t, incoming.t),
      price: take(stored.price, incoming.price),
      size: take(stored.size, incoming.size),
      side: take(stored.side, incoming.side),
      id: take(stored.id, incoming.id),
    },
  };
}

function sameSymbol(a: { symbol: string }, b: { symbol: string }): void {
  if (a.symbol !== b.symbol) {
    throw new GauntletError(
      "conflict",
      `${a.symbol} and ${b.symbol} do not merge`,
    );
  }
}

function outcome({ added, identical, conflicts }: Plan): Omit<Plan, "order"> {
  return { added, identical, conflicts };
}

function takeFloats(
  plan: Plan,
  stored: Float64Array,
  incoming: Float64Array,
): Float64Array {
  return Float64Array.from(plan.order, (row) =>
    row >= 0 ? (stored[row] as number) : (incoming[-1 - row] as number),
  );
}

// Both sides are sorted by t. Without ids t is the key. With them several rows
// can share a t, and the ones that are new go after the stored ones.
function planMerge(
  symbol: string,
  mine: Float64Array,
  theirs: Float64Array,
  columns: readonly Column[],
  ids?: {
    readonly stored: readonly string[];
    readonly incoming: readonly string[];
  },
): Plan {
  checkSorted(symbol, mine, ids === undefined);
  checkSorted(symbol, theirs, ids === undefined);
  const order: number[] = [];
  const conflicts: Conflict[] = [];
  let added = 0;
  let identical = 0;
  let left = 0;
  let right = 0;
  while (left < mine.length || right < theirs.length) {
    const t = Math.min(
      mine[left] ?? Number.POSITIVE_INFINITY,
      theirs[right] ?? Number.POSITIVE_INFINITY,
    );
    const rows = new Map<string, number>();
    for (; mine[left] === t; left += 1) {
      rows.set(ids?.stored[left] ?? "", left);
      order.push(left);
    }
    for (; theirs[right] === t; right += 1) {
      const id = ids?.incoming[right] ?? "";
      const row = rows.get(id);
      if (row === undefined) {
        rows.set(id, -1 - right);
        order.push(-1 - right);
        added += 1;
        continue;
      }
      const value = (column: Column): Cell | undefined =>
        row >= 0 ? column.stored[row] : column.incoming[-1 - row];
      const other = columns.find(
        (column) => !Object.is(value(column), column.incoming[right]),
      );
      if (other === undefined) {
        identical += 1;
      } else {
        conflicts.push({
          symbol,
          t,
          field: other.name,
          stored: String(value(other)),
          incoming: String(other.incoming[right]),
        });
      }
    }
  }
  return { order, added, identical, conflicts };
}

export function checkSorted(
  symbol: string,
  times: Float64Array,
  strictly: boolean,
): void {
  for (let index = 0; index < times.length; index += 1) {
    const t = times[index] as number;
    const before = times[index - 1] ?? Number.NEGATIVE_INFINITY;
    if (!Number.isSafeInteger(t) || t < before || (strictly && t === before)) {
      throw new GauntletError(
        "invalid-argument",
        `${symbol}: row ${index} is not in order of time`,
      );
    }
  }
}
