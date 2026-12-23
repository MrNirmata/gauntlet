import { GauntletError } from "../base/errors.ts";
import { type Fixed, mul, ZERO } from "../base/fixed.ts";
import { RestingOrder } from "./book.ts";
import type { AccountKind, Ledger, LedgerAccount } from "./ledger.ts";
import type { Market } from "./market.ts";
import type { FeeSchedule } from "./rules.ts";
import type {
  OrderRequest,
  OrderState,
  OrderStatus,
  RejectReason,
} from "./types.ts";

export type CancelReason =
  | "user"
  // The rest of an ioc order.
  | "ioc"
  // The margin was there when the order was placed and is not there now.
  | "margin"
  | "self-trade"
  // The position it was to reduce got smaller or went away.
  | "reduce-only"
  // A post-only trigger order fired into a price where it would take.
  | "would-take"
  | "scheduled"
  | "liquidated";

export class Order extends RestingOrder {
  readonly id: number;
  readonly trader: Trader;
  readonly market: Market<Order>;
  request: OrderRequest;
  queue: number;
  status: OrderStatus = "open";
  reject: RejectReason | undefined;
  cancelReason: CancelReason | undefined;
  filled: Fixed = ZERO;
  // Quote currency of all fills, in units of 1e-16.
  quote = 0n;
  readonly liquidation: boolean;
  readonly createdAt: number;
  updatedAt: number;

  constructor(
    id: number,
    trader: Trader,
    market: Market<Order>,
    request: OrderRequest,
    now: number,
    liquidation = false,
  ) {
    super(request.side, request.price, request.size);
    this.id = id;
    this.queue = id;
    this.trader = trader;
    this.market = market;
    this.request = request;
    this.createdAt = now;
    this.updatedAt = now;
    this.liquidation = liquidation;
  }

  get live(): boolean {
    return this.status === "open" || this.status === "pending-trigger";
  }

  state(): OrderState {
    return {
      orderId: String(this.id),
      request: this.request,
      status: this.status,
      ...(this.reject === undefined ? {} : { reject: this.reject }),
      ...(this.cancelReason === undefined
        ? {}
        : { cancelReason: this.cancelReason }),
      filled: this.filled,
      averagePrice:
        this.filled === 0n ? ZERO : ((this.quote / this.filled) as Fixed),
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }
}

// Open orders of one trader in one market.
export type OpenOrders = {
  // Size that would add to a position on each side. Reduce-only orders are
  // not in it.
  buy: bigint;
  sell: bigint;
  readonly reducing: Set<Order>;
};

// Finished orders are kept so that a client id sent again finds its order.
// Older ones than this are forgotten, and their ids are free again.
export const MAX_REMEMBERED_ORDERS = 50_000;

export class Trader {
  readonly id: string;
  readonly kind: AccountKind;
  readonly account: LedgerAccount;
  readonly orders = new Map<string, Order>();
  readonly open = new Set<Order>();
  readonly byMarket: readonly OpenOrders[];
  readonly volume = new Volume();
  takerRate: Fixed;
  makerRate: Fixed;
  // The dead man's switch.
  cancelAt: number | undefined;
  cancelDay = -1;
  cancelsUsed = 0;
  // Until then a liquidation takes the whole position.
  cooldownUntil = Number.NEGATIVE_INFINITY;
  #finished: string[] = [];
  #oldest = 0;

  constructor(
    id: string,
    kind: AccountKind,
    ledger: Ledger,
    markets: number,
    schedule: FeeSchedule,
  ) {
    this.id = id;
    this.kind = kind;
    this.account = ledger.open(id, kind);
    this.byMarket = Array.from({ length: markets }, () => ({
      buy: 0n,
      sell: 0n,
      reducing: new Set<Order>(),
    }));
    const { taker, maker } = feeRates(schedule, 0n, 0);
    this.takerRate = kind === "trader" ? taker : ZERO;
    this.makerRate = kind === "trader" ? maker : ZERO;
  }

  // Everyone but a trader makes orders by the thousand and never asks for
  // one again.
  finish(order: Order): void {
    this.open.delete(order);
    const { clientId } = order.request;
    if (this.kind !== "trader") {
      this.orders.delete(clientId);
      return;
    }
    this.#finished.push(clientId);
    if (this.#finished.length - this.#oldest <= MAX_REMEMBERED_ORDERS) return;
    this.orders.delete(this.#finished[this.#oldest] as string);
    this.#oldest += 1;
    if (this.#oldest === MAX_REMEMBERED_ORDERS) {
      this.#finished = this.#finished.slice(this.#oldest);
      this.#oldest = 0;
    }
  }

  // Rounded against the trader: a fee up, a rebate down.
  fee(value: Fixed, maker: boolean): Fixed {
    return mul(value, maker ? this.makerRate : this.takerRate, "ceil");
  }
}

const VOLUME_DAYS = 14;

// Notional traded, by UTC day.
export class Volume {
  // Index 0 is today, the rest are whole days that are over.
  readonly #maker: bigint[] = new Array(VOLUME_DAYS + 1).fill(0n);
  readonly #taker: bigint[] = new Array(VOLUME_DAYS + 1).fill(0n);
  lifetime = 0n;

  add(value: Fixed, maker: boolean): void {
    const days = maker ? this.#maker : this.#taker;
    days[0] = (days[0] as bigint) + value;
    this.lifetime += value;
  }

  endDay(): void {
    for (const days of [this.#maker, this.#taker]) {
      days.pop();
      days.unshift(0n);
    }
  }

  get window(): { readonly maker: bigint; readonly total: bigint } {
    let maker = 0n;
    let taker = 0n;
    for (let day = 1; day <= VOLUME_DAYS; day += 1) {
      maker += this.#maker[day] as bigint;
      taker += this.#taker[day] as bigint;
    }
    return { maker, total: maker + taker };
  }
}

export function feeRates(
  schedule: FeeSchedule,
  volume: bigint,
  makerShare: number,
): { readonly taker: Fixed; readonly maker: Fixed } {
  const tier = schedule.tiers.findLast(
    (item, index) => index === 0 || volume > item.above,
  );
  if (!tier) throw new GauntletError("invalid-config", "no fee tiers");
  const rebate = schedule.rebates.findLast((item) => makerShare > item.share);
  return { taker: tier.taker, maker: rebate?.maker ?? tier.maker };
}
