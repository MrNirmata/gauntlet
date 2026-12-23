import { type Fixed, formatFixed } from "../base/fixed.ts";
import type { Venue } from "../venue/types.ts";
import { floorOf, MAX_VENUE_ERRORS, type RiskConfig } from "./config.ts";
import { dayLoss, drawdown, type EquityCurve, utcDay } from "./equity.ts";
import type { KillCause } from "./events.ts";
import {
  CONSEQUENCES,
  type Difference,
  describeDifference,
} from "./reconcile.ts";
import { tryRead } from "./sources.ts";

export type Cause = { readonly cause: KillCause; readonly detail: string };

// Remembers since when something is wrong, and says when it has been wrong for
// too long. It decides nothing about an order.
export class Watch {
  #differences: readonly Difference[] = [];
  // Undefined or absent while there is nothing wrong.
  #differentSince: number | undefined;
  #unreadableSince: number | undefined;
  // Since the time of the last price that was used, or since the first look
  // that found none.
  readonly #darkSince = new Map<string, number>();
  #errors: number[] = [];

  get differences(): readonly Difference[] {
    return this.#differences;
  }

  compared(differences: readonly Difference[], now: number): void {
    this.#differences = differences;
    this.#differentSince =
      differences.length === 0 ? undefined : (this.#differentSince ?? now);
  }

  accountRead(): void {
    this.#unreadableSince = undefined;
  }

  accountUnreadable(now: number): void {
    this.#unreadableSince ??= now;
  }

  venueFailed(now: number): void {
    if (this.#errors.length < MAX_VENUE_ERRORS) this.#errors.push(now);
  }

  // Looks at the prices of everything that is held or can fill.
  prices(
    venue: Venue,
    held: ReadonlySet<string>,
    maxAgeMs: number,
    now: number,
  ): void {
    for (const symbol of [...this.#darkSince.keys()]) {
      if (!held.has(symbol)) this.#darkSince.delete(symbol);
    }
    for (const symbol of held) {
      const t = tryRead(() => venue.book(symbol))?.t;
      const mark = tryRead(() => venue.markPrice(symbol));
      const priced = mark !== undefined && Number.isFinite(t) ? t : undefined;
      if (priced !== undefined && Math.abs(now - priced) <= maxAgeMs) {
        this.#darkSince.delete(symbol);
        continue;
      }
      // A price from the future is no fresher than an old one. And a feed
      // that is always late moves its time forward, so only the first counts.
      const since = this.#darkSince.get(symbol) ?? now;
      this.#darkSince.set(symbol, Math.min(since, priced ?? now));
    }
  }

  // Everything that holds the kill switch down at this moment. The same list
  // engages it and refuses the release.
  causes(
    config: RiskConfig,
    curve: EquityCurve,
    exposed: boolean,
    now: number,
  ): readonly Cause[] {
    const { settings } = config;
    const causes = [...lossCauses(config, curve, now)];
    const urgent = this.#differences.find(
      (item) => CONSEQUENCES[item.kind] === "engage",
    );
    const lasting =
      this.#differentSince !== undefined &&
      now - this.#differentSince >= settings.reconcileGraceMs
        ? this.#differences[0]
        : undefined;
    const difference = urgent ?? lasting;
    if (difference !== undefined) {
      causes.push({
        cause: "reconciliation",
        detail: describeDifference(difference),
      });
    }
    const unreadable = now - (this.#unreadableSince ?? now);
    if (exposed && unreadable >= settings.staleKillMs) {
      causes.push({
        cause: "stale-data",
        detail: `the account cannot be read for ${unreadable} ms`,
      });
    }
    for (const [symbol, since] of this.#darkSince) {
      if (now - since < settings.staleKillMs) continue;
      causes.push({
        cause: "stale-data",
        detail: `no fresh price of ${symbol} for ${now - since} ms`,
      });
    }
    this.#errors = this.#errors.filter(
      (t) => t > now - settings.venueErrorWindowMs,
    );
    if (this.#errors.length >= settings.maxVenueErrors) {
      causes.push({
        cause: "venue-errors",
        detail: `${this.#errors.length} venue calls failed in ${settings.venueErrorWindowMs} ms`,
      });
    }
    return causes;
  }
}

// Also asked by the command line, which has the curve from the journal and no
// venue.
export function lossCauses(
  { limits }: RiskConfig,
  { peak, equity, dayStart, day }: EquityCurve,
  now: number,
): readonly Cause[] {
  const causes: Cause[] = [];
  const fall: Fixed = drawdown(peak, equity);
  if (fall >= floorOf(limits.maxDrawdown)) {
    causes.push({
      cause: "drawdown",
      detail: `equity ${formatFixed(equity)} is ${formatFixed(fall)} below its peak ${formatFixed(peak)}, the limit is ${limits.maxDrawdown}`,
    });
  }
  const loss = dayLoss(dayStart, equity);
  // A new day starts with a new allowance.
  if (loss >= limits.maxDailyLoss && utcDay(now) <= day) {
    causes.push({
      cause: "daily-loss",
      detail: `${formatFixed(loss)} lost since 00:00 UTC, the limit is ${formatFixed(limits.maxDailyLoss)}`,
    });
  }
  return causes;
}
