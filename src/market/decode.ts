import { GauntletError, messageOf } from "../base/errors.ts";
import { FIXED_DECIMALS, type Fixed, fixed } from "../base/fixed.ts";
import { isRecord } from "../base/json.ts";
import { type CandleInterval, HOUR_MS, intervalMs } from "./interval.ts";
import type {
  BookLevel,
  BookSnapshot,
  Candle,
  FundingRate,
  Instrument,
  Trade,
} from "./types.ts";

// Every response is read field by field, over HTTP and over the socket alike.
// A field that is missing or of another type is an error with its path. A
// field that is not known here is let through, because the exchange adds them
// without notice.

export type PerpListing = {
  readonly instrument: Instrument;
  readonly delisted: boolean;
  readonly onlyIsolated: boolean;
};

export type AssetContext = {
  readonly symbol: string;
  // The rate the current hour would settle at.
  readonly funding: number;
  readonly openInterest: number;
  readonly previousDayPrice: number;
  readonly dayNotionalVolume: number;
  readonly dayBaseVolume: number;
  readonly oraclePrice: Fixed;
  readonly markPrice: Fixed;
  // Absent when a side of the book is empty, as on a delisted symbol.
  readonly midPrice?: Fixed;
  readonly premium?: number;
  readonly impactPrices?: { readonly bid: Fixed; readonly ask: Fixed };
};

export type PredictedFunding = {
  readonly symbol: string;
  readonly venue: string;
  readonly rate: number;
  readonly nextFundingTime: number;
  // Absent on some rows of other venues, all of them with a rate of 0.
  readonly intervalMs?: number;
};

const DECIMAL = /^-?\d{1,30}(?:\.\d{1,30})?$/;
const LAST_DECIMAL = new RegExp(`(\\.\\d{${FIXED_DECIMALS}})\\d+$`);
const MAX_NAME = 64;
// "Order must have minimum value of $10", from the exchange's error list. The
// meta response does not carry it.
const MIN_NOTIONAL = fixed(10);

function wrong(where: string, wanted: string): never {
  throw new GauntletError("corrupt", `${where} is not ${wanted}`);
}

export function readObject(
  value: unknown,
  where: string,
): Record<string, unknown> {
  return isRecord(value) ? value : wrong(where, "an object");
}

export function readArray(value: unknown, where: string): readonly unknown[] {
  return Array.isArray(value) ? value : wrong(where, "a list");
}

export function readName(value: unknown, where: string): string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_NAME
    ? value
    : wrong(where, `a name of 1 to ${MAX_NAME} characters`);
}

export function readCount(value: unknown, where: string): number {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : wrong(where, "a non-negative integer");
}

function readFlag(value: unknown, where: string): boolean {
  if (value === undefined) return false;
  return typeof value === "boolean" ? value : wrong(where, "true or false");
}

function readDecimal(value: unknown, where: string): number {
  return typeof value === "string" && DECIMAL.test(value)
    ? Number(value)
    : wrong(where, "a decimal string");
}

function readNonNegative(value: unknown, where: string): number {
  const number = readDecimal(value, where);
  return number >= 0 ? number : wrong(where, "zero or more");
}

function readFixed(value: unknown, where: string): Fixed {
  if (typeof value !== "string" || !DECIMAL.test(value)) {
    return wrong(where, "a decimal string");
  }
  let units: Fixed;
  try {
    units = fixed(value);
  } catch (error) {
    throw new GauntletError("corrupt", `${where}: ${messageOf(error)}`);
  }
  return units > 0n ? units : wrong(where, "above zero");
}

// The size of a level is a sum the exchange makes with floats, and now and then
// it shows: 1648516.1000000001. What is past the last decimal is cut off, so
// the book is never deeper here than there. A price has no such excuse.
function readLevelSize(value: unknown, where: string): Fixed {
  const cut =
    typeof value === "string" && DECIMAL.test(value)
      ? value.replace(LAST_DECIMAL, "$1")
      : value;
  return readFixed(cut, where);
}

export function decodeMeta(value: unknown): PerpListing[] {
  const universe = readArray(readObject(value, "meta").universe, "universe");
  const seen = new Set<string>();
  return universe.map((item, index) => {
    const where = `universe[${index}]`;
    const row = readObject(item, where);
    const symbol = readName(row.name, `${where}.name`);
    if (seen.has(symbol)) wrong(`${where}.name`, "unique");
    seen.add(symbol);
    const sizeDecimals = readCount(row.szDecimals, `${where}.szDecimals`);
    if (sizeDecimals > 6) wrong(`${where}.szDecimals`, "0 to 6");
    const maxLeverage = readCount(row.maxLeverage, `${where}.maxLeverage`);
    if (maxLeverage < 1) wrong(`${where}.maxLeverage`, "1 or more");
    return {
      instrument: {
        symbol,
        kind: "perp",
        sizeDecimals,
        maxLeverage,
        fundingIntervalMs: HOUR_MS,
        minNotional: MIN_NOTIONAL,
      },
      delisted: readFlag(row.isDelisted, `${where}.isDelisted`),
      onlyIsolated: readFlag(row.onlyIsolated, `${where}.onlyIsolated`),
    };
  });
}

export function decodeAssetContext(
  symbol: string,
  value: unknown,
  where = "ctx",
): AssetContext {
  const row = readObject(value, where);
  const absent = (field: unknown): boolean =>
    field === null || field === undefined;
  let impactPrices: AssetContext["impactPrices"];
  if (!absent(row.impactPxs)) {
    const pair = readArray(row.impactPxs, `${where}.impactPxs`);
    if (pair.length !== 2) wrong(`${where}.impactPxs`, "a pair");
    impactPrices = {
      bid: readFixed(pair[0], `${where}.impactPxs[0]`),
      ask: readFixed(pair[1], `${where}.impactPxs[1]`),
    };
  }
  return {
    symbol,
    funding: readDecimal(row.funding, `${where}.funding`),
    openInterest: readNonNegative(row.openInterest, `${where}.openInterest`),
    previousDayPrice: readNonNegative(row.prevDayPx, `${where}.prevDayPx`),
    dayNotionalVolume: readNonNegative(row.dayNtlVlm, `${where}.dayNtlVlm`),
    dayBaseVolume: readNonNegative(row.dayBaseVlm, `${where}.dayBaseVlm`),
    oraclePrice: readFixed(row.oraclePx, `${where}.oraclePx`),
    markPrice: readFixed(row.markPx, `${where}.markPx`),
    ...(absent(row.midPx)
      ? {}
      : { midPrice: readFixed(row.midPx, `${where}.midPx`) }),
    ...(absent(row.premium)
      ? {}
      : { premium: readDecimal(row.premium, `${where}.premium`) }),
    ...(impactPrices ? { impactPrices } : {}),
  };
}

export function decodeMetaAndContexts(value: unknown): {
  listings: PerpListing[];
  contexts: Map<string, AssetContext>;
} {
  const pair = readArray(value, "metaAndAssetCtxs");
  if (pair.length !== 2) wrong("metaAndAssetCtxs", "a pair");
  const listings = decodeMeta(pair[0]);
  const rows = readArray(pair[1], "assetCtxs");
  // The two lists are joined by position, so a length that differs means that
  // no context can be trusted to belong to its symbol.
  if (rows.length !== listings.length) {
    wrong("assetCtxs", `as long as the universe (${listings.length})`);
  }
  const contexts = new Map<string, AssetContext>();
  listings.forEach(({ instrument: { symbol } }, index) => {
    const context = decodeAssetContext(
      symbol,
      rows[index],
      `assetCtxs[${index}]`,
    );
    contexts.set(symbol, context);
  });
  return { listings, contexts };
}

export function decodeMids(value: unknown): Map<string, Fixed> {
  const mids = new Map<string, Fixed>();
  for (const [name, price] of Object.entries(readObject(value, "allMids"))) {
    mids.set(readName(name, "allMids key"), readFixed(price, `mid ${name}`));
  }
  return mids;
}

export function decodeCandle(
  value: unknown,
  symbol: string,
  interval: CandleInterval,
  where = "candle",
): Candle {
  const row = readObject(value, where);
  if (row.s !== symbol) wrong(`${where}.s`, symbol);
  if (row.i !== interval) wrong(`${where}.i`, interval);
  const t = readCount(row.t, `${where}.t`);
  const step = intervalMs(interval);
  if (t % step !== 0) wrong(`${where}.t`, `on the ${interval} grid`);
  if (row.T !== t + step - 1) wrong(`${where}.T`, `the end of ${interval}`);
  const price = (key: string): number => {
    const number = readDecimal(row[key], `${where}.${key}`);
    return number > 0 ? number : wrong(`${where}.${key}`, "above zero");
  };
  const candle: Candle = {
    t,
    open: price("o"),
    high: price("h"),
    low: price("l"),
    close: price("c"),
    volume: readNonNegative(row.v, `${where}.v`),
    trades: readCount(row.n, `${where}.n`),
  };
  // high < low and the like are left to the quality report. The exchange said
  // it, and a client that refuses to pass it on hides it.
  return candle;
}

export function decodeCandles(
  value: unknown,
  symbol: string,
  interval: CandleInterval,
): Candle[] {
  return readArray(value, "candles").map((item, index) =>
    decodeCandle(item, symbol, interval, `candles[${index}]`),
  );
}

export function decodeFunding(value: unknown, symbol: string): FundingRate[] {
  return readArray(value, "funding").map((item, index) => {
    const where = `funding[${index}]`;
    const row = readObject(item, where);
    if (row.coin !== symbol) wrong(`${where}.coin`, symbol);
    return {
      t: readCount(row.time, `${where}.time`),
      symbol,
      rate: readDecimal(row.fundingRate, `${where}.fundingRate`),
      premium: readDecimal(row.premium, `${where}.premium`),
    };
  });
}

function decodeLevels(value: unknown, where: string): BookLevel[] {
  return readArray(value, where).map((item, index) => {
    const row = readObject(item, `${where}[${index}]`);
    return {
      price: readFixed(row.px, `${where}[${index}].px`),
      size: readLevelSize(row.sz, `${where}[${index}].sz`),
    };
  });
}

export function decodeBook(value: unknown, symbol: string): BookSnapshot {
  const row = readObject(value, "book");
  if (row.coin !== symbol) wrong("book.coin", symbol);
  const sides = readArray(row.levels, "book.levels");
  if (sides.length !== 2) wrong("book.levels", "a pair");
  const bids = decodeLevels(sides[0], "bids");
  const asks = decodeLevels(sides[1], "asks");
  for (let index = 1; index < bids.length; index += 1) {
    if ((bids[index]?.price ?? 0n) >= (bids[index - 1]?.price ?? 0n)) {
      wrong("bids", "sorted from the best down");
    }
  }
  for (let index = 1; index < asks.length; index += 1) {
    if ((asks[index]?.price ?? 0n) <= (asks[index - 1]?.price ?? 0n)) {
      wrong("asks", "sorted from the best up");
    }
  }
  return { t: readCount(row.time, "book.time"), symbol, bids, asks };
}

// The addresses of the two traders are in the message and are not kept.
export function decodeTrades(value: unknown, symbol: string): Trade[] {
  return readArray(value, "trades").map((item, index) => {
    const where = `trades[${index}]`;
    const row = readObject(item, where);
    if (row.coin !== symbol) wrong(`${where}.coin`, symbol);
    if (row.side !== "A" && row.side !== "B") wrong(`${where}.side`, "A or B");
    return {
      t: readCount(row.time, `${where}.time`),
      symbol,
      price: readFixed(row.px, `${where}.px`),
      size: readFixed(row.sz, `${where}.sz`),
      side: row.side === "B" ? "buy" : "sell",
      id: String(readCount(row.tid, `${where}.tid`)),
    };
  });
}

export function decodePredictedFundings(value: unknown): PredictedFunding[] {
  const rows: PredictedFunding[] = [];
  readArray(value, "predictedFundings").forEach((item, index) => {
    const where = `predictedFundings[${index}]`;
    const pair = readArray(item, where);
    const symbol = readName(pair[0], `${where}[0]`);
    readArray(pair[1], `${where}[1]`).forEach((entry, position) => {
      const at = `${where}[1][${position}]`;
      const [venue, detail] = readArray(entry, at);
      // A venue that does not list the symbol comes with null.
      if (detail === null) return;
      const row = readObject(detail, `${at}[1]`);
      const hours = row.fundingIntervalHours;
      const interval = `${at}.fundingIntervalHours`;
      if (hours === 0) wrong(interval, "1 or more");
      rows.push({
        symbol,
        venue: readName(venue, `${at}[0]`),
        rate: readDecimal(row.fundingRate, `${at}.fundingRate`),
        nextFundingTime: readCount(
          row.nextFundingTime,
          `${at}.nextFundingTime`,
        ),
        ...(hours === undefined
          ? {}
          : { intervalMs: readCount(hours, interval) * HOUR_MS }),
      });
    });
  });
  return rows;
}
