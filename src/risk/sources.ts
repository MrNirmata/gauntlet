import { GauntletError } from "../base/errors.ts";
import { abs, type Fixed, mul, sub, ZERO } from "../base/fixed.ts";
import type { BookLevel } from "../market/types.ts";
import type { AccountState, OrderState, Venue } from "../venue/types.ts";
import { floorOf, type RiskConfig } from "./config.ts";
import { orderCost, orderValue } from "./exposure.ts";
import type { FillBook } from "./fill-book.ts";
import type { Inputs, SymbolInputs } from "./inputs.ts";
import { type OrderCopy, sameOrder } from "./order.ts";
import type { OpenOrder, OrderTable } from "./order-table.ts";
import { type Difference, describeDifference } from "./reconcile.ts";
import type { RiskState } from "./state.ts";

// What the venue was seen to hold in one turn.
export type Sight = {
  readonly account: AccountState;
  readonly venueOpen: readonly OrderState[];
};

// Undefined when the venue throws. The check that needs the value fails.
export function tryRead<T>(read: () => T | undefined): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

// The orders that were approved here, and any other that the venue has open:
// it takes up the account whoever sent it.
export function openOrders(
  orders: OrderTable,
  sight: Sight | undefined,
): readonly OpenOrder[] {
  const strangers = (sight?.venueOpen ?? [])
    .filter(({ request }) => orders.get(request.clientId) === undefined)
    .map(
      ({ request, filled }): OpenOrder => ({
        order: request,
        size: sub(request.size, filled),
        inFlight: false,
      }),
    );
  return [...orders.open(), ...strangers];
}

export type Situation = {
  readonly venue: Venue;
  readonly config: RiskConfig;
  readonly state: RiskState;
  readonly differences: readonly Difference[];
  // Undefined when the account could not be read.
  readonly sight: Sight | undefined;
  readonly copy: OrderCopy | undefined;
  readonly origin: Inputs["origin"];
  readonly now: number;
};

// Everything a decision will be made from, read in one turn.
export function gatherInputs(situation: Situation): Inputs {
  const { venue, config, state, sight, copy, origin, now } = situation;
  const { fills, curve, orders, kill, history } = state;
  if (fills === undefined || curve === undefined) {
    throw new GauntletError("internal", "there are no books yet");
  }
  const duplicate = copy && duplicateOf(copy, orders, venue);
  const wanted = copy?.order.symbol || undefined;
  return {
    now,
    origin,
    ...(copy?.problem === undefined ? {} : { problem: copy.problem }),
    ...(kill === undefined ? {} : { killed: kill.reason }),
    ...(duplicate === undefined ? {} : { duplicate }),
    ...gatherSymbols(venue, config, fills, orders, sight, wanted),
    ...(sight === undefined
      ? {}
      : {
          account: {
            t: sight.account.t,
            // Not the venue's word: the lower one when the two books differ.
            equity: curve.equity,
            maintenance: sight.account.maintenanceMargin,
          },
        }),
    recentOrders: state.recentOrders(now),
    peak: curve.peak,
    dayStart: curve.dayStart,
    differences: situation.differences.map(describeDifference),
    ...(history === undefined ? {} : { history: history.digest }),
  };
}

function duplicateOf(
  { order }: OrderCopy,
  orders: OrderTable,
  venue: Venue,
): string | undefined {
  const { clientId } = order;
  if (clientId === "") return undefined;
  const tracked = orders.get(clientId);
  if (tracked) {
    return sameOrder(tracked.order, order)
      ? `this order was approved before and is ${tracked.phase}`
      : "another order was approved under this client id";
  }
  const ending = orders.ending(clientId);
  if (ending) return `an order with this client id is ${ending}`;
  // A venue that cannot be asked has no readable account either, and the
  // order fails there.
  return tryRead(() => venue.order(clientId))
    ? "the venue has an order with this client id"
    : undefined;
}

function gatherSymbols(
  venue: Venue,
  config: RiskConfig,
  fills: FillBook,
  orders: OrderTable,
  sight: Sight | undefined,
  wanted: string | undefined,
): Pick<Inputs, "symbols" | "openOrders" | "openCost"> {
  const open = openOrders(orders, sight);
  const symbols = new Set([
    ...(wanted === undefined ? [] : [wanted]),
    ...(sight?.account.positions ?? []).map((position) => position.symbol),
    ...fills.symbols,
    ...open.map((item) => item.order.symbol),
  ]);
  const instruments = tryRead(() => venue.instruments()) ?? [];
  let openCost = ZERO;
  const rows = [...symbols].map((symbol): SymbolInputs => {
    const listed = instruments.find((item) => item.symbol === symbol);
    const mark = listed && tryRead(() => venue.markPrice(symbol));
    const book = listed && tryRead(() => venue.book(symbol));
    const position = sight?.account.positions.find(
      (item) => item.symbol === symbol,
    );
    const total = {
      buySize: ZERO,
      sellSize: ZERO,
      buyValue: ZERO,
      sellValue: ZERO,
      buyInFlight: ZERO,
      sellInFlight: ZERO,
    };
    const plus = (key: keyof typeof total, amount: Fixed): void => {
      total[key] = (total[key] + amount) as Fixed;
    };
    for (const { order, size, inFlight } of open) {
      if (order.symbol !== symbol) continue;
      // Without a mark no check gets far enough to use these.
      const at = mark ?? order.price;
      plus(`${order.side}Size`, size);
      plus(`${order.side}Value`, orderValue(order, size, at));
      if (inFlight) plus(`${order.side}InFlight`, size);
      openCost = (openCost +
        orderCost(order, size, at, config.settings.feeRate)) as Fixed;
    }
    const [bid] = book?.bids ?? [];
    const [ask] = book?.asks ?? [];
    return {
      symbol,
      ...(listed === undefined
        ? {}
        : {
            instrument: {
              sizeDecimals: listed.sizeDecimals,
              maxLeverage: listed.maxLeverage,
              minNotional: listed.minNotional,
            },
          }),
      ...(mark === undefined ? {} : { mark }),
      ...(book === undefined || mark === undefined
        ? {}
        : {
            book: {
              t: book.t,
              ...(bid === undefined ? {} : { bid: bid.price }),
              ...(ask === undefined ? {} : { ask: ask.price }),
              bidDepth: depth(book.bids, mark, config.limits.priceCollar),
              askDepth: depth(book.asks, mark, config.limits.priceCollar),
            },
          }),
      ...(sight === undefined ? {} : { position: position?.size ?? ZERO }),
      booked: fills.position(symbol),
      ...(position?.liquidationPrice === undefined
        ? {}
        : { liquidationPrice: position.liquidationPrice }),
      ...total,
    };
  });
  return { symbols: rows, openOrders: open.length, openCost };
}

// Size that an order inside the collar could trade with. A huge level far
// from the mark is an invitation to a huge order.
function depth(
  levels: readonly BookLevel[],
  mark: Fixed,
  collar: number,
): Fixed {
  const reach = mul(mark, floorOf(collar), "floor");
  let size = 0n;
  for (const level of levels) {
    if (level.size > 0n && abs(sub(level.price, mark)) <= reach) {
      size += level.size;
    }
  }
  return size as Fixed;
}
