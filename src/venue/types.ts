import type { Fixed } from "../base/fixed.ts";
import type { BookSnapshot, Instrument, Side } from "../market/types.ts";

export type TimeInForce =
  | "gtc"
  // Fill what crosses now, cancel the rest.
  | "ioc"
  // Rejected when it would take liquidity.
  | "post-only";

export type OrderRequest = {
  // Chosen by the caller. Sending the same id twice is the same order, which
  // is what makes a retry after a timeout safe.
  readonly clientId: string;
  readonly symbol: string;
  readonly side: Side;
  readonly size: Fixed;
  readonly price: Fixed;
  readonly tif: TimeInForce;
  readonly reduceOnly: boolean;
  // Becomes a live order when the mark price crosses this.
  readonly trigger?: {
    readonly price: Fixed;
    readonly kind: "stop" | "take-profit";
  };
};

export type OrderStatus =
  | "open"
  | "pending-trigger"
  | "filled"
  | "cancelled"
  | "rejected";

export type RejectReason =
  | "unknown-symbol"
  | "bad-price"
  | "bad-size"
  | "min-notional"
  | "insufficient-margin"
  | "would-take"
  | "would-increase"
  | "price-band"
  | "too-many-orders"
  | "halted";

export type OrderState = {
  readonly orderId: string;
  readonly request: OrderRequest;
  readonly status: OrderStatus;
  readonly reject?: RejectReason;
  readonly cancelReason?: string;
  readonly filled: Fixed;
  readonly averagePrice: Fixed;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type Fill = {
  readonly fillId: string;
  readonly orderId: string;
  readonly clientId: string;
  readonly symbol: string;
  readonly side: Side;
  readonly price: Fixed;
  readonly size: Fixed;
  // Negative when the maker is paid.
  readonly fee: Fixed;
  readonly liquidity: "maker" | "taker";
  readonly realizedPnl: Fixed;
  readonly liquidation: boolean;
  readonly t: number;
};

export type Position = {
  readonly symbol: string;
  // Signed. Negative is short.
  readonly size: Fixed;
  readonly entryPrice: Fixed;
  readonly markPrice: Fixed;
  readonly unrealizedPnl: Fixed;
  readonly leverage: number;
  readonly marginUsed: Fixed;
  // Absent when no price liquidates it.
  readonly liquidationPrice?: Fixed;
  readonly fundingPaid: Fixed;
};

export type AccountState = {
  readonly t: number;
  // Deposits plus realized result.
  readonly balance: Fixed;
  // balance plus unrealized result.
  readonly equity: Fixed;
  readonly marginUsed: Fixed;
  readonly maintenanceMargin: Fixed;
  readonly freeMargin: Fixed;
  readonly positions: readonly Position[];
};

export type VenueEvent =
  | { readonly type: "order"; readonly t: number; readonly order: OrderState }
  | { readonly type: "fill"; readonly t: number; readonly fill: Fill }
  | {
      readonly type: "funding";
      readonly t: number;
      readonly symbol: string;
      readonly amount: Fixed;
      readonly rate: number;
    }
  | {
      readonly type: "liquidation";
      readonly t: number;
      readonly symbol: string;
      readonly size: Fixed;
      readonly price: Fixed;
    }
  | { readonly type: "halt"; readonly t: number; readonly reason: string };

// What the desk trades against. The simulator implements it, and so does the
// paper venue, which fills against live quotes. There is no implementation
// that sends an order to an exchange.
export type Venue = {
  readonly name: string;
  readonly simulated: true;
  instruments(): readonly Instrument[];
  book(symbol: string): BookSnapshot | undefined;
  markPrice(symbol: string): Fixed | undefined;
  account(): AccountState;
  openOrders(symbol?: string): readonly OrderState[];
  order(clientId: string): OrderState | undefined;
  place(request: OrderRequest): Promise<OrderState>;
  cancel(clientId: string): Promise<OrderState>;
  cancelAll(symbol?: string): Promise<number>;
  setLeverage(symbol: string, leverage: number): Promise<void>;
  subscribe(listener: (event: VenueEvent) => void): () => void;
};
