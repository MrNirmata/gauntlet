import type { Fixed } from "../base/fixed.ts";
import type { OrderRequest, Venue } from "../venue/types.ts";

// The risk engine does not know which strategy or agent wants an order, or
// why. It sees the order, the account, and the market. Nothing upstream can
// pass it a reason to say yes.

export type RiskCheckId =
  | "kill-switch"
  | "stale-market"
  | "stale-account"
  | "unknown-symbol"
  | "malformed-order"
  | "duplicate-order"
  | "price-collar"
  | "order-notional"
  | "order-participation"
  | "order-rate"
  | "position-notional"
  | "gross-exposure"
  | "net-exposure"
  | "leverage"
  | "concentration"
  | "daily-loss"
  | "drawdown"
  | "portfolio-var"
  | "liquidation-distance"
  | "open-orders"
  | "reconciliation";

export type RiskFinding = {
  readonly check: RiskCheckId;
  readonly ok: boolean;
  readonly detail: string;
  // What was measured and what the limit is, in the unit of the check.
  readonly observed?: string;
  readonly limit?: string;
};

export type RiskDecision = {
  readonly id: string;
  readonly t: number;
  readonly approved: boolean;
  readonly order: OrderRequest;
  // Every check runs even after one has failed. The list then says all that is
  // wrong with an order, not the first thing.
  readonly findings: readonly RiskFinding[];
  readonly limitsDigest: string;
};

export type KillState = {
  readonly engaged: boolean;
  readonly reason?: string;
  readonly by?: string;
  readonly at?: number;
};

export type RiskLimits = {
  readonly maxOrderNotional: Fixed;
  readonly maxPositionNotional: Fixed;
  readonly maxGrossExposure: Fixed;
  readonly maxNetExposure: Fixed;
  readonly maxLeverage: number;
  // Largest share of gross exposure one symbol may have, 0 to 1.
  readonly maxConcentration: number;
  readonly maxOpenOrders: number;
  readonly maxOrdersPerMinute: number;
  // Furthest an order price may be from the mark, as a fraction.
  readonly priceCollar: number;
  // Largest share of the visible opposite side of the book, 0 to 1.
  readonly maxParticipation: number;
  // Loss since the start of the UTC day, as a positive amount.
  readonly maxDailyLoss: Fixed;
  // Fall from the highest equity, as a fraction. Reaching it engages the kill
  // switch, and only a person releases that.
  readonly maxDrawdown: number;
  // One-day 99% value at risk as a fraction of equity.
  readonly maxVar: number;
  readonly minLiquidationDistance: number;
  readonly maxMarketAgeMs: number;
  readonly maxAccountAgeMs: number;
};

// The only way to an order. It holds the venue, and nothing hands the venue to
// anyone else.
export type RiskGate = {
  readonly limits: RiskLimits;
  readonly limitsDigest: string;
  check(order: OrderRequest): RiskDecision;
  submit(order: OrderRequest): Promise<{
    readonly decision: RiskDecision;
    readonly order?: Awaited<ReturnType<Venue["place"]>>;
  }>;
  cancel(clientId: string): Promise<void>;
  kill(reason: string, by: string): Promise<void>;
  // Refused while what engaged the switch still holds.
  release(by: string): Promise<void>;
  killState(): KillState;
};
