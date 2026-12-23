import type { Clock, VirtualClock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import { type Fixed, fixed, fromFloat, toNumber } from "../base/fixed.ts";
import type { Prng } from "../base/prng.ts";
import type { Instrument, Side } from "../market/types.ts";
import type { Exchange } from "./exchange.ts";
import { roundPrice, roundSize } from "./rules.ts";
import type { OrderRequest, TimeInForce } from "./types.ts";

export type AgentMarketOptions = {
  // With internal pricing.
  readonly exchange: Exchange;
  readonly clock: Clock;
  readonly prng: Prng;
  readonly symbol: string;
  readonly startPrice: number;
  // Standard deviation of the value over one day, as a fraction.
  readonly dailyVolatility?: number;
  // Jumps of the value per day, each several times as large as an hour's
  // usual move.
  readonly jumpsPerDay?: number;
  readonly noiseTraders?: number;
  readonly makers?: number;
};

const DAY_MS = 86_400_000;
const ORACLE_MS = 3000;
const DEFAULT_VOLATILITY = 0.03;
const DEFAULT_JUMPS = 6;
const DEFAULT_NOISE = 12;
const DEFAULT_MAKERS = 2;
const MAX_AGENTS = 200;

type Agent = {
  readonly id: string;
  // Milliseconds between two turns, on average.
  readonly every: number;
  at: number;
  orders: number;
  act(agent: Agent): void;
};

// A market with nobody from outside in it. A value nobody sees moves at
// random, and the oracle price follows it. Informed traders see the value
// itself and trade when the book is wrong. Makers quote around the oracle and
// lean against what they hold. Momentum traders follow the last minutes.
// Noise traders buy and sell for reasons of their own.
export class AgentMarket {
  readonly #exchange: Exchange;
  readonly #clock: Clock;
  readonly #prng: Prng;
  readonly #symbol: string;
  readonly #instrument: Instrument;
  readonly #volatility: number;
  readonly #jumps: number;
  readonly #agents: Agent[] = [];
  readonly #trend = new Map<string, number>();
  #value: number;
  // The value as the oracle last published it.
  #oracle: number;
  #valueAt: number;
  #oracleAt: number;

  constructor(options: AgentMarketOptions) {
    const { exchange, clock, prng, symbol, startPrice } = options;
    const instrument = exchange.instruments.find(
      (item) => item.symbol === symbol,
    );
    if (!instrument)
      throw new GauntletError("not-found", `no market ${symbol}`);
    if (!(startPrice > 0)) {
      throw new GauntletError(
        "invalid-argument",
        "the price starts above zero",
      );
    }
    const noise = options.noiseTraders ?? DEFAULT_NOISE;
    const makers = options.makers ?? DEFAULT_MAKERS;
    if (noise + makers > MAX_AGENTS) {
      throw new GauntletError("limit-exceeded", `at most ${MAX_AGENTS} agents`);
    }
    this.#exchange = exchange;
    this.#clock = clock;
    this.#prng = prng;
    this.#symbol = symbol;
    this.#instrument = instrument;
    this.#volatility = options.dailyVolatility ?? DEFAULT_VOLATILITY;
    this.#jumps = options.jumpsPerDay ?? DEFAULT_JUMPS;
    this.#value = startPrice;
    this.#oracle = startPrice;
    this.#valueAt = clock.now();
    this.#oracleAt = clock.now();
    for (let index = 0; index < makers; index += 1) {
      this.#join(`maker-${index}`, 5_000_000, 10, 1000, (agent) =>
        this.#quote(agent, 0.00015 * (index + 1)),
      );
    }
    for (let index = 0; index < noise; index += 1) {
      this.#join(`noise-${index}`, 20_000 * (index + 1), 20, 8000, (agent) =>
        this.#wander(agent),
      );
    }
    for (let index = 0; index < 2; index += 1) {
      this.#join(`momentum-${index}`, 200_000, 20, 10_000, (agent) =>
        this.#follow(agent, 0.0008 * (index + 1)),
      );
      this.#join(`informed-${index}`, 1_000_000, 10, 6000, (agent) =>
        this.#correct(agent),
      );
    }
    this.#publish();
  }

  get accounts(): readonly string[] {
    return this.#agents.map((agent) => agent.id);
  }

  // When the next thing happens.
  get nextAt(): number {
    let at = this.#oracleAt;
    for (const agent of this.#agents) at = Math.min(at, agent.at);
    return at;
  }

  // Does what is due by now. The oracle speaks before anyone trades on it.
  act(): void {
    const now = this.#clock.now();
    while (this.nextAt <= now) {
      const at = this.nextAt;
      if (this.#oracleAt === at) {
        this.#publish();
        continue;
      }
      const agent = this.#agents.find((item) => item.at === at) as Agent;
      agent.act(agent);
      agent.at = now + 1 + this.#prng.exponential(1 / agent.every);
    }
  }

  // For a loop that owns the clock.
  runUntil(clock: VirtualClock, end: number): void {
    while (this.nextAt <= end) {
      clock.set(Math.max(clock.now(), this.nextAt));
      this.act();
    }
    clock.set(end);
    this.#exchange.advance();
  }

  // For a clock that somebody else moves, or the real one. Ends when the
  // signal aborts.
  async live(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const wait = this.nextAt - this.#clock.now();
      if (wait > 0) {
        try {
          await this.#clock.sleep(wait, signal);
        } catch {
          return;
        }
      }
      this.act();
    }
  }

  #join(
    id: string,
    deposit: number,
    leverage: number,
    every: number,
    act: (agent: Agent) => void,
  ): void {
    this.#exchange.openAccount(id);
    this.#exchange.deposit(id, fixed(deposit));
    this.#exchange.setLeverage(
      id,
      this.#symbol,
      Math.min(leverage, this.#instrument.maxLeverage),
    );
    this.#agents.push({
      id,
      every,
      at: this.#clock.now() + this.#prng.next() * Math.min(every, 1000),
      orders: 0,
      act,
    });
  }

  #publish(): void {
    const now = this.#clock.now();
    const days = (now - this.#valueAt) / DAY_MS;
    this.#valueAt = now;
    this.#oracleAt = now + ORACLE_MS;
    const prng = this.#prng;
    let move = prng.normal(0, this.#volatility * Math.sqrt(days));
    if (prng.chance(this.#jumps * days)) {
      move += prng.normal(0, this.#volatility * Math.sqrt(4 / 24));
    }
    // What is published is the value of three seconds ago. The informed trade
    // on the difference.
    this.#oracle = this.#value;
    this.#value *= Math.exp(move);
    this.#exchange.pushOracle(this.#symbol, fromFloat(this.#oracle));
  }

  #quote(agent: Agent, half: number): void {
    this.#exchange.cancelAll(agent.id, this.#symbol);
    const { oracle, equity, position } = this.#look(agent);
    const middle = this.#middle() ?? oracle;
    const lean = (position / Math.max(equity, 1)) * 0.0005;
    const fair = (0.6 * oracle + 0.4 * middle) * (1 - lean);
    for (let level = 0; level < 5; level += 1) {
      const away = half * (1 + level * 1.5);
      const notional = equity * 0.01 * (level + 1);
      this.#send(agent, "buy", fair * (1 - away), notional, "post-only");
      this.#send(agent, "sell", fair * (1 + away), notional, "post-only");
    }
  }

  #wander(agent: Agent): void {
    const prng = this.#prng;
    const { equity, position, mark } = this.#look(agent);
    if (equity < 100) return;
    // Someone who holds a lot is more likely to get out than to add.
    const held = position / equity;
    const side: Side = prng.chance(0.5 - 0.06 * held) ? "buy" : "sell";
    const notional = Math.min(equity * 2, 1500 * Math.exp(prng.normal(0, 1)));
    if (prng.chance(0.6)) {
      const slip = side === "buy" ? 1.005 : 0.995;
      this.#send(agent, side, mark * slip, notional, "ioc");
      return;
    }
    const open = this.#exchange.openOrders(agent.id, this.#symbol);
    if (open.length >= 4) {
      this.#exchange.cancel(agent.id, open[0]?.request.clientId as string);
    }
    const away = Math.abs(prng.normal(0, 0.001));
    const price = mark * (side === "buy" ? 1 - away : 1 + away);
    this.#send(agent, side, price, notional, "gtc");
  }

  #follow(agent: Agent, threshold: number): void {
    const { mark, equity, position } = this.#look(agent);
    const average = this.#trend.get(agent.id) ?? mark;
    this.#trend.set(agent.id, average + (mark - average) * 0.08);
    if (equity < 100) return;
    const trend = mark / average - 1;
    if (position !== 0 && trend > 0 !== position > 0) {
      const side = position > 0 ? "sell" : "buy";
      this.#exchange.cancelAll(agent.id, this.#symbol);
      // A little more than it holds. Reduce-only cuts it to the position.
      const all = Math.abs(position) * 1.01;
      this.#send(agent, side, slipped(mark, side), all, "ioc", {
        reduceOnly: true,
      });
      return;
    }
    if (Math.abs(trend) < threshold || Math.abs(position) > equity * 4) return;
    const side = trend > 0 ? "buy" : "sell";
    this.#send(agent, side, slipped(mark, side), equity * 0.5, "ioc");
    if (this.#exchange.openOrders(agent.id).length > 0) return;
    const out = side === "buy" ? "sell" : "buy";
    const stop = mark * (side === "buy" ? 0.99 : 1.01);
    this.#send(agent, out, slipped(stop, out), equity * 4, "ioc", {
      reduceOnly: true,
      stop,
    });
  }

  #correct(agent: Agent): void {
    const { equity, position } = this.#look(agent);
    const middle = this.#middle();
    if (middle === undefined || equity < 100) return;
    const edge = this.#value / middle - 1;
    if (Math.abs(edge) < 0.0006) return;
    const side = edge > 0 ? "buy" : "sell";
    const holds = side === "buy" ? position : -position;
    if (holds > equity * 3) return;
    // Up to the value and no further.
    this.#send(agent, side, this.#value, equity * 0.1, "ioc");
  }

  #look(agent: Agent): {
    mark: number;
    oracle: number;
    equity: number;
    position: number;
  } {
    const account = this.#exchange.account(agent.id);
    const mark = toNumber(this.#exchange.markPrice(this.#symbol) as Fixed);
    const held = account.positions.find((item) => item.symbol === this.#symbol);
    return {
      mark,
      oracle: this.#oracle,
      equity: toNumber(account.equity),
      // In quote currency, signed.
      position: held ? toNumber(held.size) * mark : 0,
    };
  }

  #middle(): number | undefined {
    const { bids, asks } = this.#exchange.book(this.#symbol, 1);
    const [bid, ask] = [bids[0], asks[0]];
    if (!bid || !ask) return undefined;
    return (toNumber(bid.price) + toNumber(ask.price)) / 2;
  }

  #send(
    agent: Agent,
    side: Side,
    price: number,
    notional: number,
    tif: TimeInForce,
    extra: { readonly reduceOnly?: boolean; readonly stop?: number } = {},
  ): void {
    const instrument = this.#instrument;
    const rounding = side === "buy" ? "floor" : "ceil";
    const size = roundSize(instrument, fromFloat(notional / price));
    if (size === 0n) return;
    agent.orders += 1;
    const request: OrderRequest = {
      clientId: `${agent.id}/${agent.orders}`,
      symbol: this.#symbol,
      side,
      size,
      price: roundPrice(instrument, fromFloat(price), rounding),
      tif,
      reduceOnly: extra.reduceOnly ?? false,
      ...(extra.stop === undefined
        ? {}
        : {
            trigger: {
              price: roundPrice(instrument, fromFloat(extra.stop), rounding),
              kind: "stop",
            },
          }),
    };
    this.#exchange.place(agent.id, request);
  }
}

function slipped(price: number, side: Side): number {
  return price * (side === "buy" ? 1.01 : 0.99);
}
