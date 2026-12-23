import { GauntletError } from "../base/errors.ts";
import type { Fixed } from "../base/fixed.ts";
import type { Journal } from "../journal/types.ts";
import { type EquityCurve, observeEquity, transferEquity } from "./equity.ts";
import {
  decodeEvent,
  type Holding,
  type KillCause,
  type RiskEvent,
} from "./events.ts";
import { FillBook } from "./fill-book.ts";
import { applyLimitEvent, type LimitState } from "./limit-changes.ts";
import { OrderTable } from "./order-table.ts";
import type { ReturnPanel } from "./returns.ts";
import type { KillState } from "./types.ts";

const MINUTE_MS = 60_000;
// Fills heard twice are told apart from new ones by their id. A venue repeats
// the last ones after a reconnect, not those of last week.
const MAX_FILL_IDS = 10_000;
// One is enough to engage the kill switch. The others are for the reader.
const MAX_STRAY_FILLS = 100;

export type Kill = {
  readonly t: number;
  readonly by: string;
  readonly reason: string;
  // The first cause, and those that came while it was engaged.
  readonly causes: readonly KillCause[];
  readonly flatten: boolean;
};

export type Snapshot = {
  readonly maintenance: Fixed;
  readonly holdings: readonly Holding[];
};

// What the journal says. Nothing is applied that is not also written, so a
// restart gets back to the same place. The one exception is the equity of the
// moment in the curve. It is written when it sets a peak or starts a day, and
// otherwise once a minute.
export class RiskState {
  limits: LimitState | undefined;
  fills: FillBook | undefined;
  curve: EquityCurve | undefined;
  kill: Kill | undefined;
  history: { readonly digest: string; readonly panel: ReturnPanel } | undefined;
  snapshot: Snapshot | undefined;
  readonly orders = new OrderTable();
  strayFills: readonly string[] = [];
  decisions = 0;
  approvals = 0;
  // Subjects of the last differences, so that they are written once.
  differences = "";
  breaches = "";
  readonly #fillIds = new Set<string>();
  // Times of the orders approved in the last minute.
  #recent: number[] = [];

  apply(event: RiskEvent): void {
    switch (event.type) {
      case "limits-active":
      case "limits-proposed":
        this.limits = applyLimitEvent(this.limits, event);
        return;
      case "baseline":
        this.fills = FillBook.decode(event);
        this.curve = event.curve;
        this.strayFills = [];
        for (const { order } of this.orders.all) {
          this.orders.finish(order.clientId, "cancelled");
        }
        return;
      case "history":
        this.history = { digest: event.digest, panel: event.panel };
        return;
      case "decision":
        if (event.dryRun) return;
        this.decisions += 1;
        if (!event.approved) return;
        this.approvals += 1;
        this.orders.reserve(event.order, event.inputs.now);
        this.#recent = this.#recent.filter(
          (t) => t > event.inputs.now - MINUTE_MS,
        );
        this.#recent.push(event.inputs.now);
        return;
      case "order-ended":
        this.orders.finish(event.clientId, event.ending);
        return;
      case "fill":
        this.#fill(event);
        return;
      case "funding":
        this.#fills().funding(event.amount);
        return;
      case "transfer":
        this.#fills().transfer(event.amount);
        this.curve = transferEquity(
          this.#curve(),
          event.t,
          event.before,
          event.amount,
        );
        return;
      case "equity":
        this.curve = event.curve;
        this.snapshot = {
          maintenance: event.maintenance,
          holdings: event.holdings,
        };
        return;
      case "peak-reset":
        this.curve = {
          ...observeEquity(this.#curve(), event.t, event.equity),
          peak: event.equity,
        };
        return;
      case "kill":
        this.kill =
          this.kill === undefined
            ? {
                t: event.t,
                by: event.by,
                reason: event.reason,
                causes: [event.cause],
                flatten: event.flatten,
              }
            : {
                ...this.kill,
                causes: [...new Set([...this.kill.causes, event.cause])],
                flatten: this.kill.flatten || event.flatten,
              };
        return;
      case "flatten":
        if (this.kill) this.kill = { ...this.kill, flatten: true };
        return;
      case "release":
        this.kill = undefined;
        return;
      case "reconciliation":
        this.differences = event.differences
          .map((item) => `${item.kind} ${item.subject}`)
          .join("\n");
        return;
      case "breach":
        this.breaches = event.findings.map((item) => item.check).join("\n");
        return;
      case "order-unanswered":
      case "wind-down":
        return;
    }
  }

  // Whether this fill was heard before.
  hasFill(fill: { readonly fillId: string; readonly side: string }): boolean {
    return this.#fillIds.has(`${fill.fillId} ${fill.side}`);
  }

  recentOrders(now: number): number {
    this.#recent = this.#recent.filter((t) => t > now - MINUTE_MS);
    return this.#recent.length;
  }

  get killState(): KillState {
    if (this.kill === undefined) return { engaged: false };
    const { reason, by, t } = this.kill;
    return { engaged: true, reason, by, at: t };
  }

  #fill(fill: Extract<RiskEvent, { type: "fill" }>): void {
    this.#fillIds.add(`${fill.fillId} ${fill.side}`);
    if (this.#fillIds.size > MAX_FILL_IDS) {
      const [oldest] = this.#fillIds;
      if (oldest !== undefined) this.#fillIds.delete(oldest);
    }
    this.#fills().fill(fill);
    if (this.orders.hear(fill.clientId, fill.size) || fill.liquidation) return;
    if (this.strayFills.length < MAX_STRAY_FILLS) {
      this.strayFills = [...this.strayFills, `${fill.clientId}/${fill.fillId}`];
    }
  }

  #fills(): FillBook {
    if (this.fills === undefined) throw early();
    return this.fills;
  }

  #curve(): EquityCurve {
    if (this.curve === undefined) throw early();
    return this.curve;
  }
}

function early(): GauntletError {
  return new GauntletError("corrupt", "an event before the first baseline");
}

export async function readState(
  journal: Journal,
  stream: string,
): Promise<RiskState> {
  const state = new RiskState();
  for await (const record of journal.read({ stream })) {
    state.apply(decodeEvent(record));
  }
  return state;
}
