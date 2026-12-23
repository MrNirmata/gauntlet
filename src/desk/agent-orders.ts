import { type Fixed, sub, ZERO } from "../base/fixed.ts";
import type { OrderRequest } from "../venue/index.ts";
import { type Held, hold } from "./charges.ts";
import type { DeskEvent } from "./events.ts";
import { NEVER_SEEN } from "./gate-stream.ts";
import type { PolicyAnswer, Problem } from "./types.ts";

export type Known = {
  readonly order: OrderRequest;
  readonly problems: readonly Problem[];
  // unsent: written down, and the gate never got it. The process stopped, or
  // something changed while it was written.
  readonly state: "sending" | "unsent" | "refused" | "unanswered" | "answered";
  // What let it through last, and what it has taken from limits and budgets.
  readonly policy: PolicyAnswer | undefined;
  readonly held: Held;
  readonly status?: string;
  // Once it has ended.
  readonly filled?: Fixed;
};

// As many finished orders as the gate and the venue remember. An id that is
// older is still turned down by its key in the journal.
const MAX_KNOWN = 50_000;

// What became of the orders of agents, put together from the events of the
// desk and from what the gate says about their end.
export class AgentOrders {
  readonly #known = new Map<string, Known>();
  // The order on its way, when the gate knew its end before it answered.
  #early:
    | { readonly id: string; readonly ending: string; readonly filled: Fixed }
    | undefined;

  get(id: string): Known | undefined {
    return this.#known.get(id);
  }

  entries(): IterableIterator<[string, Known]> {
    return this.#known.entries();
  }

  apply(event: DeskEvent): void {
    if (event.type === "order" && event.source.kind === "agent") {
      this.#remember(event.order.clientId, {
        order: event.order,
        problems: [],
        state: "sending",
        policy: event.policy,
        held: hold(new Map(), event.charges ?? [], event.t),
      });
      return;
    }
    if (event.type === "admitted") {
      const known = this.#known.get(event.clientId);
      if (known === undefined) return;
      const held = hold(known.held, event.charges, event.t);
      const { policy } = event;
      this.#remember(event.clientId, {
        ...known,
        state: "sending",
        policy,
        held,
      });
      return;
    }
    if (event.type === "refused" && event.clientId !== undefined) {
      const id = `agent/${event.principal}/${event.clientId}`;
      const known = this.#known.get(id);
      // Turned down between the record of the order and the gate.
      if (known?.state === "sending") {
        this.#remember(id, { ...known, state: "unsent" });
      }
      return;
    }
    if (event.type !== "answer") return;
    const known = this.#known.get(event.clientId);
    if (known === undefined) return;
    const { approved, problems, note } = event;
    const early = this.#early?.id === event.clientId ? this.#early : undefined;
    const status = event.status ?? early?.ending;
    this.#early = undefined;
    const state =
      note === NEVER_SEEN
        ? "unsent"
        : !approved || status === "rejected"
          ? "refused"
          : status === undefined
            ? "unanswered"
            : "answered";
    this.#remember(event.clientId, {
      ...known,
      problems,
      state,
      ...(status === undefined ? {} : { status }),
      ...(early === undefined ? {} : { filled: early.filled }),
    });
  }

  #remember(id: string, known: Known): void {
    this.#known.set(id, known);
    if (this.#known.size <= MAX_KNOWN) return;
    for (const [oldest, { state }] of this.#known) {
      if (state !== "answered" && state !== "refused") continue;
      this.#known.delete(oldest);
      return;
    }
  }

  // By the stream of the gate, which has it in writing.
  end(id: string, ending: string, filled = ZERO): void {
    const known = this.#known.get(id);
    if (known?.state === "sending") this.#early = { id, ending, filled };
    if (known?.state !== "unanswered" && known?.state !== "answered") return;
    this.#remember(id, { ...known, state: "answered", status: ending, filled });
  }

  // What an order had filled when it ended, as a restart reads it.
  fill(id: string, filled: Fixed): void {
    const known = this.#known.get(id);
    if (known) this.#remember(id, { ...known, filled });
  }
}

export function sameOrder(a: OrderRequest, b: OrderRequest): boolean {
  return (
    a.symbol === b.symbol &&
    a.side === b.side &&
    sub(a.size, b.size) === ZERO &&
    sub(a.price, b.price) === ZERO &&
    a.tif === b.tif &&
    a.reduceOnly === b.reduceOnly
  );
}
