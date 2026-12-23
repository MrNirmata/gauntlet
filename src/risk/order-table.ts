import { GauntletError } from "../base/errors.ts";
import { type Fixed, ZERO } from "../base/fixed.ts";
import type { OrderRequest, OrderState, Venue } from "../venue/types.ts";
import { sameOrder } from "./order.ts";

// reserved: approved, and on its way to the journal.
// sent: with the venue, and no answer yet.
// unknown: there was no answer. It may exist.
// known: the venue has shown it.
export type Phase = "reserved" | "sent" | "unknown" | "known";

export type Tracked = {
  readonly order: OrderRequest;
  phase: Phase;
  // When it was sent, or last seen missing.
  since: number;
  // What the venue says is filled, and what the fills heard add up to.
  filled: Fixed;
  heard: Fixed;
  // Nothing of it is open any more.
  over: boolean;
  // The venue has another order under this id.
  altered: boolean;
};

// absent: given up. The venue never showed it.
// withheld: approved and never sent.
export type Ending =
  | "filled"
  | "cancelled"
  | "rejected"
  | "absent"
  | "withheld";

export type OrderEnd = {
  readonly clientId: string;
  readonly ending: Ending;
  readonly filled: Fixed;
};

export type OpenOrder = {
  readonly order: OrderRequest;
  readonly size: Fixed;
  // The venue has not confirmed it.
  readonly inFlight: boolean;
};

// As many finished orders as the exchange remembers. An id older than that is
// new to both.
const MAX_REMEMBERED = 50_000;
// Approved orders hold a place here until they are over. The limit on open
// orders is far below this, and this one holds without it.
const MAX_TRACKED = 10_000;

// Every order this layer approved. The place in the table is the reservation:
// an order takes up its whole size from the moment it is approved, in the
// same turn, and until the venue shows that it does not.
export class OrderTable {
  readonly #tracked = new Map<string, Tracked>();
  readonly #finished = new Map<string, Ending>();

  reserve(order: OrderRequest, now: number, phase: Phase = "reserved"): void {
    if (this.#tracked.size >= MAX_TRACKED) {
      throw new GauntletError("limit-exceeded", "too many orders at once");
    }
    this.#tracked.set(order.clientId, {
      order,
      phase,
      since: now,
      filled: ZERO,
      heard: ZERO,
      over: false,
      altered: false,
    });
  }

  get(clientId: string): Tracked | undefined {
    return this.#tracked.get(clientId);
  }

  ending(clientId: string): Ending | undefined {
    return this.#finished.get(clientId);
  }

  get all(): readonly Tracked[] {
    return [...this.#tracked.values()];
  }

  finish(clientId: string, ending: Ending): void {
    this.#tracked.delete(clientId);
    this.#finished.delete(clientId);
    this.#finished.set(clientId, ending);
    if (this.#finished.size <= MAX_REMEMBERED) return;
    for (const oldest of this.#finished.keys()) {
      this.#finished.delete(oldest);
      break;
    }
  }

  // False when no order here can have made this fill.
  hear(clientId: string, size: Fixed): boolean {
    const tracked = this.#tracked.get(clientId);
    if (tracked === undefined) return false;
    tracked.heard = (tracked.heard + size) as Fixed;
    return true;
  }

  // After a restart nobody knows which of them were sent.
  doubtAll(now: number): void {
    for (const tracked of this.#tracked.values()) {
      tracked.phase = "unknown";
      tracked.since = now;
    }
  }

  // Asks the venue about every order and returns those that ended, which the
  // caller records and passes to finish. Runs in the same turn as the read of
  // the account, so a fill is either in the position or still in the open
  // size, and never in neither.
  refresh(
    venue: Pick<Venue, "order">,
    now: number,
    settleMs: number,
  ): readonly OrderEnd[] {
    const ended: OrderEnd[] = [];
    for (const [clientId, tracked] of [...this.#tracked]) {
      const state = venue.order(clientId);
      if (state === undefined) {
        if (tracked.phase === "known") {
          tracked.phase = "unknown";
          tracked.since = now;
        }
        if (tracked.phase !== "unknown" || now - tracked.since < settleMs) {
          continue;
        }
        ended.push({ clientId, ending: "absent", filled: ZERO });
        continue;
      }
      if (tracked.phase !== "known") tracked.phase = "known";
      const ending = this.#see(tracked, state);
      if (ending === undefined) continue;
      ended.push({ clientId, ending, filled: tracked.filled });
    }
    return ended;
  }

  // An order whose fills have not all been heard stays, without open size, so
  // that the missing ones have a name.
  #see(tracked: Tracked, state: OrderState): Ending | undefined {
    tracked.altered = !sameOrder(tracked.order, state.request);
    tracked.filled = state.filled;
    tracked.over =
      state.status !== "open" && state.status !== "pending-trigger";
    if (!tracked.over || tracked.altered || tracked.heard !== tracked.filled) {
      return undefined;
    }
    return state.status as Ending;
  }

  // What can still fill.
  open(): readonly OpenOrder[] {
    const open: OpenOrder[] = [];
    for (const { order, phase, over, filled } of this.#tracked.values()) {
      if (over) continue;
      const size = (order.size - filled) as Fixed;
      if (size > 0n) open.push({ order, size, inFlight: phase !== "known" });
    }
    return open;
  }
}
