import { type Deferred, deferred } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { messageOf } from "../base/errors.ts";
import {
  abs,
  div,
  type Fixed,
  max,
  min,
  mul,
  ONE,
  sub,
  ZERO,
} from "../base/fixed.ts";
import { roundPrice, roundSize } from "../market/price.ts";
import type { OrderRequest } from "../venue/types.ts";
import { cutText } from "./accounts.ts";
import { floorOf, type RiskConfig } from "./config.ts";
import type { RiskEvent } from "./events.ts";
import type { SymbolInputs } from "./inputs.ts";
import { openOrders, type Sight } from "./sources.ts";
import type { RiskState } from "./state.ts";

// The next order that takes a position towards zero: against the position,
// reduce-only, gone at once if it does not fill, no further from the mark
// than the policy says, and small enough for the limits on one order. A large
// position therefore takes several. When nothing can be sent now, the text
// says why.
export function flattenOrder(
  row: SymbolInputs,
  config: RiskConfig,
  clientId: string,
): OrderRequest | string {
  const { symbol, position, mark, book, instrument } = row;
  if (
    position === undefined ||
    mark === undefined ||
    book === undefined ||
    instrument === undefined ||
    mark <= 0n
  ) {
    return `${symbol}: no position, price, or book to go by`;
  }
  const { limits, settings } = config;
  const side = position > 0n ? "sell" : "buy";
  const slip = floorOf(settings.flattenSlippage);
  const edge = mul(
    mark,
    side === "sell" ? sub(ONE, slip) : ((ONE + slip) as Fixed),
    side === "sell" ? "ceil" : "floor",
  );
  const price = roundPrice(instrument, edge, side, "passive");
  const depth = side === "sell" ? book.bidDepth : book.askDepth;
  const inFlight = side === "sell" ? row.sellInFlight : row.buyInFlight;
  const pending = side === "sell" ? row.sellSize : row.buySize;
  const dearer = max(price, mark);
  const most = [
    sub(abs(position), pending),
    div(limits.maxOrderNotional, dearer, "floor"),
    sub(mul(depth, floorOf(limits.maxParticipation), "floor"), inFlight),
  ].reduce(min);
  const size = roundSize(instrument, most > 0n ? most : ZERO);
  if (size === 0n) {
    return depth === 0n
      ? `${symbol}: nobody to trade with inside the collar`
      : `${symbol}: nothing left that the limits on one order allow`;
  }
  return {
    clientId,
    symbol,
    side,
    size,
    price,
    tif: "ioc",
    reduceOnly: true,
  };
}

const FIRST_RETRY_MS = 1000;
const LAST_RETRY_MS = 30_000;

export type WindDownPort = {
  readonly clock: Clock;
  readonly state: RiskState;
  // Undefined when the account cannot be read.
  look(): Sight | undefined;
  cancelAll(): Promise<void>;
  // Sends one order towards zero and says what went wrong.
  flatten(symbol: string): Promise<string | undefined>;
  record(event: Extract<RiskEvent, { type: "wind-down" }>): void;
};

// Nothing can fill any more, and nothing is held that was to be closed.
export function isWoundDown(
  state: RiskState,
  sight: Sight | undefined,
): boolean {
  return (
    sight !== undefined &&
    openOrders(state.orders, sight).length === 0 &&
    (!state.kill?.flatten || sight.account.positions.length === 0)
  );
}

// What an engaged switch does: cancel, look, close if it is to close, look
// again, and go around until the venue shows that it is done. It runs by
// itself, with or without a monitor.
export class WindDown {
  readonly #port: WindDownPort;
  #running = false;
  #closed = false;
  // Asked for another round.
  #again = false;
  // Ends the pause between two rounds.
  #pause = new AbortController();
  #waiting: Deferred<void>[] = [];
  #reported = "";

  constructor(port: WindDownPort) {
    this.#port = port;
  }

  // One loop at a time, however often the switch is hit.
  start(): void {
    if (this.#closed) return;
    this.#again = true;
    if (this.#running) return;
    this.#running = true;
    // In a turn of its own, because the switch can be hit in the middle of a
    // look at the venue.
    void Promise.resolve()
      .then(() => this.#run())
      .finally(() => {
        this.#running = false;
        // Hit again after the last round had begun.
        if (this.#again) this.start();
      });
  }

  // Resolves when a round that began after this call has ended.
  async round(): Promise<void> {
    if (this.#closed) return;
    const done = deferred<void>();
    this.#waiting.push(done);
    this.start();
    // Somebody waits, so not after the pause but now.
    this.#pause.abort();
    await done.promise;
  }

  // The switch was released.
  stop(): void {
    this.#reported = "";
    this.#pause.abort();
  }

  close(): void {
    this.#closed = true;
    this.#pause.abort();
  }

  async #run(): Promise<void> {
    let wait = FIRST_RETRY_MS;
    for (;;) {
      this.#again = false;
      const waiting = this.#waiting.splice(0);
      if (this.#port.state.kill === undefined || this.#closed) {
        for (const waiter of waiting) waiter.resolve();
        return;
      }
      this.#pause = new AbortController();
      const before = this.#reported;
      let done = false;
      try {
        done = await this.#round();
      } catch (error) {
        this.#report(false, [messageOf(error)], undefined);
      }
      for (const waiter of waiting) waiter.resolve();
      if (done && !this.#again) return;
      // Slower as long as nothing changes.
      wait =
        this.#reported === before
          ? Math.min(wait * 2, LAST_RETRY_MS)
          : FIRST_RETRY_MS;
      await this.#port.clock.sleep(wait, this.#pause.signal).catch(() => {});
    }
  }

  async #round(): Promise<boolean> {
    const { state } = this.#port;
    const problems: string[] = [];
    const first = this.#port.look();
    // Also when the account cannot be read. The cancel may still get through.
    if (first === undefined || first.venueOpen.length > 0) {
      try {
        await this.#port.cancelAll();
      } catch (error) {
        problems.push(`cancel: ${messageOf(error)}`);
      }
    }
    const second = this.#port.look();
    if (second !== undefined && state.kill?.flatten) {
      for (const { symbol } of second.account.positions) {
        const problem = await this.#port.flatten(symbol);
        if (problem !== undefined) problems.push(problem);
      }
    }
    const last = this.#port.look();
    if (last === undefined) problems.push("the account cannot be read");
    const done = isWoundDown(state, last);
    this.#report(done, problems, last);
    return done;
  }

  // Written when it says something new.
  #report(
    done: boolean,
    problems: readonly string[],
    sight: Sight | undefined,
  ): void {
    const { state } = this.#port;
    if (state.kill === undefined) return;
    const ids = openOrders(state.orders, sight).map(
      (item) => item.order.clientId,
    );
    const positions = sight?.account.positions ?? [];
    const problem = cutText(problems.join("; "));
    const key = [
      done,
      ...ids,
      ...positions.map(({ symbol, size }) => `${symbol} ${size}`),
      problem,
    ].join("\n");
    if (key === this.#reported) return;
    this.#reported = key;
    this.#port.record({
      type: "wind-down",
      done,
      openOrders: ids,
      holdings: Object.fromEntries(
        positions.map(({ symbol, size }) => [symbol, size]),
      ),
      ...(problem === "" ? {} : { problem }),
    });
  }
}
