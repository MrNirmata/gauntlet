import { canonicalJson, type Json } from "../base/json.ts";
import type { Decision, Obligation } from "../policy/types.ts";
import type { StoredCharges } from "./events.ts";

// What the calls of one run have used up of the rate limits and budgets of the
// policy, with those of its child runs that have ended. It is part of the
// run's state, so a restart does not refill it.
export type Charges = {
  // Times of the calls that still count, by rule.
  readonly limits: ReadonlyMap<string, readonly number[]>;
  readonly budgets: ReadonlyMap<string, number>;
};

export const NO_CHARGES: Charges = { limits: new Map(), budgets: new Map() };

// A policy limits a session, and that is a whole tree of runs. Each run counts
// its own, and they are put together to decide on a call.
export function sumCharges(all: readonly Charges[]): Charges {
  const limits = new Map<string, readonly number[]>();
  const budgets = new Map<string, number>();
  for (const charges of all) {
    for (const [key, times] of charges.limits) {
      limits.set(key, [...(limits.get(key) ?? []), ...times]);
    }
    for (const [name, amount] of charges.budgets) {
      budgets.set(name, (budgets.get(name) ?? 0) + amount);
    }
  }
  return { limits, budgets };
}

export function storeCharges({ limits, budgets }: Charges): StoredCharges {
  return {
    limits: [...limits].map(([key, times]) => ({ key, times })),
    budgets: [...budgets].map(([name, amount]) => ({ name, amount })),
  };
}

export function readCharges({ limits, budgets }: StoredCharges): Charges {
  return {
    limits: new Map(limits.map(({ key, times }) => [key, times])),
    budgets: new Map(budgets.map(({ name, amount }) => [name, amount])),
  };
}

// What one call has paid. A call is decided on again after a restart, and pays
// only for what the new decision adds.
export type Paid = {
  readonly limits: ReadonlySet<string>;
  readonly budgets: ReadonlyMap<string, number>;
};

export const NOTHING_PAID: Paid = { limits: new Set(), budgets: new Map() };

type Limit = Extract<Obligation, { kind: "limit" }>;
type Budget = Extract<Obligation, { kind: "budget" }>;

function limitKey({ rule, limit }: Limit): string {
  return `${limit.count}/${limit.windowMs}/${rule}`;
}

function live(charges: Charges, item: Limit, now: number): readonly number[] {
  const times = charges.limits.get(limitKey(item)) ?? [];
  return times.filter((time) => time > now - item.limit.windowMs);
}

// Two charges to one budget are one, with the larger amount and the smaller
// maximum. The policy language says the same.
function budgetsOf(obligations: readonly Obligation[]): Map<string, Budget> {
  const budgets = new Map<string, Budget>();
  for (const item of obligations) {
    if (item.kind !== "budget") continue;
    const other = budgets.get(item.name);
    budgets.set(item.name, {
      ...item,
      amount: Math.max(item.amount, other?.amount ?? 0),
      max: Math.min(item.max, other?.max ?? Number.POSITIVE_INFINITY),
    });
  }
  return budgets;
}

function owed(item: Budget, paid: Paid): number {
  return Math.max(0, item.amount - (paid.budgets.get(item.name) ?? 0));
}

// Why the call cannot be made now, or undefined when it can.
export function checkCharges(
  charges: Charges,
  paid: Paid,
  obligations: readonly Obligation[],
  now: number,
): string | undefined {
  for (const item of obligations) {
    if (item.kind !== "limit") continue;
    // A tree of runs knows its own calls. A limit over all runs of a principal
    // needs a count that every run shares, and there is none here.
    if (item.limit.per !== "session") {
      return `rule ${item.rule} limits calls per ${item.limit.per}, and a run can only count its session`;
    }
    if (paid.limits.has(limitKey(item))) continue;
    if (live(charges, item, now).length >= item.limit.count) {
      return `rule ${item.rule} allows ${item.limit.count} calls in ${item.limit.windowMs}ms`;
    }
  }
  // A budget that shrank is checked even when nothing more is owed.
  for (const item of budgetsOf(obligations).values()) {
    const used = charges.budgets.get(item.name) ?? 0;
    const more = owed(item, paid);
    if (used + more > item.max) {
      return `budget ${item.name} has ${Math.max(0, item.max - used)} of ${item.max} left, and the call takes ${more}`;
    }
  }
  return undefined;
}

export function addCharges(
  charges: Charges,
  paid: Paid,
  obligations: readonly Obligation[],
  now: number,
): { readonly charges: Charges; readonly paid: Paid } {
  const limits = new Map(charges.limits);
  const budgets = new Map(charges.budgets);
  const paidLimits = new Set(paid.limits);
  const paidBudgets = new Map(paid.budgets);
  for (const item of obligations) {
    if (item.kind !== "limit") continue;
    const key = limitKey(item);
    if (paidLimits.has(key)) continue;
    limits.set(key, [...live(charges, item, now), now]);
    paidLimits.add(key);
  }
  for (const item of budgetsOf(obligations).values()) {
    const more = owed(item, paid);
    budgets.set(item.name, (budgets.get(item.name) ?? 0) + more);
    paidBudgets.set(item.name, (paidBudgets.get(item.name) ?? 0) + more);
  }
  return {
    charges: { limits, budgets },
    paid: { limits: paidLimits, budgets: paidBudgets },
  };
}

// A person said yes to a call under one decision, and the policy now makes
// another. The call has to keep to both.
export function bothDecisions(before: Decision, now: Decision): Decision {
  const known = new Set<string>();
  const obligations = [...now.obligations, ...before.obligations].filter(
    (item) => {
      const text = canonicalJson(item as Json);
      return known.size < known.add(text).size;
    },
  );
  return { ...now, obligations };
}

export function sameDecision(a: Decision, b: Decision): boolean {
  return canonicalJson(a as Json) === canonicalJson(b as Json);
}
