import type { Decision, Obligation, RateLimit } from "../policy/index.ts";
import type { Charge } from "./events.ts";
import type { Problem } from "./types.ts";

const DAY_MS = 86_400_000;
// Names of principals and sessions come from outside, and each rule has a
// count of its own for each of them.
const MAX_KEYS = 10_000;

const NOTHING: Held = new Map();

type Caller = { readonly principal: string; readonly session: string };

// What an order that is written down has taken already, and when. One for each
// key.
export type Held = ReadonlyMap<
  string,
  { readonly charge: Charge; readonly t: number }
>;

export type Quota = {
  // What is to be taken for it on top of what it holds.
  readonly charges: readonly Charge[];
  readonly problems: readonly Problem[];
};

// What the limits and budgets of a policy have been used for. A budget lasts
// one UTC day and belongs to a principal. It is charged for what was asked
// for, when the policy lets it through, and is not given back when the gate
// says no: an agent that keeps asking uses up its day.
export class ChargeBook {
  readonly #times = new Map<string, number[]>();
  readonly #budgets = new Map<string, { day: number; used: number }>();

  // What the call would take, and what stands in its way. Nothing is taken.
  // What it holds does not stand in its way, for as long as the window or the
  // day lasts in which it was taken. After that it has to be taken again.
  quote(
    decision: Decision,
    tool: string,
    caller: Caller,
    now: number,
    held: Held = NOTHING,
  ): Quota {
    const charges: Charge[] = [];
    const problems: Problem[] = [];
    for (const obligation of decision.obligations) {
      const item = this.#quoteOne(obligation, tool, caller, now, held);
      if (item === undefined) continue;
      if ("check" in item) problems.push(item);
      else charges.push(item);
    }
    return { charges, problems };
  }

  take(charges: readonly Charge[], now: number): void {
    for (const { kind, key, amount } of charges) {
      if (kind === "limit") {
        const times = this.#times.get(key) ?? [];
        times.push(now);
        // To the end of the map, so that a flood of new sessions does not push
        // out the count of somebody who is busy.
        this.#times.delete(key);
        this.#times.set(key, times);
        evict(this.#times);
      } else {
        const used = this.#used(key, now) + amount;
        this.#budgets.delete(key);
        this.#budgets.set(key, { day: dayOf(now), used });
        evict(this.#budgets);
      }
    }
  }

  #quoteOne(
    obligation: Obligation,
    tool: string,
    caller: Caller,
    now: number,
    held: Held,
  ): Charge | Problem | undefined {
    switch (obligation.kind) {
      case "log":
        // Everything is in the journal already.
        return undefined;
      case "limit": {
        const { limit, rule } = obligation;
        const key = `${rule}/${limit.count}/${limit.windowMs}/${scopeOf(limit, tool, caller)}`;
        const times = (this.#times.get(key) ?? []).filter(
          (t) => t > now - limit.windowMs,
        );
        this.#times.set(key, times);
        const own = held.get(key);
        if (own && own.t > now - limit.windowMs) return undefined;
        if (times.length < limit.count) {
          return { kind: "limit", key, amount: 1 };
        }
        return {
          check: "policy-limit",
          detail: `rule ${rule}: calls in ${limit.windowMs} ms by ${limit.per}`,
          observed: String(times.length + 1),
          limit: String(limit.count),
        };
      }
      case "budget": {
        const { name, amount, max, rule } = obligation;
        const key = `${name}/${caller.principal}`;
        const own = held.get(key);
        const has = own && dayOf(own.t) === dayOf(now) ? own.charge.amount : 0;
        // The amount can have moved with the mark. It is not given back when
        // it is less.
        const more = Math.max(0, amount - has);
        const after = this.#used(key, now) + more;
        if (amount >= 0 && after <= max) {
          if (more === 0 && has > 0) return undefined;
          return { kind: "budget", key, amount: more };
        }
        return {
          check: "policy-budget",
          detail: `rule ${rule}: budget ${name} of this UTC day, with this call`,
          observed: String(after),
          limit: String(max),
        };
      }
      default:
        // A policy that asks for something nobody does here is not obeyed by
        // passing over it.
        return {
          check: "policy",
          detail: `the desk cannot do what the policy asks for: ${obligation.kind}`,
        };
    }
  }

  #used(key: string, now: number): number {
    const budget = this.#budgets.get(key);
    return budget?.day === dayOf(now) ? budget.used : 0;
  }
}

// Adds what was taken at t to what an order holds.
export function hold(held: Held, charges: readonly Charge[], t: number): Held {
  const next = new Map(held);
  for (const charge of charges) {
    const before = next.get(charge.key);
    const isSameDay = before && dayOf(before.t) === dayOf(t);
    const has =
      charge.kind === "budget" && isSameDay ? before.charge.amount : 0;
    next.set(charge.key, {
      charge: { ...charge, amount: has + charge.amount },
      t,
    });
  }
  return next;
}

function dayOf(t: number): number {
  return Math.floor(t / DAY_MS);
}

function scopeOf(limit: RateLimit, tool: string, caller: Caller): string {
  switch (limit.per) {
    case "session":
      return `session ${caller.principal} ${caller.session}`;
    case "principal":
      return `principal ${caller.principal}`;
    case "tool":
      return `tool ${tool}`;
    case "global":
      return "global";
  }
}

// The key that was made first.
function evict(map: Map<string, unknown>): void {
  if (map.size <= MAX_KEYS) return;
  const [oldest] = map.keys();
  if (oldest !== undefined) map.delete(oldest);
}
