import { withDeadline } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import { type Fixed, formatFixed, min, ZERO } from "../base/fixed.ts";
import { type IdSource, idSource } from "../base/ids.ts";
import type { MetricRegistry } from "../base/metrics.ts";
import type { Journal } from "../journal/types.ts";
import type {
  AccountState,
  OrderRequest,
  OrderState,
  Venue,
  VenueEvent,
} from "../venue/types.ts";
import { adoptionOf, baselineOf, cutText, transferOf } from "./accounts.ts";
import { evaluate, evaluateAccount, refusalSince } from "./checks.ts";
import { checkConfig, type RiskConfig } from "./config.ts";
import {
  dayLoss,
  drawdown,
  type EquityCurve,
  observeEquity,
} from "./equity.ts";
import type { KillCause, RiskEvent } from "./events.ts";
import type { Inputs } from "./inputs.ts";
import {
  approveLimits,
  dueLimits,
  firstLimits,
  type LimitState,
  type PendingLimits,
  proposeLimits,
} from "./limit-changes.ts";
import { type RiskMetrics, riskMetrics } from "./metrics.ts";
import {
  copyOrder,
  FLATTEN_PREFIX,
  type OrderCopy,
  sameOrder,
} from "./order.ts";
import { AUTOMATIC, requirePerson, requireSecondPerson } from "./person.ts";
import { type Difference, equityOf, reconcile } from "./reconcile.ts";
import { Recorder } from "./recorder.ts";
import { checkPanel, panelDigest, type ReturnPanel } from "./returns.ts";
import { gatherInputs, openOrders, type Sight, tryRead } from "./sources.ts";
import { type RiskState, readState } from "./state.ts";
import type {
  KillState,
  RiskDecision,
  RiskFinding,
  RiskGate,
  RiskLimits,
} from "./types.ts";
import { RiskModel } from "./var.ts";
import { type Cause, Watch } from "./watch.ts";
import { flattenOrder, isWoundDown, WindDown } from "./wind-down.ts";

const EQUITY_EVERY_MS = 60_000;

export type RiskGateOptions = {
  readonly venue: Venue;
  readonly journal: Journal;
  readonly clock: Clock;
  readonly config: RiskConfig;
  // The person who answers for the configuration.
  readonly by: string;
  // The stream is risk:<name>.
  readonly name?: string;
  readonly history?: ReturnPanel;
  readonly metrics?: MetricRegistry;
  readonly ids?: IdSource;
};

export type RiskStatus = {
  readonly kill: KillState & { readonly causes: readonly KillCause[] };
  // What would engage the switch now, and so what refuses a release.
  readonly holding: readonly string[];
  readonly limitsDigest: string;
  readonly pendingLimits?: PendingLimits;
  readonly curve: EquityCurve;
  readonly drawdown: Fixed;
  readonly dailyLoss: Fixed;
  readonly openOrders: readonly OrderRequest[];
  readonly differences: readonly Difference[];
  readonly breaches: readonly RiskFinding[];
};

type Submission = Awaited<ReturnType<RiskGate["submit"]>>;

export function riskStream(name = "main"): string {
  return `risk:${name}`;
}

// Reads the journal, looks at the venue, and goes on where the last gate
// stopped. A kill switch that was engaged is engaged, and goes on cancelling.
// Without a journal the account starts as the venue shows it. A configuration
// that is not the active one is a proposal, like any other.
export async function openRiskGate(options: RiskGateOptions): Promise<Gate> {
  checkConfig(options.config);
  requirePerson(options.by);
  const stream = riskStream(options.name);
  const state = await readState(options.journal, stream);
  const gate = new Gate(options, stream, state);
  await gate.start(options);
  return gate;
}

export class Gate implements RiskGate {
  readonly stream: string;
  readonly #venue: Venue;
  readonly #clock: Clock;
  readonly #ids: IdSource;
  readonly #state: RiskState;
  readonly #recorder: Recorder;
  readonly #metrics: RiskMetrics | undefined;
  readonly #windDown: WindDown;
  #unsubscribe: () => void = () => {};
  #model: RiskModel | undefined;
  #modelKey = "";
  readonly #watch = new Watch();
  #breaches: readonly RiskFinding[] = [];
  #equityWrittenAt = Number.NEGATIVE_INFINITY;

  constructor(options: RiskGateOptions, stream: string, state: RiskState) {
    this.stream = stream;
    this.#venue = options.venue;
    this.#clock = options.clock;
    this.#ids = options.ids ?? idSource(options.clock);
    this.#state = state;
    this.#metrics = options.metrics && riskMetrics(options.metrics);
    this.#recorder = new Recorder(options.journal, stream, (error) =>
      this.#engage(
        "journal",
        `the journal cannot be written: ${error.message}`,
        AUTOMATIC,
      ),
    );
    this.#windDown = new WindDown({
      clock: options.clock,
      state,
      look: () => this.#look(),
      cancelAll: async () => {
        await this.#call(() => this.#venue.cancelAll());
      },
      flatten: (symbol) => this.#flattenOnce(symbol),
      record: (event) => void this.#emit(event),
    });
  }

  async start(options: RiskGateOptions): Promise<void> {
    const { config, by, history } = options;
    const state = this.#state;
    const now = this.#clock.now();
    if (state.limits === undefined) this.#emit(firstLimits(config, by));
    else this.#emit(...proposeLimits(state.limits, config, by, now));
    if (state.fills === undefined) {
      this.#emit(baselineOf(this.#venue.account(), now, by, "the first look"));
    }
    if (history !== undefined) this.#takeHistory(history);
    state.orders.doubtAll(now);
    this.#unsubscribe = this.#venue.subscribe((event) => this.#hear(event));
    this.#look();
    if (state.kill) this.#windDown.start();
    await this.#recorder.settled();
  }

  // Waits for what is on its way to the journal. Open orders stay open.
  async close(): Promise<void> {
    this.#unsubscribe();
    this.#windDown.close();
    await this.#recorder.settled();
  }

  get limits(): RiskLimits {
    return this.#config.limits;
  }

  get limitsDigest(): string {
    return this.#limits.digest;
  }

  // A decision on what would happen. It reserves nothing, so by the time the
  // order is submitted the answer can be another one.
  check(order: OrderRequest): RiskDecision {
    return this.#decide(copyOrder(order), "caller", true).decision;
  }

  // An approved decision without an order means that the venue did not answer.
  // The order may exist. Its size stays reserved until the venue shows that it
  // does not.
  submit(order: OrderRequest): Promise<Submission> {
    return this.#submit(copyOrder(order), "caller");
  }

  async cancel(clientId: string): Promise<void> {
    if (this.#state.orders.get(clientId) === undefined) {
      if (this.#state.orders.ending(clientId) !== undefined) return;
      throw new GauntletError("not-found", "no open order has this client id");
    }
    await this.#call(() => this.#venue.cancel(clientId));
    this.#look();
  }

  // Resolves after the first attempt at cancelling. What did not work is
  // tried again until it does.
  async kill(reason: string, by: string): Promise<void> {
    this.#engage(
      "person",
      cutText(reason) || "no reason given",
      cutText(by) || "nobody",
    );
    await this.#windDown.round();
    await this.#recorder.settled();
  }

  async release(by: string): Promise<void> {
    requirePerson(by);
    if (this.#state.kill === undefined) return;
    const sight = this.#look();
    const holding = this.#causes(this.#clock.now()).map((item) => item.detail);
    const open = openOrders(this.#state.orders, sight);
    if (sight === undefined) holding.push("the account cannot be read");
    if (open.length > 0) {
      const ids = open.map((item) => item.order.clientId).join(", ");
      holding.push(`orders are not confirmed cancelled: ${ids}`);
    }
    if (holding.length > 0) {
      throw new GauntletError(
        "denied",
        `the kill switch stays engaged: ${holding.join("; ")}`,
        { details: { holding } },
      );
    }
    this.#emit({ type: "release", t: this.#clock.now(), by });
    this.#windDown.stop();
    await this.#recorder.settled();
  }

  killState(): KillState {
    return this.#state.killState;
  }

  // Closes the positions as well, when the policy left them open. The one way
  // to trade under an engaged switch.
  async flatten(by: string): Promise<void> {
    requirePerson(by);
    if (this.#state.kill === undefined) {
      throw new GauntletError(
        "denied",
        "positions are flattened only while the kill switch is engaged",
      );
    }
    this.#emit({ type: "flatten", t: this.#clock.now(), by });
    await this.#windDown.round();
    await this.#recorder.settled();
  }

  async proposeLimits(config: RiskConfig, by: string): Promise<LimitState> {
    this.#emit(...proposeLimits(this.#limits, config, by, this.#clock.now()));
    await this.#recorder.settled();
    return this.#limits;
  }

  async approveLimits(digest: string, by: string): Promise<LimitState> {
    this.#emit(approveLimits(this.#limits, digest, by));
    await this.#recorder.settled();
    return this.#limits;
  }

  async useHistory(panel: ReturnPanel): Promise<void> {
    this.#takeHistory(panel);
    await this.#recorder.settled();
  }

  // A deposit, or a withdrawal when it is negative. It is recorded after the
  // venue shows it. Until then the difference holds back new orders.
  async recordTransfer(amount: Fixed, by: string): Promise<void> {
    requirePerson(by);
    const { account } = this.#lookOrThrow();
    const { fills } = this.#state;
    if (fills === undefined) throw notStarted();
    const { differences } = this.#watch;
    const t = this.#clock.now();
    this.#emit(transferOf(fills, account, differences, amount, t, by));
    this.#look();
    await this.#recorder.settled();
  }

  // A person looked at the venue and takes its account for the truth.
  async adopt(by: string, reason: string): Promise<void> {
    requirePerson(by);
    const sight = this.#lookOrThrow();
    const { fills, curve, orders, kill } = this.#state;
    if (fills === undefined || curve === undefined) throw notStarted();
    if (kill === undefined) {
      throw new GauntletError(
        "denied",
        "the books are taken over only while the kill switch is engaged",
      );
    }
    if (openOrders(orders, sight).length > 0) {
      throw new GauntletError("conflict", "there are still open orders");
    }
    const markOf = (symbol: string) => this.#venue.markPrice(symbol);
    const t = this.#clock.now();
    this.#emit(adoptionOf(fills, curve, sight.account, markOf, t, by, reason));
    this.#look();
    await this.#recorder.settled();
  }

  // After a drawdown the account is flat and never gets back to its peak by
  // itself. Starting to count from here gives up the limit that was reached,
  // so it takes two people.
  async acceptDrawdown(by: string, approvedBy: string): Promise<void> {
    requirePerson(by);
    requireSecondPerson(approvedBy, by);
    this.#look();
    const { curve, kill } = this.#state;
    if (kill === undefined || curve === undefined || curve.equity <= 0n) {
      throw new GauntletError(
        "denied",
        "a new peak needs an engaged kill switch and equity above zero",
      );
    }
    this.#emit({
      type: "peak-reset",
      t: this.#clock.now(),
      by,
      approvedBy,
      equity: curve.equity,
    });
    await this.#recorder.settled();
  }

  // One round of the monitor.
  async tick(): Promise<void> {
    const now = this.#clock.now();
    const due = dueLimits(this.#limits, now);
    if (due) this.#emit(due);
    const sight = this.#look();
    const inputs = this.#inputs(now, sight, undefined, undefined);
    const findings = evaluateAccount(inputs, this.#config, this.#modelNow());
    this.#breaches = findings.filter((finding) => !finding.ok);
    const key = this.#breaches.map((finding) => finding.check).join("\n");
    if (key !== this.#state.breaches) {
      this.#emit({ type: "breach", findings: this.#breaches });
    }
    this.#metrics?.observe(this.#state, findings);
    // An order can still turn up after the last one was cancelled.
    if (this.#state.kill && !isWoundDown(this.#state, sight)) {
      this.#windDown.start();
    }
    await this.#recorder.settled();
  }

  status(): RiskStatus {
    this.#look();
    const { curve, kill } = this.#state;
    if (curve === undefined) throw notStarted();
    const { pending } = this.#limits;
    return {
      kill: { ...this.#state.killState, causes: kill?.causes ?? [] },
      holding: this.#causes(this.#clock.now()).map((item) => item.detail),
      limitsDigest: this.limitsDigest,
      ...(pending === undefined ? {} : { pendingLimits: pending }),
      curve,
      drawdown: drawdown(curve.peak, curve.equity),
      dailyLoss: dayLoss(curve.dayStart, curve.equity),
      openOrders: this.#state.orders.open().map((item) => item.order),
      differences: this.#watch.differences,
      breaches: this.#breaches,
    };
  }

  get #limits(): LimitState {
    if (this.#state.limits === undefined) throw notStarted();
    return this.#state.limits;
  }

  get #config(): RiskConfig {
    return this.#limits.active;
  }

  // Applied now and written behind. Whoever needs it durable waits for the
  // promise.
  #emit(...events: readonly RiskEvent[]): Promise<void> {
    if (events.length === 0) return Promise.resolve();
    for (const event of events) this.#state.apply(event);
    return this.#recorder.write(events);
  }

  #takeHistory(panel: ReturnPanel): void {
    checkPanel(panel);
    const digest = panelDigest(panel);
    if (digest === this.#state.history?.digest) return;
    this.#emit({ type: "history", digest, panel });
  }

  #modelNow(): RiskModel | undefined {
    const { history } = this.#state;
    if (history === undefined) return undefined;
    const { ewmaDecay } = this.#config.settings;
    const key = `${history.digest}/${ewmaDecay}`;
    if (key !== this.#modelKey) {
      this.#model = new RiskModel(history.panel, ewmaDecay);
      this.#modelKey = key;
    }
    return this.#model;
  }

  // The approval and the reservation are one step. There is no await between
  // the read of the open orders and the entry of this one, so two orders that
  // come at once are looked at one after the other, and the second one sees
  // the first.
  #decide(
    copy: OrderCopy,
    origin: Inputs["origin"],
    dryRun: boolean,
  ): { readonly decision: RiskDecision; readonly written: Promise<void> } {
    const sight = this.#look();
    const now = this.#clock.now();
    const inputs = this.#inputs(now, sight, copy, origin);
    const config = this.#config;
    const { approved, findings } = evaluate(
      copy.order,
      inputs,
      config,
      this.#modelNow(),
    );
    const decision: RiskDecision = {
      id: this.#ids("risk"),
      t: now,
      approved,
      order: copy.order,
      findings,
      limitsDigest: this.limitsDigest,
    };
    const { id, order, limitsDigest } = decision;
    const written = this.#emit({
      type: "decision",
      id,
      approved,
      dryRun,
      limitsDigest,
      order,
      inputs,
      findings,
    });
    this.#metrics?.decided(decision);
    return { decision, written };
  }

  async #submit(
    copy: OrderCopy,
    origin: Inputs["origin"],
  ): Promise<Submission> {
    const { decision, written } = this.#decide(copy, origin, false);
    const { order } = decision;
    const { orders } = this.#state;
    try {
      await written;
    } catch (error) {
      if (decision.approved) orders.finish(order.clientId, "withheld");
      throw error;
    }
    if (!decision.approved) return { decision };
    const refusal = refusalSince(decision, {
      now: this.#clock.now(),
      killed: this.#state.kill?.reason,
      flattens: origin === "flatten",
      limitsDigest: this.limitsDigest,
      maxAgeMs: this.limits.maxMarketAgeMs,
    });
    if (refusal) {
      await this.#emit(ended(order.clientId, "withheld"));
      return { decision: refusal };
    }
    const tracked = orders.get(order.clientId);
    if (tracked) {
      tracked.phase = "sent";
      tracked.since = this.#clock.now();
    }
    let answer: OrderState;
    try {
      answer = await this.#call(() => this.#venue.place(order));
    } catch (error) {
      // Any error at all. An error page can come after the order went through,
      // and what the venue shows is the only proof either way.
      const doubted = orders.get(order.clientId);
      if (doubted?.phase === "sent") {
        doubted.phase = "unknown";
        doubted.since = this.#clock.now();
      }
      this.#emit({
        type: "order-unanswered",
        clientId: order.clientId,
        error: cutText(messageOf(error)),
      });
      this.#look();
      return { decision };
    }
    this.#look();
    const seen = tryRead(() => this.#venue.order(order.clientId)) ?? answer;
    const isOurs = sameOrder(seen.request, order);
    const silent = orders.get(order.clientId);
    if (silent?.phase === "sent") {
      // An answer about an order that the venue does not show. Only a
      // rejection explains that.
      if (isOurs && seen.status === "rejected" && seen.filled === 0n) {
        this.#emit(ended(order.clientId, "rejected"));
      } else {
        silent.phase = "unknown";
        silent.since = this.#clock.now();
      }
    }
    return isOurs ? { decision, order: seen } : { decision };
  }

  #inputs(
    now: number,
    sight: Sight | undefined,
    copy: OrderCopy | undefined,
    origin: Inputs["origin"] = "caller",
  ): Inputs {
    return gatherInputs({
      venue: this.#venue,
      config: this.#config,
      state: this.#state,
      differences: this.#watch.differences,
      sight,
      copy,
      origin,
      now,
    });
  }

  #lookOrThrow(): Sight {
    const sight = this.#look();
    if (sight !== undefined) return sight;
    throw new GauntletError("unavailable", "the account cannot be read");
  }

  // Looks at everything the venue shows, in one turn, and draws the
  // conclusions: which orders ended, whether the books agree, what the equity
  // is, and whether any of it engages the kill switch.
  #look(): Sight | undefined {
    const now = this.#clock.now();
    let sight: Sight | undefined;
    try {
      const { orderSettleMs } = this.#config.settings;
      const ended = this.#state.orders.refresh(this.#venue, now, orderSettleMs);
      this.#emit(
        ...ended.map((item) => ({ type: "order-ended", ...item }) as const),
      );
      sight = {
        account: this.#venue.account(),
        venueOpen: this.#venue.openOrders(),
      };
      this.#watch.accountRead();
    } catch {
      this.#venueFailed(now);
      this.#watch.accountUnreadable(now);
    }
    if (sight !== undefined) this.#value(now, sight);
    const held = new Set([
      ...(this.#state.fills?.symbols ?? []),
      ...this.#state.orders.open().map((item) => item.order.symbol),
    ]);
    this.#watch.prices(this.#venue, held, this.limits.maxMarketAgeMs, now);
    const known = this.#state.kill?.causes ?? [];
    const news = this.#causes(now).filter(
      ({ cause }) => !known.includes(cause),
    );
    // Whoever reads the journal later has to find the loss next to the switch
    // that it engaged.
    if (news.length > 0 && sight) this.#writeEquity(now, sight.account);
    for (const { cause, detail } of news) {
      this.#engage(cause, detail, AUTOMATIC);
    }
    return sight;
  }

  #value(now: number, { account, venueOpen }: Sight): void {
    const { fills, curve, orders, strayFills } = this.#state;
    if (fills === undefined || curve === undefined) throw notStarted();
    const differences = reconcile({
      fills,
      account,
      orders,
      venueOpen,
      strayFills,
    });
    this.#watch.compared(differences, now);
    const key = differences
      .map((item) => `${item.kind} ${item.subject}`)
      .join("\n");
    if (key !== this.#state.differences) {
      this.#emit({ type: "reconciliation", differences });
    }
    // Money that is there and that no fill explains must not raise the peak
    // or hide a loss.
    let equity = account.equity;
    if (differences.length > 0) {
      const drifts = differences.every((item) => item.kind === "balance-drift");
      equity = min(equity, drifts ? equityOf(fills, account) : curve.peak);
    }
    const next = observeEquity(curve, now, equity);
    this.#state.curve = next;
    if (
      next.peak !== curve.peak ||
      next.day !== curve.day ||
      now - this.#equityWrittenAt >= EQUITY_EVERY_MS
    ) {
      this.#writeEquity(now, account);
    }
  }

  #writeEquity(now: number, account: AccountState): void {
    const { curve } = this.#state;
    if (curve === undefined) throw notStarted();
    this.#equityWrittenAt = now;
    this.#emit({
      type: "equity",
      curve,
      maintenance: account.maintenanceMargin,
      holdings: account.positions.map(({ symbol, size, markPrice }) => ({
        symbol,
        size,
        mark: markPrice,
      })),
    });
  }

  #causes(now: number): readonly Cause[] {
    const { curve, fills, orders } = this.#state;
    if (curve === undefined || fills === undefined) throw notStarted();
    const exposed = fills.symbols.length > 0 || orders.open().length > 0;
    const causes = this.#watch.causes(this.#config, curve, exposed, now);
    const { failure } = this.#recorder;
    if (failure === undefined) return causes;
    const detail = `the journal cannot be written: ${failure.message}`;
    return [...causes, { cause: "journal", detail }];
  }

  #hear(event: VenueEvent): void {
    try {
      if (event.type === "fill") {
        if (!this.#state.hasFill(event.fill)) {
          this.#emit({ type: "fill", ...event.fill });
        }
      } else if (event.type === "funding") {
        const { t, symbol, amount } = event;
        this.#emit({ type: "funding", t, symbol, amount });
      } else if (event.type === "liquidation") {
        const { symbol, size, price } = event;
        this.#engage(
          "liquidation",
          `the venue liquidated ${formatFixed(size)} ${symbol} at ${formatFixed(price)}`,
          AUTOMATIC,
        );
      }
    } catch (error) {
      // An event that cannot be used is money that is not accounted for.
      this.#engage(
        "reconciliation",
        `an event of the venue makes no sense: ${messageOf(error)}`,
        AUTOMATIC,
      );
    }
  }

  // In force before anything is written, and whether or not it can be.
  #engage(cause: KillCause, reason: string, by: string): void {
    const text = cutText(reason);
    const flatten = this.#state.limits?.active.settings.flattenOnKill ?? false;
    const t = this.#clock.now();
    this.#emit({ type: "kill", t, cause, reason: text, by, flatten });
    this.#metrics?.engaged(cause);
    this.#windDown.start();
  }

  // Counts what failed. An answer that says no is an answer.
  async #call<T>(task: () => Promise<T>): Promise<T> {
    const { venueTimeoutMs } = this.#config.settings;
    try {
      return await withDeadline(this.#clock, venueTimeoutMs, undefined, task);
    } catch (error) {
      const answered = (
        ["not-found", "conflict", "invalid-argument"] as const
      ).some((code) => isGauntletError(error, code));
      if (!answered) this.#venueFailed(this.#clock.now());
      throw error;
    }
  }

  #venueFailed(now: number): void {
    this.#metrics?.venueFailed();
    this.#watch.venueFailed(now);
  }

  async #flattenOnce(symbol: string): Promise<string | undefined> {
    const sight = this.#look();
    const inputs = this.#inputs(this.#clock.now(), sight, undefined, "flatten");
    const row = inputs.symbols.find((item) => item.symbol === symbol);
    if (row === undefined || row.position === 0n) return undefined;
    const order = flattenOrder(
      row,
      this.#config,
      this.#ids(FLATTEN_PREFIX.slice(0, -1)).replace("_", ":"),
    );
    if (typeof order === "string") return order;
    const { decision, order: placed } = await this.#submit(
      { order },
      "flatten",
    );
    const failed = decision.findings.filter((finding) => !finding.ok);
    if (failed.length > 0) {
      return `${symbol}: ${failed.map((item) => `${item.check}, ${item.detail}`).join("; ")}`;
    }
    if (placed === undefined) return `${symbol}: no answer from the venue`;
    return placed.filled > 0n
      ? undefined
      : `${symbol}: ${placed.reject ?? "nothing filled"}`;
  }
}

function ended(
  clientId: string,
  ending: "rejected" | "withheld",
): Extract<RiskEvent, { type: "order-ended" }> {
  return { type: "order-ended", clientId, ending, filled: ZERO };
}

function notStarted(): GauntletError {
  return new GauntletError("internal", "the gate was not started");
}
