import {
  abs,
  add,
  type Fixed,
  mul,
  neg,
  sub,
  toNumber,
  ZERO,
} from "../base/fixed.ts";
import type { Journal } from "../journal/index.ts";
import { decodeEvent } from "../risk/events.ts";
import type { RiskEvent } from "../risk/index.ts";
import type { Holding } from "./types.ts";

type Of<T extends RiskEvent["type"]> = Extract<RiskEvent, { readonly type: T }>;

// Where the money went, in quote currency. Every amount is what it did to the
// equity, so costs are negative and the parts add up.
export type Parts = {
  // The positions, moving with the middle of the book. A trade starts and
  // ends its position at the middle of the book it was decided on.
  readonly price: Fixed;
  // From that middle to the best price on the other side.
  readonly spread: Fixed;
  // From the best price to the one that was paid. For an order that rested
  // it holds what the market did in the meantime too.
  readonly impact: Fixed;
  readonly fee: Fixed;
  readonly funding: Fixed;
};

export type Point = {
  readonly t: number;
  // By the venue.
  readonly equity: Fixed;
  readonly holdings: readonly Holding[];
};

export type Attribution = {
  readonly from: Point;
  readonly to: Point;
  readonly change: Fixed;
  readonly parts: Parts;
  readonly bySymbol: ReadonlyMap<string, Parts>;
  readonly transfers: Fixed;
  // Where a person took over the venue's account for the books.
  readonly adopted: Fixed;
  // The change less all of the above. Anything but zero is money that no
  // record explains.
  readonly unexplained: Fixed;
  readonly traded: Fixed;
  readonly fills: number;
  // Fills after `to`. The gate looks at the equity once a minute at most, and
  // these are in none of the numbers above.
  readonly later: number;
  // Over every moment that was looked at. The largest fall from a peak, and
  // the gross value of the positions over the equity.
  readonly maxDrawdown: number;
  readonly meanExposure: number;
  readonly maxExposure: number;
};

const NOTHING: Parts = {
  price: ZERO,
  spread: ZERO,
  impact: ZERO,
  fee: ZERO,
  funding: ZERO,
};
export type Reference = { readonly middle: Fixed; readonly best: Fixed };

// The book an order was decided on: its middle, and the best price on the
// other side.
export function referenceOf(event: Of<"decision">): Reference | undefined {
  const { order, inputs } = event;
  const row = inputs.symbols.find((item) => item.symbol === order.symbol);
  const bid = row?.book?.bid;
  const ask = row?.book?.ask;
  const middle =
    bid !== undefined && ask !== undefined
      ? (((bid + ask) / 2n) as Fixed)
      : row?.mark;
  if (middle === undefined) return undefined;
  return { middle, best: (order.side === "buy" ? ask : bid) ?? middle };
}

// What a fill does to the equity. The price part is what the new position is
// worth at the middle, taken away: whoever values the position adds it back.
// A liquidation has no decision behind it, and then the price it was done at
// is the only one there is.
export function splitFill(
  fill: Pick<Of<"fill">, "side" | "size" | "price" | "fee">,
  reference: Reference = { middle: fill.price, best: fill.price },
): Omit<Parts, "funding"> {
  const delta = fill.side === "buy" ? fill.size : neg(fill.size);
  const atMiddle = mul(delta, reference.middle);
  const atBest = mul(delta, reference.best);
  return {
    price: neg(atMiddle),
    spread: sub(atMiddle, atBest),
    impact: sub(atBest, mul(delta, fill.price)),
    fee: neg(fill.fee),
  };
}

// Adds up the stream of a gate. It works in integers and each part is the
// difference of two rounded amounts that the next part starts from, so the
// roundings cancel and the sum is exact.
class Curve {
  #peak = 0;
  #drawdown = 0;
  #most = 0;
  #area = 0;
  #time = 0;
  #last: { readonly t: number; readonly exposure: number } | undefined;

  add({ t, equity: worth, holdings }: Point): void {
    const equity = toNumber(worth);
    this.#peak = Math.max(this.#peak, equity);
    if (this.#peak > 0) {
      this.#drawdown = Math.max(this.#drawdown, 1 - equity / this.#peak);
    }
    if (this.#last) {
      this.#area += this.#last.exposure * (t - this.#last.t);
      this.#time += t - this.#last.t;
    }
    let gross = ZERO;
    for (const { size, mark } of holdings) {
      gross = add(gross, abs(mul(size, mark)));
    }
    const exposure = equity > 0 ? toNumber(gross) / equity : 0;
    this.#most = Math.max(this.#most, exposure);
    this.#last = { t, exposure };
  }

  read(): Pick<Attribution, "maxDrawdown" | "meanExposure" | "maxExposure"> {
    return {
      maxDrawdown: this.#drawdown,
      meanExposure: this.#time > 0 ? this.#area / this.#time : 0,
      maxExposure: this.#most,
    };
  }
}

export class Ledger {
  readonly #from: number;
  #cash = ZERO;
  readonly #positions = new Map<string, Fixed>();
  readonly #marks = new Map<string, Fixed>();
  readonly #parts = new Map<string, Parts>();
  // Of orders that can still fill.
  readonly #references = new Map<string, Reference>();
  #transfers = ZERO;
  #adopted = ZERO;
  #traded = ZERO;
  #fills = 0;
  #first: Point | undefined;
  #startValue = new Map<string, Fixed>();
  #curve = new Curve();
  #result: Attribution | undefined;

  constructor(options: { readonly from?: number } = {}) {
    this.#from = options.from ?? Number.NEGATIVE_INFINITY;
  }

  apply(event: RiskEvent): void {
    switch (event.type) {
      case "baseline":
        this.#baseline(event);
        return;
      case "decision":
        this.#decision(event);
        return;
      case "order-ended":
        this.#references.delete(event.clientId);
        return;
      case "fill":
        this.#fill(event);
        return;
      case "funding":
        this.#cash = sub(this.#cash, event.amount);
        this.#add(event.symbol, { funding: neg(event.amount) });
        return;
      case "transfer":
        this.#cash = add(this.#cash, event.amount);
        this.#transfers = add(this.#transfers, event.amount);
        return;
      case "equity":
        this.#look(event);
        return;
      default:
        return;
    }
  }

  // Up to the last moment at which the venue and the fills held the same
  // positions. Undefined when there was none.
  get result(): Attribution | undefined {
    return this.#result === undefined
      ? undefined
      : { ...this.#result, later: this.#fills - this.#result.fills };
  }

  get cash(): Fixed {
    return this.#cash;
  }

  get positions(): ReadonlyMap<string, Fixed> {
    return this.#positions;
  }

  #add(symbol: string, change: Partial<Parts>): void {
    const before = this.#parts.get(symbol) ?? NOTHING;
    this.#parts.set(symbol, {
      price: add(before.price, change.price ?? ZERO),
      spread: add(before.spread, change.spread ?? ZERO),
      impact: add(before.impact, change.impact ?? ZERO),
      fee: add(before.fee, change.fee ?? ZERO),
      funding: add(before.funding, change.funding ?? ZERO),
    });
  }

  #move(symbol: string, delta: Fixed): void {
    const size = add(this.#positions.get(symbol) ?? ZERO, delta);
    if (size === 0n) this.#positions.delete(symbol);
    else this.#positions.set(symbol, size);
  }

  // The books start over. What differs from before is nobody's trade.
  #baseline(event: Of<"baseline">): void {
    const symbols = new Set([
      ...this.#positions.keys(),
      ...Object.keys(event.positions),
    ]);
    let adopted = sub(event.cash, this.#cash);
    for (const symbol of symbols) {
      const after = event.positions[symbol] ?? ZERO;
      const delta = sub(after, this.#positions.get(symbol) ?? ZERO);
      const value = mul(delta, this.#marks.get(symbol) ?? ZERO);
      adopted = add(adopted, value);
      this.#add(symbol, { price: neg(value) });
      this.#move(symbol, delta);
    }
    this.#cash = event.cash;
    this.#adopted = add(this.#adopted, adopted);
  }

  #decision(event: Of<"decision">): void {
    if (event.dryRun || !event.approved) return;
    const reference = referenceOf(event);
    if (reference) this.#references.set(event.order.clientId, reference);
  }

  #fill(fill: Of<"fill">): void {
    const cost = splitFill(fill, this.#references.get(fill.clientId));
    const delta = fill.side === "buy" ? fill.size : neg(fill.size);
    this.#cash = sub(sub(this.#cash, mul(delta, fill.price)), fill.fee);
    this.#move(fill.symbol, delta);
    this.#add(fill.symbol, cost);
    this.#traded = add(this.#traded, mul(fill.size, fill.price));
    this.#fills += 1;
  }

  #look(event: Of<"equity">): void {
    const { curve, holdings } = event;
    for (const { symbol, mark } of holdings) this.#marks.set(symbol, mark);
    const agrees =
      holdings.length === this.#positions.size &&
      holdings.every((item) => this.#positions.get(item.symbol) === item.size);
    if (!agrees || curve.t < this.#from) return;
    const point: Point = { t: curve.t, equity: curve.equity, holdings };
    if (this.#first === undefined) this.#start(point);
    this.#curve.add(point);
    this.#result = this.#sum(this.#first ?? point, point);
  }

  #start(point: Point): void {
    this.#first = point;
    this.#parts.clear();
    this.#transfers = ZERO;
    this.#adopted = ZERO;
    this.#traded = ZERO;
    this.#fills = 0;
    this.#startValue = new Map(
      point.holdings.map(({ symbol, size, mark }) => [symbol, mul(size, mark)]),
    );
  }

  #sum(from: Point, to: Point): Attribution {
    const value = new Map(
      to.holdings.map(({ symbol, size, mark }) => [symbol, mul(size, mark)]),
    );
    const bySymbol = new Map<string, Parts>();
    let parts = NOTHING;
    const symbols = new Set([
      ...this.#parts.keys(),
      ...value.keys(),
      ...this.#startValue.keys(),
    ]);
    for (const symbol of [...symbols].sort()) {
      const flows = this.#parts.get(symbol) ?? NOTHING;
      const held = sub(
        value.get(symbol) ?? ZERO,
        this.#startValue.get(symbol) ?? ZERO,
      );
      const own = { ...flows, price: add(flows.price, held) };
      bySymbol.set(symbol, own);
      parts = {
        price: add(parts.price, own.price),
        spread: add(parts.spread, own.spread),
        impact: add(parts.impact, own.impact),
        fee: add(parts.fee, own.fee),
        funding: add(parts.funding, own.funding),
      };
    }
    const change = sub(to.equity, from.equity);
    let explained = add(this.#transfers, this.#adopted);
    for (const part of Object.values(parts)) explained = add(explained, part);
    return {
      from,
      to,
      change,
      parts,
      bySymbol,
      transfers: this.#transfers,
      adopted: this.#adopted,
      unexplained: sub(change, explained),
      traded: this.#traded,
      fills: this.#fills,
      later: 0,
      ...this.#curve.read(),
    };
  }
}

export async function readLedger(
  journal: Journal,
  stream: string,
  options: { readonly from?: number } = {},
): Promise<Ledger> {
  const ledger = new Ledger(options);
  for await (const record of journal.read({ stream })) {
    ledger.apply(decodeEvent(record));
  }
  return ledger;
}
