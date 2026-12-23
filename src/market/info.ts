import {
  type RetryPolicy,
  retry,
  throwIfAborted,
  withDeadline,
} from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import type { Fixed } from "../base/fixed.ts";
import { type Json, parseJson } from "../base/json.ts";
import type { Prng } from "../base/prng.ts";
import {
  type AssetContext,
  decodeBook,
  decodeCandles,
  decodeFunding,
  decodeMeta,
  decodeMetaAndContexts,
  decodeMids,
  decodePredictedFundings,
  type PerpListing,
  type PredictedFunding,
} from "./decode.ts";
import { type CandleInterval, intervalMs, type TimeRange } from "./interval.ts";
import { WeightLimiter } from "./limiter.ts";
import type { BookSnapshot, Candle, FundingRate } from "./types.ts";

export const INFO_URL = "https://api.hyperliquid.xyz/info";

// The documented budget is 1200 a minute for one IP address. What is left
// over is for whatever else runs behind the same address.
const WEIGHT_PER_MINUTE = 1000;
const MINUTE_MS = 60_000;

const LIGHT = 2;
const HEAVY = 20;
const CANDLES_PER_WEIGHT = 60;
const FUNDING_PER_WEIGHT = 20;

// What one response holds at most. Seen on the live API in December 2026, and
// used for the weight a request is reserved with, not to cut anything off.
export const MAX_CANDLES = 5000;
export const MAX_FUNDING = 500;

// The largest response seen is 650 KB, 5000 candles.
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_TEXT = 200;
const TIMEOUT_MS = 20_000;

// A 429 names no wait. The budget is counted over a minute, so four waits of
// this length outlast it.
const RATE_LIMITED_WAIT_MS = 16_000;

const RETRY: RetryPolicy = {
  attempts: 5,
  baseMs: 500,
  maxMs: 10_000,
  jitter: 0.5,
};

export type FetchLike = (
  url: string,
  init: {
    readonly method: "POST";
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly signal: AbortSignal;
  },
) => Promise<Response>;

export type InfoOptions = {
  readonly fetch: FetchLike;
  readonly clock: Clock;
  readonly prng: Prng;
  readonly url?: string;
  // Share one between clients that share an address.
  readonly limiter?: WeightLimiter;
  readonly onRetry?: (
    attempt: number,
    waitMs: number,
    error: GauntletError,
  ) => void;
};

export type CandlePage = {
  readonly candles: readonly Candle[];
  // The earlier of this machine's clock and the server's. A candle is closed
  // when it ended before this. On either clock alone, one that runs ahead
  // turns an open candle into a closed one.
  readonly asOf: number;
};

type Answer = { readonly value: Json; readonly asOf: number };

// Reads public market data. There is no key, no address, and no method that
// changes anything.
export class HyperliquidInfo {
  readonly #fetch: FetchLike;
  readonly #clock: Clock;
  readonly #prng: Prng;
  readonly #url: string;
  readonly #limiter: WeightLimiter;
  readonly #onRetry: InfoOptions["onRetry"];

  constructor(options: InfoOptions) {
    this.#fetch = options.fetch;
    this.#clock = options.clock;
    this.#prng = options.prng;
    this.#url = options.url ?? INFO_URL;
    this.#onRetry = options.onRetry;
    this.#limiter =
      options.limiter ??
      new WeightLimiter({
        clock: options.clock,
        budget: WEIGHT_PER_MINUTE,
        windowMs: MINUTE_MS,
      });
  }

  now(): number {
    return this.#clock.now();
  }

  async meta(signal?: AbortSignal): Promise<PerpListing[]> {
    const { value } = await this.#ask({ type: "meta" }, HEAVY, signal);
    return decodeMeta(value);
  }

  async metaAndContexts(signal?: AbortSignal): Promise<{
    listings: PerpListing[];
    contexts: Map<string, AssetContext>;
  }> {
    const { value } = await this.#ask(
      { type: "metaAndAssetCtxs" },
      HEAVY,
      signal,
    );
    return decodeMetaAndContexts(value);
  }

  // Perps by symbol, and also spot pairs and outcome markets under names such
  // as @1 and #10.
  async allMids(signal?: AbortSignal): Promise<Map<string, Fixed>> {
    const { value } = await this.#ask({ type: "allMids" }, LIGHT, signal);
    return decodeMids(value);
  }

  // At most 20 levels a side.
  async book(symbol: string, signal?: AbortSignal): Promise<BookSnapshot> {
    const { value } = await this.#ask(
      { type: "l2Book", coin: symbol },
      LIGHT,
      signal,
    );
    return decodeBook(value, symbol);
  }

  async predictedFundings(signal?: AbortSignal): Promise<PredictedFunding[]> {
    const { value } = await this.#ask(
      { type: "predictedFundings" },
      HEAVY,
      signal,
    );
    return decodePredictedFundings(value);
  }

  // One request: the candles that open in the range, the last one possibly
  // still open. Only the 5000 most recent candles of an interval are served,
  // and the answer does not say that older ones were left out. fetchCandles
  // does.
  async candlePage(
    symbol: string,
    interval: CandleInterval,
    range: TimeRange,
    signal?: AbortSignal,
  ): Promise<CandlePage> {
    checkRange(range);
    const wanted = (range.to - range.from) / intervalMs(interval);
    const rows = Math.min(MAX_CANDLES, Math.ceil(wanted) + 1);
    const { value, asOf } = await this.#ask(
      {
        type: "candleSnapshot",
        // endTime is inclusive.
        req: {
          coin: symbol,
          interval,
          startTime: range.from,
          endTime: range.to - 1,
        },
      },
      HEAVY + Math.ceil(rows / CANDLES_PER_WEIGHT),
      signal,
      (body) =>
        HEAVY + (Array.isArray(body) ? body.length / CANDLES_PER_WEIGHT : 0),
    );
    // A startTime inside a candle gets that candle too.
    const candles = decodeCandles(value, symbol, interval).filter(
      ({ t }) => t >= range.from && t < range.to,
    );
    checkOrder(candles, "candles");
    return { candles, asOf };
  }

  // One request: the oldest funding payments of the range, at most 500.
  async fundingPage(
    symbol: string,
    range: TimeRange,
    signal?: AbortSignal,
  ): Promise<readonly FundingRate[]> {
    checkRange(range);
    const { value } = await this.#ask(
      {
        type: "fundingHistory",
        coin: symbol,
        startTime: range.from,
        endTime: range.to - 1,
      },
      HEAVY + MAX_FUNDING / FUNDING_PER_WEIGHT,
      signal,
      (body) =>
        HEAVY + (Array.isArray(body) ? body.length / FUNDING_PER_WEIGHT : 0),
    );
    const rates = decodeFunding(value, symbol);
    checkOrder(rates, "funding");
    if (rates.some(({ t }) => t < range.from || t >= range.to)) {
      throw new GauntletError("corrupt", "funding outside the range asked for");
    }
    return rates;
  }

  async #ask(
    request: { readonly type: string; readonly [key: string]: Json },
    weight: number,
    signal: AbortSignal | undefined,
    actual: (body: Json) => number = () => weight,
  ): Promise<Answer> {
    return retry(
      RETRY,
      {
        clock: this.#clock,
        prng: this.#prng,
        ...(signal ? { signal } : {}),
        ...(this.#onRetry ? { onRetry: this.#onRetry } : {}),
      },
      async () => {
        const reservation = await this.#limiter.reserve(weight, signal);
        let spent = weight;
        try {
          const answer = await withDeadline(
            this.#clock,
            TIMEOUT_MS,
            signal,
            (inner) => this.#send(request, inner),
          );
          spent = actual(answer.value);
          return answer;
        } finally {
          reservation.settle(spent);
        }
      },
    );
  }

  async #send(
    request: { readonly type: string; readonly [key: string]: Json },
    signal: AbortSignal,
  ): Promise<Answer> {
    let status: number;
    let text: string;
    let date: number;
    try {
      const response = await this.#fetch(this.#url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal,
      });
      status = response.status;
      date = Date.parse(response.headers.get("date") ?? "");
      text = await readText(response);
    } catch (error) {
      throwIfAborted(signal);
      if (isGauntletError(error)) throw error;
      throw new GauntletError(
        "unavailable",
        `${request.type}: ${messageOf(error)}`,
        { cause: error },
      );
    }
    if (status !== 200) throw refusal(request, status, text);
    let value: Json;
    try {
      value = parseJson(text);
    } catch (error) {
      throw new GauntletError(
        "corrupt",
        `${request.type}: the answer is not JSON`,
        { cause: error },
      );
    }
    const now = this.#clock.now();
    return { value, asOf: Number.isFinite(date) ? Math.min(now, date) : now };
  }
}

function refusal(
  request: { readonly type: string },
  status: number,
  text: string,
): GauntletError {
  const said = text.slice(0, MAX_ERROR_TEXT).trim();
  const message = `${request.type}: HTTP ${status}${said ? ` ${said}` : ""}`;
  if (status === 429) {
    return new GauntletError("unavailable", message, {
      details: { status, retryAfterMs: RATE_LIMITED_WAIT_MS },
    });
  }
  if (status >= 500) {
    // The API gives this same answer when it is broken and when it does not
    // know the symbol, so it is tried again and the message says both.
    const hint =
      said === "null" ? ", which is also the answer to an unknown symbol" : "";
    return new GauntletError("unavailable", `${message}${hint}`, {
      details: { status },
    });
  }
  return new GauntletError("invalid-argument", message, {
    details: { status },
  });
}

async function readText(response: Response): Promise<string> {
  if (response.body === null) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      throw new GauntletError(
        "corrupt",
        `the answer is larger than ${MAX_RESPONSE_BYTES} bytes`,
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function checkRange({ from, to }: TimeRange): void {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) {
    throw new GauntletError(
      "invalid-argument",
      `the range ${from} to ${to} is empty`,
    );
  }
  if (from < 0) {
    throw new GauntletError("invalid-argument", "the range starts before 1970");
  }
}

function checkOrder(rows: readonly { readonly t: number }[], what: string) {
  for (let index = 1; index < rows.length; index += 1) {
    if ((rows[index]?.t ?? 0) <= (rows[index - 1]?.t ?? 0)) {
      throw new GauntletError("corrupt", `${what} are not in order of time`);
    }
  }
}
