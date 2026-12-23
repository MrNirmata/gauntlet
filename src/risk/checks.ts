import { GauntletError, messageOf } from "../base/errors.ts";
import {
  abs,
  add,
  type Fixed,
  formatFixed,
  max,
  min,
  mul,
  sub,
  toNumber,
  ZERO,
} from "../base/fixed.ts";
import { isValidPrice, isValidSize } from "../market/price.ts";
import { isTriggered } from "../venue/triggers.ts";
import type { OrderRequest } from "../venue/types.ts";
import { floorOf, type RiskConfig, ratio } from "./config.ts";
import { dayLoss, drawdown } from "./equity.ts";
import {
  concentrationOf,
  grossOf,
  liquidationDistance,
  need,
  netOf,
  orderCost,
  orderValue,
  type Range,
  rangeOf,
  reducesPosition,
  worstOf,
} from "./exposure.ts";
import type { Inputs, SymbolInputs } from "./inputs.ts";
import { worstVar } from "./portfolio.ts";
import type {
  RiskCheckId,
  RiskDecision,
  RiskFinding,
  RiskLimits,
} from "./types.ts";
import type { RiskModel } from "./var.ts";

type Outcome = Omit<RiskFinding, "check">;

// What the checks share, worked out once. A getter that throws throws in
// every check that asks, and each of them then says no.
class Question {
  // Absent when the question is about the account as it is.
  readonly #order: OrderRequest | undefined;
  readonly inputs: Inputs;
  readonly config: RiskConfig;
  readonly model: RiskModel | undefined;
  #before: readonly Range[] | undefined;
  #after: readonly Range[] | undefined;

  constructor(
    order: OrderRequest | undefined,
    inputs: Inputs,
    config: RiskConfig,
    model: RiskModel | undefined,
  ) {
    this.#order = order;
    this.inputs = inputs;
    this.config = config;
    this.model = model;
  }

  get order(): OrderRequest {
    return need(this.#order, "the order");
  }

  // How many orders are asked for.
  get asked(): 0 | 1 {
    return this.#order === undefined ? 0 : 1;
  }

  // The symbols whose own limits are in question.
  get subjects(): readonly string[] {
    return this.#order === undefined
      ? this.inputs.symbols.map((row) => row.symbol)
      : [this.#order.symbol];
  }

  get limits(): RiskLimits {
    return this.config.limits;
  }

  get flattens(): boolean {
    return this.inputs.origin === "flatten";
  }

  get row(): SymbolInputs {
    return need(
      this.inputs.symbols.find((item) => item.symbol === this.order.symbol),
      `the market of ${this.order.symbol === "" ? "the order" : this.order.symbol}`,
    );
  }

  get mark(): Fixed {
    return need(this.row.mark, `the mark price of ${this.row.symbol}`);
  }

  // A malformed order reduces nothing.
  get reduces(): boolean {
    return (
      this.#order !== undefined &&
      this.inputs.problem === undefined &&
      reducesPosition(this.row, this.order, this.flattens)
    );
  }

  get before(): readonly Range[] {
    this.#before ??= this.inputs.symbols.map((row) => rangeOf(row));
    return this.#before;
  }

  get after(): readonly Range[] {
    if (this.#order === undefined) return this.before;
    this.#requireOrder();
    this.#after ??= this.inputs.symbols.map((row) => rangeOf(row, this.order));
    return this.#after;
  }

  get value(): Fixed {
    this.#requireOrder();
    return orderValue(this.order, this.order.size, this.mark);
  }

  // The equity once every open order and this one have filled at their
  // limits and paid their fees, at the prices of now.
  get equityAfter(): Fixed {
    const equity = sub(this.account.equity, this.inputs.openCost);
    if (this.#order === undefined) return equity;
    this.#requireOrder();
    const cost = orderCost(
      this.order,
      this.order.size,
      this.mark,
      this.config.settings.feeRate,
    );
    return sub(equity, cost);
  }

  get account(): NonNullable<Inputs["account"]> {
    return need(this.inputs.account, "the account");
  }

  #requireOrder(): void {
    if (this.inputs.problem !== undefined) {
      throw new GauntletError(
        "invalid-argument",
        "the order cannot be measured",
      );
    }
    // Also throws when the order is for a symbol that nobody looked up.
    void this.row;
  }
}

function amounts(
  observed: Fixed,
  limit: Fixed,
): Pick<RiskFinding, "observed" | "limit"> {
  return { observed: formatFixed(observed), limit: formatFixed(limit) };
}

function atMost(
  observed: Fixed,
  limit: Fixed,
  detail: string,
  exempt = false,
): Outcome {
  const within = observed <= limit;
  return {
    ok: within || exempt,
    detail: within || !exempt ? detail : `${detail}. ${REDUCES}`,
    ...amounts(observed, limit),
  };
}

const REDUCES = "Over the limit, and the order strictly reduces";

const checks: Readonly<Record<RiskCheckId, (q: Question) => Outcome>> = {
  "kill-switch": (q) => {
    const { killed } = q.inputs;
    if (killed === undefined) return { ok: true, detail: "released" };
    if (q.flattens && q.reduces) {
      return {
        ok: true,
        detail: `engaged, and this order flattens: ${killed}`,
      };
    }
    return { ok: false, detail: `engaged: ${killed}` };
  },

  "stale-market": (q) => {
    const { now, symbols } = q.inputs;
    void q.row;
    let oldest = 0;
    for (const { symbol, book, mark } of symbols) {
      const { t, bid, ask } = need(book, `the book of ${symbol}`);
      // A book from the future is as wrong as an old one, and it would look
      // fresh for as long as it is ahead.
      const age = Math.abs(now - t);
      if (!(age <= q.limits.maxMarketAgeMs)) {
        return {
          ok: false,
          detail: `the book of ${symbol} is ${age} ms away from now`,
          observed: String(age),
          limit: String(q.limits.maxMarketAgeMs),
        };
      }
      oldest = Math.max(oldest, age);
      const price = need(mark, `the mark price of ${symbol}`);
      if (price <= 0n) {
        return { ok: false, detail: `the mark of ${symbol} is not a price` };
      }
      if (bid === undefined || ask === undefined) continue;
      if (bid <= 0n || bid >= ask) {
        return { ok: false, detail: `the book of ${symbol} is crossed` };
      }
      // The mark carries no time of its own. One that has left the book
      // behind is old, or wrong.
      const gap = max(sub(bid, price), sub(price, ask));
      if (gap > 0n && ratio(gap, price) > floorOf(q.limits.priceCollar)) {
        return {
          ok: false,
          detail: `the mark of ${symbol} is ${formatFixed(gap)} outside its book`,
        };
      }
    }
    return {
      ok: true,
      detail: "age of the oldest book in ms",
      observed: String(oldest),
      limit: String(q.limits.maxMarketAgeMs),
    };
  },

  "stale-account": (q) => {
    const age = Math.abs(q.inputs.now - q.account.t);
    return {
      ok: age <= q.limits.maxAccountAgeMs,
      detail: "age of the account in ms",
      observed: String(age),
      limit: String(q.limits.maxAccountAgeMs),
    };
  },

  "unknown-symbol": (q) =>
    q.row.instrument === undefined
      ? { ok: false, detail: "the venue does not list the symbol" }
      : { ok: true, detail: "listed" },

  "malformed-order": (q) => {
    const { problem } = q.inputs;
    if (problem !== undefined) return { ok: false, detail: problem };
    const { price, size, trigger, reduceOnly } = q.order;
    const instrument = need(q.row.instrument, "the listing");
    const wrong: string[] = [];
    if (!isValidPrice(instrument, price)) wrong.push("price is off the grid");
    if (!isValidSize(instrument, size)) wrong.push("size is off the grid");
    if (trigger && !isValidPrice(instrument, trigger.price)) {
      wrong.push("trigger.price is off the grid");
    }
    if (!reduceOnly && mul(size, price, "down") < instrument.minNotional) {
      wrong.push(
        `below ${formatFixed(instrument.minNotional)}, the smallest order`,
      );
    }
    return wrong.length === 0
      ? { ok: true, detail: "well formed" }
      : { ok: false, detail: wrong.join("; ") };
  },

  "duplicate-order": (q) => {
    const { duplicate } = q.inputs;
    return duplicate === undefined
      ? { ok: true, detail: "the client id is new" }
      : { ok: false, detail: duplicate };
  },

  "price-collar": (q) => {
    void q.value;
    const { trigger, side } = q.order;
    // An order that waits trades near its trigger. One that does not wait
    // trades now, and its trigger is a number the caller picked.
    if (trigger && isTriggered(side, trigger, q.mark)) {
      return {
        ok: false,
        detail: "the trigger would fire at once, so it is no reference",
        observed: formatFixed(trigger.price),
        limit: formatFixed(q.mark),
      };
    }
    const from = trigger?.price ?? q.mark;
    return atMost(
      ratio(abs(sub(q.order.price, from)), from),
      floorOf(q.limits.priceCollar),
      `distance from the ${trigger ? "trigger" : "mark"}, as a fraction`,
    );
  },

  "order-notional": (q) =>
    atMost(q.value, q.limits.maxOrderNotional, "notional of the order"),

  "order-participation": (q) => {
    void q.value;
    const { row, order } = q;
    const book = need(row.book, `the book of ${row.symbol}`);
    const isBuy = order.side === "buy";
    const depth = isBuy ? book.askDepth : book.bidDepth;
    const limit = floorOf(q.limits.maxParticipation);
    if (depth <= 0n) {
      return {
        ok: false,
        detail: "nothing on the other side within the collar",
        limit: formatFixed(limit),
      };
    }
    const taking = add(order.size, isBuy ? row.buyInFlight : row.sellInFlight);
    return atMost(
      ratio(taking, depth),
      limit,
      "share of the other side within the collar, with orders in flight",
    );
  },

  "order-rate": (q) => {
    const observed = q.inputs.recentOrders + 1;
    return {
      ok: q.flattens || observed <= q.limits.maxOrdersPerMinute,
      detail: q.flattens
        ? "flatten orders are not held back"
        : "orders in the last minute, with this one",
      observed: String(observed),
      limit: String(q.limits.maxOrdersPerMinute),
    };
  },

  "position-notional": (q) => {
    if (q.asked === 1 && q.order.reduceOnly && !q.reduces) {
      const { position, booked, buySize, sellSize } = q.row;
      const pending = q.order.side === "buy" ? buySize : sellSize;
      return {
        ok: false,
        detail: `reduce-only, but the position is ${formatFixed(position ?? ZERO)} (${formatFixed(booked)} by the fills) with ${formatFixed(pending)} already open on this side`,
      };
    }
    let worst = ZERO;
    let symbol = "any symbol";
    for (const range of q.after) {
      if (!q.subjects.includes(range.symbol) || worstOf(range) < worst)
        continue;
      worst = worstOf(range);
      symbol = range.symbol;
    }
    return atMost(
      worst,
      q.limits.maxPositionNotional,
      `worst notional of ${symbol} with all open orders`,
      q.reduces,
    );
  },

  "gross-exposure": (q) =>
    atMost(
      grossOf(q.after),
      q.limits.maxGrossExposure,
      "worst gross notional with all open orders",
      q.reduces,
    ),

  // Closing one leg of a hedge can raise this one, and is refused then, unless
  // all of it is being closed.
  "net-exposure": (q) => {
    const observed = netOf(q.after);
    return atMost(
      observed,
      q.limits.maxNetExposure,
      "worst net notional with all open orders",
      q.reduces && (q.flattens || observed <= netOf(q.before)),
    );
  },

  leverage: (q) => {
    const limit = floorOf(q.limits.maxLeverage);
    const equity = q.equityAfter;
    if (equity <= 0n) {
      return {
        ok: q.reduces,
        detail: `no equity is left${q.reduces ? `. ${REDUCES}` : ""}`,
        limit: formatFixed(limit),
      };
    }
    return atMost(
      ratio(grossOf(q.after), equity),
      limit,
      "worst gross notional over equity after costs",
      q.reduces,
    );
  },

  concentration: (q) => {
    let observed = ZERO;
    for (const symbol of q.subjects) {
      const { part, whole } = concentrationOf(
        q.after,
        symbol,
        q.config.settings.concentrationFloor,
      );
      observed = max(observed, ratio(part, whole));
    }
    return atMost(
      observed,
      floorOf(q.limits.maxConcentration),
      "worst share of one symbol in gross notional",
      q.reduces,
    );
  },

  "daily-loss": (q) => {
    const observed = dayLoss(q.inputs.dayStart, q.equityAfter);
    return below(
      observed,
      q.limits.maxDailyLoss,
      "loss since 00:00 UTC, with the cost of all open orders",
      q.reduces,
    );
  },

  drawdown: (q) =>
    below(
      drawdown(q.inputs.peak, q.equityAfter),
      floorOf(q.limits.maxDrawdown),
      "fall from the highest equity, with the cost of all open orders",
      q.reduces,
    ),

  "portfolio-var": (q) => {
    const { now } = q.inputs;
    const { settings } = q.config;
    const equity = toNumber(q.equityAfter);
    const after = worstVar(q.after, now, settings, q.model);
    const share = after.amount / equity;
    const within = equity > 0 && share <= q.limits.maxVar;
    const exempt =
      !within &&
      q.reduces &&
      (q.flattens ||
        after.amount <= worstVar(q.before, now, settings, q.model).amount);
    return {
      ok: within || exempt,
      detail: `one-day 99% loss over equity: ${after.how}${exempt ? `. ${REDUCES}` : ""}`,
      ...(Number.isFinite(share) ? { observed: String(share) } : {}),
      limit: String(q.limits.maxVar),
    };
  },

  "liquidation-distance": (q) => {
    const limit = floorOf(q.limits.minLiquidationDistance);
    const ranges = q.after;
    let distance = liquidationDistance(
      ranges,
      q.equityAfter,
      unexplainedMargin(q),
    );
    // The venue knows its own rules best, isolated positions included.
    for (const { symbol, liquidationPrice, mark } of q.inputs.symbols) {
      if (liquidationPrice === undefined) continue;
      const from = need(mark, `the mark price of ${symbol}`);
      const own = mulRatio(abs(sub(from, liquidationPrice)), from);
      distance = distance === undefined ? own : min(distance, own);
    }
    if (distance === undefined) {
      return {
        ok: true,
        detail: "no move liquidates",
        limit: formatFixed(limit),
      };
    }
    // Up from the float: a limit of 0.1 is not met by a hair less.
    const within = toNumber(distance) >= q.limits.minLiquidationDistance;
    return {
      ok: within || q.reduces,
      detail: `move to the nearest liquidation, as a fraction${within || !q.reduces ? "" : `. ${REDUCES}`}`,
      ...amounts(distance, limit),
    };
  },

  "open-orders": (q) => {
    const observed = q.inputs.openOrders + q.asked;
    const within = observed <= q.limits.maxOpenOrders;
    // It fills or goes away. It does not stay open.
    const exempt = !within && q.reduces && q.order.tif === "ioc";
    return {
      ok: within || exempt,
      detail: `open orders${q.asked === 1 ? ", with this one" : ""}${exempt ? `. ${REDUCES}` : ""}`,
      observed: String(observed),
      limit: String(q.limits.maxOpenOrders),
    };
  },

  reconciliation: (q) => {
    const { differences } = q.inputs;
    if (differences.length === 0)
      return { ok: true, detail: "the books agree" };
    return {
      ok: q.flattens,
      detail: q.flattens
        ? "the books differ, and flatten orders follow the venue"
        : differences.join("; "),
      observed: String(differences.length),
      limit: "0",
    };
  },
};

function below(
  observed: Fixed,
  limit: Fixed,
  detail: string,
  exempt: boolean,
): Outcome {
  const within = observed < limit;
  return {
    ok: within || exempt,
    detail: within || !exempt ? detail : `${detail}. ${REDUCES}`,
    ...amounts(observed, limit),
  };
}

function mulRatio(part: Fixed, whole: Fixed): Fixed {
  return ((part * 100_000_000n) / whole) as Fixed;
}

// What the venue asks for beyond half the initial margin at the highest
// leverage: a large position is in a higher tier.
function unexplainedMargin(q: Question): Fixed {
  let expected = ZERO;
  for (const { now, maxLeverage } of q.before) {
    expected = add(expected, (abs(now) / (2n * BigInt(maxLeverage))) as Fixed);
  }
  return max(sub(q.account.maintenance, expected), ZERO);
}

export const CHECK_IDS = Object.keys(checks) as readonly RiskCheckId[];

export type Evaluation = {
  readonly approved: boolean;
  readonly findings: readonly RiskFinding[];
};

// The whole decision. It reads nothing but its arguments, so the same
// arguments give the same findings years later.
export function evaluate(
  order: OrderRequest,
  inputs: Inputs,
  config: RiskConfig,
  model: RiskModel | undefined,
): Evaluation {
  const findings = ask(CHECK_IDS, new Question(order, inputs, config, model));
  return { approved: findings.every((finding) => finding.ok), findings };
}

// What can change while an approval is on its way to the disk. Undefined when
// it still holds, and otherwise the decision with the reason it does not.
export function refusalSince(
  decision: RiskDecision,
  current: {
    readonly now: number;
    readonly killed: string | undefined;
    readonly flattens: boolean;
    readonly limitsDigest: string;
    readonly maxAgeMs: number;
  },
): RiskDecision | undefined {
  const { killed, flattens } = current;
  const age = current.now - decision.t;
  const refuse = (check: RiskCheckId, detail: string): RiskDecision => ({
    ...decision,
    approved: false,
    findings: decision.findings.map((finding) =>
      finding.check === check ? { check, ok: false, detail } : finding,
    ),
  });
  if (killed !== undefined && !flattens) {
    return refuse(
      "kill-switch",
      `engaged before the order was sent: ${killed}`,
    );
  }
  if (killed === undefined && flattens) {
    return refuse("kill-switch", "released before the order was sent");
  }
  if (decision.limitsDigest !== current.limitsDigest) {
    return refuse(
      "stale-market",
      "the limits changed before the order was sent",
    );
  }
  if (age <= current.maxAgeMs) return undefined;
  return refuse(
    "stale-market",
    `the decision was ${age} ms old before the order was sent`,
  );
}

// The limits that the market can break with nobody sending anything.
const IN_TRADE: readonly RiskCheckId[] = [
  "position-notional",
  "gross-exposure",
  "net-exposure",
  "leverage",
  "concentration",
  "daily-loss",
  "drawdown",
  "portfolio-var",
  "liquidation-distance",
  "open-orders",
];

export function evaluateAccount(
  inputs: Inputs,
  config: RiskConfig,
  model: RiskModel | undefined,
): readonly RiskFinding[] {
  return ask(IN_TRADE, new Question(undefined, inputs, config, model));
}

function ask(ids: readonly RiskCheckId[], question: Question): RiskFinding[] {
  return ids.map((check): RiskFinding => {
    try {
      return { check, ...checks[check](question) };
    } catch (error) {
      return { check, ok: false, detail: messageOf(error) };
    }
  });
}
