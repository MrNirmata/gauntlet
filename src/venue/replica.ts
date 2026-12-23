import { GauntletError, messageOf } from "../base/errors.ts";
import type { Fixed } from "../base/fixed.ts";
import { neg } from "../base/fixed.ts";
import { decodeEvent, type ExchangeEvent, type TradeSide } from "./events.ts";
import { type Audit, Ledger, slotOf } from "./ledger.ts";
import type { MarketSpec } from "./rules.ts";
import { type ExchangeState, stateOf } from "./state.ts";
import type { OrderState } from "./types.ts";

type OpenOrder = {
  readonly account: string;
  readonly queue: number;
  readonly remaining: Fixed;
  readonly order: OrderState;
};

type ReplicaMarket = {
  readonly symbol: string;
  mark: Fixed | undefined;
  oracle: Fixed | undefined;
  halted: string | undefined;
};

// The state of an exchange built from its events alone. It has no matching
// and no rules. What it holds that the live one does not is a mistake in one
// of them.
export class Replica {
  readonly #ledger: Ledger;
  readonly #markets: readonly ReplicaMarket[];
  readonly #open = new Map<string, OpenOrder>();
  readonly #scheduled = new Map<string, number>();
  #vault: string | undefined;
  #seq = 0;

  constructor(markets: readonly MarketSpec[]) {
    this.#ledger = new Ledger(
      markets.map((market) => market.instrument.maxLeverage),
    );
    this.#markets = markets.map((market) => ({
      symbol: market.instrument.symbol,
      mark: undefined,
      oracle: undefined,
      halted: undefined,
    }));
  }

  apply(event: ExchangeEvent): void {
    if (event.seq !== this.#seq + 1) {
      throw new GauntletError(
        "corrupt",
        `event ${this.#seq + 1} is missing, the next one is ${event.seq}`,
      );
    }
    try {
      this.#apply(event);
    } catch (error) {
      if (error instanceof GauntletError && error.code === "corrupt") {
        throw error;
      }
      throw new GauntletError(
        "corrupt",
        `event ${event.seq} does not apply: ${messageOf(error)}`,
        { cause: error },
      );
    }
    this.#seq = event.seq;
  }

  audit(): Audit {
    return this.#ledger.audit(this.#markets.map((market) => market.mark));
  }

  snapshot(): ExchangeState {
    return stateOf(
      this.#ledger,
      this.#markets,
      [...this.#open.values()],
      [...this.#scheduled].map(([account, at]) => ({ account, at })),
    );
  }

  #apply(event: ExchangeEvent): void {
    const ledger = this.#ledger;
    switch (event.type) {
      case "open-account":
        ledger.open(event.account, event.kind);
        if (event.kind === "vault") this.#vault = event.account;
        return;
      case "deposit":
        ledger.deposit(ledger.account(event.account), event.amount);
        return;
      case "leverage": {
        const slot = slotOf(
          ledger.account(event.account),
          this.#index(event.symbol),
        );
        slot.leverage = event.leverage;
        slot.isolated = event.isolated;
        return;
      }
      case "margin":
        ledger.moveMargin(
          ledger.account(event.account),
          this.#index(event.symbol),
          event.amount,
        );
        return;
      case "order": {
        const { status, orderId } = event.order;
        if (status === "open" || status === "pending-trigger") {
          this.#open.set(orderId, {
            account: event.account,
            queue: event.queue,
            remaining: event.remaining,
            order: event.order,
          });
        } else {
          this.#open.delete(orderId);
        }
        return;
      }
      case "trade": {
        const market = this.#index(event.symbol);
        this.#fill(event.seq, market, event.buyer, event.size, event.price);
        this.#fill(
          event.seq,
          market,
          event.seller,
          neg(event.size),
          event.price,
        );
        return;
      }
      case "mark": {
        const market = this.#markets[this.#index(event.symbol)];
        if (!market) return;
        market.mark = event.mark;
        market.oracle = event.oracle;
        return;
      }
      case "funding":
        ledger.fund(
          this.#index(event.symbol),
          event.payments,
          ledger.account(this.#vault ?? ""),
        );
        return;
      case "sweep":
        ledger.move(
          ledger.account(event.from),
          ledger.account(event.to),
          event.amount,
        );
        return;
      case "schedule-cancel":
        if (event.at === undefined) this.#scheduled.delete(event.account);
        else this.#scheduled.set(event.account, event.at);
        return;
      case "halt":
      case "resume": {
        const market = this.#markets[this.#index(event.symbol)];
        if (!market) return;
        market.halted = event.type === "halt" ? event.reason : undefined;
        return;
      }
      case "liquidation":
        // The trades around it say what happened. This one says why.
        return;
      default:
        throw new GauntletError("corrupt", "an event of an unknown type");
    }
  }

  #fill(
    seq: number,
    market: number,
    side: TradeSide,
    delta: Fixed,
    price: Fixed,
  ): void {
    const realized = this.#ledger.fill(
      this.#ledger.account(side.account),
      market,
      delta,
      price,
      side.fee,
    );
    if (realized !== side.realized) {
      throw new GauntletError(
        "corrupt",
        `event ${seq} says ${side.account} realized another result`,
      );
    }
  }

  #index(symbol: string): number {
    const index = this.#markets.findIndex((item) => item.symbol === symbol);
    if (index === -1) {
      throw new GauntletError("corrupt", `no market ${symbol}`);
    }
    return index;
  }
}

export function replay(
  markets: readonly MarketSpec[],
  lines: Iterable<string>,
): Replica {
  const replica = new Replica(markets);
  for (const line of lines) replica.apply(decodeEvent(line));
  return replica;
}
