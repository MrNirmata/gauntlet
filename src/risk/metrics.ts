import { type Fixed, toNumber } from "../base/fixed.ts";
import type { MetricRegistry } from "../base/metrics.ts";
import { drawdown } from "./equity.ts";
import type { KillCause } from "./events.ts";
import type { RiskState } from "./state.ts";
import type { RiskCheckId, RiskDecision, RiskFinding } from "./types.ts";

export type RiskMetrics = {
  decided(decision: RiskDecision): void;
  venueFailed(): void;
  engaged(cause: KillCause): void;
  // After each look at the account.
  observe(state: RiskState, findings: readonly RiskFinding[]): void;
};

export function riskMetrics(registry: MetricRegistry): RiskMetrics {
  const decisions = registry.counter({
    name: "gauntlet_risk_decisions_total",
    help: "Decisions on orders.",
    labels: ["approved"],
  });
  const refusals = registry.counter({
    name: "gauntlet_risk_failed_checks_total",
    help: "Checks that said no.",
    labels: ["check"],
  });
  const failures = registry.counter({
    name: "gauntlet_risk_venue_failures_total",
    help: "Venue calls without an answer.",
  });
  const kills = registry.counter({
    name: "gauntlet_risk_kills_total",
    help: "Causes that engaged the kill switch or came while it was engaged.",
    labels: ["cause"],
  });
  const gauge = (name: string, help: string) =>
    registry.gauge({ name: `gauntlet_risk_${name}`, help });
  const engaged = gauge("kill_engaged", "1 while the kill switch is engaged.");
  const equity = gauge("equity", "Equity in quote currency.");
  const fall = gauge("drawdown", "Fall from the highest equity, a fraction.");
  const loss = gauge("daily_loss", "Loss since 00:00 UTC, quote currency.");
  const open = gauge("open_orders", "Orders that can still fill.");
  const differences = gauge("differences", "Differences between the books.");
  const observed = registry.gauge({
    name: "gauntlet_risk_observed",
    help: "What each limit is held against, in its unit.",
    labels: ["check"],
  });
  const breached = registry.gauge({
    name: "gauntlet_risk_breached",
    help: "1 while the account is over the limit without an order.",
    labels: ["check"],
  });
  return {
    decided(decision) {
      decisions.add(1, { approved: String(decision.approved) });
      for (const { check, ok } of decision.findings) {
        if (!ok) refusals.add(1, { check });
      }
    },
    venueFailed: () => failures.add(1),
    engaged: (cause) => kills.add(1, { cause }),
    observe(state, findings) {
      engaged.set(state.kill === undefined ? 0 : 1);
      if (state.curve) {
        const { peak, dayStart, equity: now } = state.curve;
        equity.set(toNumber(now));
        fall.set(toNumber(drawdown(peak, now)));
        loss.set(Math.max(0, toNumber((dayStart - now) as Fixed)));
      }
      open.set(state.orders.open().length);
      differences.set(
        state.differences === "" ? 0 : state.differences.split("\n").length,
      );
      for (const finding of findings) {
        const labels: { readonly check: RiskCheckId } = {
          check: finding.check,
        };
        breached.set(finding.ok ? 0 : 1, labels);
        if (finding.observed !== undefined) {
          observed.set(Number(finding.observed), labels);
        }
      }
    },
  };
}
