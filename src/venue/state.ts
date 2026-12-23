import { type Fixed, formatFixed } from "../base/fixed.ts";
import { canonicalJson, sha256 } from "../base/json.ts";
import type { Ledger } from "./ledger.ts";
import type { OrderState } from "./types.ts";

type OpenOrder = {
  readonly account: string;
  readonly queue: number;
  readonly remaining: Fixed;
  readonly order: OrderState;
};

type MarketState = {
  readonly symbol: string;
  readonly mark: Fixed | undefined;
  readonly oracle: Fixed | undefined;
  readonly halted: string | undefined;
};

// The state of an exchange as plain text values. The live exchange and a
// replay of its log write it through the same function, from what each of
// them holds.
export type ExchangeState = {
  readonly fees: string;
  readonly deposited: string;
  readonly markets: readonly {
    readonly symbol: string;
    readonly mark?: string;
    readonly oracle?: string;
    readonly halted?: string;
  }[];
  readonly accounts: readonly {
    readonly id: string;
    readonly kind: string;
    readonly balance: string;
    readonly slots: readonly {
      readonly symbol: string;
      readonly size: string;
      readonly cost: string;
      readonly margin: string;
      readonly funding: string;
      readonly leverage: number;
      readonly isolated: boolean;
    }[];
  }[];
  // Resting and waiting orders, first in time priority first.
  readonly orders: readonly {
    readonly account: string;
    readonly orderId: string;
    readonly status: string;
    readonly symbol: string;
    readonly side: string;
    readonly price: string;
    readonly remaining: string;
    readonly filled: string;
    readonly queue: number;
  }[];
  readonly scheduled: readonly {
    readonly account: string;
    readonly at: number;
  }[];
};

export function stateOf(
  ledger: Ledger,
  markets: readonly MarketState[],
  open: readonly OpenOrder[],
  scheduled: ExchangeState["scheduled"],
): ExchangeState {
  return {
    fees: formatFixed(ledger.fees),
    deposited: formatFixed(ledger.deposited),
    markets: markets.map((market) => ({
      symbol: market.symbol,
      ...(market.mark === undefined ? {} : { mark: formatFixed(market.mark) }),
      ...(market.oracle === undefined
        ? {}
        : { oracle: formatFixed(market.oracle) }),
      ...(market.halted === undefined ? {} : { halted: market.halted }),
    })),
    accounts: [...ledger.accounts.values()].map((account) => ({
      id: account.id,
      kind: account.kind,
      balance: formatFixed(account.balance),
      slots: account.slots.map((slot, index) => ({
        symbol: markets[index]?.symbol ?? "",
        size: formatFixed(slot.size),
        cost: formatFixed(slot.cost),
        margin: formatFixed(slot.margin),
        funding: formatFixed(slot.funding),
        leverage: slot.leverage,
        isolated: slot.isolated,
      })),
    })),
    orders: [...open]
      .sort(
        (a, b) =>
          a.queue - b.queue ||
          Number(a.order.orderId) - Number(b.order.orderId),
      )
      .map(({ account, queue, remaining, order }) => ({
        account,
        orderId: order.orderId,
        status: order.status,
        symbol: order.request.symbol,
        side: order.request.side,
        price: formatFixed(order.request.price),
        remaining: formatFixed(remaining),
        filled: formatFixed(order.filled),
        queue,
      })),
    scheduled: [...scheduled].sort((a, b) =>
      a.account < b.account ? -1 : a.account > b.account ? 1 : 0,
    ),
  };
}

export function stateDigest(state: ExchangeState): string {
  return sha256(canonicalJson(state));
}
