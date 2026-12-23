import type { Fixed } from "../base/fixed.ts";
import type { Side } from "../market/types.ts";
import type { Order } from "./trader.ts";
import type { OrderRequest } from "./types.ts";

type Trigger = NonNullable<OrderRequest["trigger"]>;

// A buy stop and a sell take-profit wait for the mark to rise, the other two
// for it to fall.
function waitsForRise(side: Side, kind: Trigger["kind"]): boolean {
  return (side === "buy") === (kind === "stop");
}

export function isTriggered(
  side: Side,
  trigger: Trigger,
  mark: Fixed,
): boolean {
  return waitsForRise(side, trigger.kind)
    ? mark >= trigger.price
    : mark <= trigger.price;
}

function triggerOf(order: Order): Trigger {
  return order.request.trigger as Trigger;
}

// Orders that wait for the mark price. Each list has the order that fires
// first at its end, so a mark update that fires nothing costs two
// comparisons.
export class TriggerList {
  readonly #rise: Order[] = [];
  readonly #fall: Order[] = [];

  add(order: Order): void {
    const list = this.#listOf(order);
    list.splice(this.#indexOf(list, order), 0, order);
  }

  remove(order: Order): void {
    const list = this.#listOf(order);
    const index = this.#indexOf(list, order);
    if (list[index] === order) list.splice(index, 1);
  }

  // The next order that the mark sets off, taken out of the list.
  take(mark: Fixed): Order | undefined {
    for (const list of [this.#rise, this.#fall]) {
      const next = list.at(-1);
      if (next && isTriggered(next.side, triggerOf(next), mark)) {
        list.pop();
        return next;
      }
    }
    return undefined;
  }

  #listOf(order: Order): Order[] {
    return waitsForRise(order.side, triggerOf(order).kind)
      ? this.#rise
      : this.#fall;
  }

  // The index of the order, or where it belongs. Of two orders at one price
  // the older fires first.
  #indexOf(list: readonly Order[], order: Order): number {
    const price = triggerOf(order).price;
    const rise = list === this.#rise;
    let low = 0;
    let high = list.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const other = list[middle] as Order;
      const at = triggerOf(other).price;
      const later =
        at === price ? other.id > order.id : rise ? at > price : at < price;
      if (later) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}
