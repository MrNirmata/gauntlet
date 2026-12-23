import { GauntletError, isGauntletError } from "../base/errors.ts";
import type { Journal } from "../journal/types.ts";
import type { RiskConfig } from "./config.ts";
import { encodeEvent, type RiskEvent } from "./events.ts";
import { requirePerson, requireSecondPerson } from "./person.ts";
import { type RiskState, readState } from "./state.ts";
import { lossCauses } from "./watch.ts";

// The kill switch of a desk that is not running, from its journal alone. What
// only the venue knows cannot be asked here. The next gate that opens asks it,
// and engages the switch again when the answer is bad.

export function activeConfig(state: RiskState): RiskConfig {
  if (state.limits === undefined) {
    throw new GauntletError("not-found", "the journal has no risk limits");
  }
  return state.limits.active;
}

// What the journal says against a release.
export function holdingOf(state: RiskState, now: number): readonly string[] {
  const config = activeConfig(state);
  const holding = state.curve
    ? lossCauses(config, state.curve, now).map((item) => item.detail)
    : ["the journal has no equity"];
  if (state.differences !== "") {
    holding.push(
      `the books differ: ${state.differences.replaceAll("\n", ", ")}`,
    );
  }
  const open = state.orders.open().map((item) => item.order.clientId);
  if (open.length > 0) {
    holding.push(`orders are not confirmed cancelled: ${open.join(", ")}`);
  }
  return holding;
}

export async function killOffline(
  journal: Journal,
  stream: string,
  request: { readonly by: string; readonly reason: string; readonly t: number },
): Promise<void> {
  const state = await readState(journal, stream);
  const flatten = state.limits?.active.settings.flattenOnKill ?? false;
  const { t, by, reason } = request;
  await append(journal, stream, [
    { type: "kill", t, cause: "person", reason, by, flatten },
  ]);
}

export async function releaseOffline(
  journal: Journal,
  stream: string,
  request: {
    readonly by: string;
    // Who agrees to count the drawdown from here on.
    readonly drawdownApprovedBy?: string;
    readonly t: number;
  },
): Promise<void> {
  const { by, drawdownApprovedBy: approvedBy, t } = request;
  requirePerson(by);
  const state = await readState(journal, stream);
  if (state.kill === undefined) return;
  const events: RiskEvent[] = [];
  if (approvedBy !== undefined) {
    requireSecondPerson(approvedBy, by);
    const equity = state.curve?.equity;
    if (equity === undefined || equity <= 0n) {
      throw new GauntletError("denied", "a new peak needs equity above zero");
    }
    events.push({ type: "peak-reset", t, by, approvedBy, equity });
    state.apply(events[0] as RiskEvent);
  }
  const holding = holdingOf(state, t);
  if (holding.length > 0) {
    throw new GauntletError(
      "denied",
      `the kill switch stays engaged: ${holding.join("; ")}`,
      { details: { holding } },
    );
  }
  events.push({ type: "release", t, by });
  await append(journal, stream, events);
}

async function append(
  journal: Journal,
  stream: string,
  events: readonly RiskEvent[],
): Promise<void> {
  await journal.append(
    events.map((event) => encodeEvent(stream, event)),
    { expectedVersion: journal.version(stream) },
  );
}

// Whether the journal belongs to a running desk.
export function isLocked(error: unknown): boolean {
  return isGauntletError(error, "conflict");
}
