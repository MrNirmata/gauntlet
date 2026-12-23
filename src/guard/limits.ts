import type { Clock } from "../base/clock.ts";
import {
  add,
  type Fixed,
  formatFixed,
  fromFloat,
  max,
  sub,
  ZERO,
} from "../base/fixed.ts";
import type { Obligation } from "../policy/types.ts";
import type { BudgetCharge, Charges, LimitCharge } from "./types.ts";

export type Caller = {
  readonly session: string;
  readonly principal: string;
  // server/tool, since two servers can each have a search.
  readonly tool: string;
};

export type Refusal = { readonly rule: string; readonly reason: string };

type Slot = {
  readonly windowMs: number;
  // When the calls were made, oldest first.
  readonly times: number[];
};

export const DAY = 86_400_000;
// Sessions and principals come from clients. Past this many counters that are
// still counting, a call that needs a new one is refused.
const MAX_COUNTERS = 10_000;
const MAX_CALLS_KEPT = 1_000_000;

// Counts calls and amounts. It is filled again from the journal when the
// gateway starts, and every charge is in the journal before the call goes
// out, so a restart gives nothing back.
export class LimitBook {
  readonly #clock: Clock;
  readonly #slots = new Map<string, Slot>();
  readonly #budgets = new Map<string, Fixed>();
  #day = -1;
  #kept = 0;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  // Takes a place in every limit and the amount from every budget, or nothing
  // at all. No await in it, so two calls cannot both take the last place.
  charge(
    caller: Caller,
    obligations: readonly Obligation[],
  ): { readonly charges: Charges } | { readonly refused: Refusal } {
    const now = this.#clock.now();
    this.#turn(now);
    const limits: LimitCharge[] = [];
    const budgets: BudgetCharge[] = [];
    for (const item of obligations) {
      if (item.kind === "limit") {
        const { count, windowMs, per } = item.limit;
        const charge = {
          rule: item.rule,
          per,
          scope: scopeOf(per, caller),
          windowMs,
        };
        const slot = this.#slots.get(slotKey(charge));
        if (slot) this.#drop(slot, now);
        const used = slot?.times.length ?? 0;
        if (used >= count) {
          const wait =
            ((slot?.times[used - count] ?? now) + windowMs - now) / 1000;
          return refuse(
            item.rule,
            `${count} calls per ${seconds(windowMs)} by ${per} are used up. The next is free in ${Math.max(1, Math.ceil(wait))} s`,
          );
        }
        if (
          (!slot && !this.#room(now)) ||
          this.#kept + limits.length >= MAX_CALLS_KEPT
        ) {
          return refuse(item.rule, "too many sessions are being counted");
        }
        limits.push(charge);
      } else if (item.kind === "budget") {
        const charge = {
          name: item.name,
          principal: caller.principal,
          amount: item.amount,
        };
        const spent = this.#budgets.get(budgetKey(charge)) ?? ZERO;
        const most = units(item.max);
        const amount = units(item.amount);
        if (most === undefined || amount === undefined) {
          return refuse(item.rule, `the budget ${item.name} cannot count this`);
        }
        if (add(spent, amount) > most) {
          const left = formatFixed(max(ZERO, sub(most, spent)));
          return refuse(
            item.rule,
            `the budget ${item.name} has ${left} of ${formatFixed(most)} left today, and this call takes ${formatFixed(amount)}`,
          );
        }
        if (this.#budgets.size >= MAX_COUNTERS && spent === ZERO) {
          return refuse(item.rule, "too many budgets are being counted");
        }
        budgets.push(charge);
      }
    }
    const charges = { limits, budgets };
    this.#apply(charges, now, 1);
    return { charges };
  }

  // For a call that certainly did not run. at is when it was charged: a budget
  // of yesterday is not given back today.
  refund(charges: Charges, at: number): void {
    this.#turn(this.#clock.now());
    this.#apply(charges, at, -1);
  }

  // From the journal.
  restore(charges: Charges, at: number): void {
    const now = this.#clock.now();
    this.#turn(now);
    const limits = charges.limits.filter((item) => at + item.windowMs > now);
    this.#apply({ limits, budgets: charges.budgets }, at, 1);
  }

  #apply(charges: Charges, at: number, sign: 1 | -1): void {
    for (const charge of charges.limits) {
      const key = slotKey(charge);
      const slot = this.#slots.get(key) ?? {
        windowMs: charge.windowMs,
        times: [],
      };
      if (sign === 1) {
        slot.times.push(at);
        this.#kept += 1;
        this.#slots.set(key, slot);
      } else {
        const index = slot.times.lastIndexOf(at);
        if (index === -1) continue;
        slot.times.splice(index, 1);
        this.#kept -= 1;
      }
    }
    if (dayOf(at) !== this.#day) return;
    for (const charge of charges.budgets) {
      const key = budgetKey(charge);
      const spent = this.#budgets.get(key) ?? ZERO;
      const amount = units(charge.amount) ?? ZERO;
      const left = sign === 1 ? add(spent, amount) : sub(spent, amount);
      this.#budgets.set(key, max(ZERO, left));
    }
  }

  // A new day in UTC empties the budgets. A clock that was set back does not.
  #turn(now: number): void {
    const day = dayOf(now);
    if (day <= this.#day) return;
    this.#day = day;
    this.#budgets.clear();
  }

  #drop(slot: Slot, now: number): void {
    const edge = now - slot.windowMs;
    let old = 0;
    while (old < slot.times.length && (slot.times[old] as number) <= edge) {
      old += 1;
    }
    slot.times.splice(0, old);
    this.#kept -= old;
  }

  #room(now: number): boolean {
    if (this.#slots.size < MAX_COUNTERS) return true;
    for (const [key, slot] of this.#slots) {
      this.#drop(slot, now);
      if (slot.times.length === 0) this.#slots.delete(key);
    }
    return this.#slots.size < MAX_COUNTERS;
  }
}

function scopeOf(per: string, caller: Caller): string {
  switch (per) {
    case "session":
      return caller.session;
    case "principal":
      return caller.principal;
    case "tool":
      return caller.tool;
    default:
      return "";
  }
}

// The window is part of it: a rule that was changed starts to count anew.
function slotKey(charge: LimitCharge): string {
  return JSON.stringify([
    charge.rule,
    charge.per,
    charge.scope,
    charge.windowMs,
  ]);
}

function budgetKey(charge: { name: string; principal: string }): string {
  return JSON.stringify([charge.name, charge.principal]);
}

// Counted in decimals. Three times 0.1 is more than 0.3 for a float.
function units(amount: number): Fixed | undefined {
  try {
    return fromFloat(amount, "up");
  } catch {
    return undefined;
  }
}

export function dayOf(at: number): number {
  return Math.floor(at / DAY);
}

function refuse(rule: string, reason: string): { readonly refused: Refusal } {
  return { refused: { rule, reason: `rule ${rule}: ${reason}` } };
}

function seconds(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`;
}

// Charges that count for calls other than those of one session. Two gateways
// that do not know of each other would each allow the whole amount.
export function countsAcrossSessions(item: Obligation): boolean {
  if (item.kind === "budget") return true;
  return item.kind === "limit" && item.limit.per !== "session";
}
