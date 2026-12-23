import { Semaphore } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError, toGauntletError } from "../base/errors.ts";
import {
  add,
  type Fixed,
  fromFloat,
  mul,
  toNumber,
  ZERO,
} from "../base/fixed.ts";
import type { Journal, JournalRecord } from "../journal/index.ts";
import type { Instrument } from "../market/index.ts";
import { findStrategy, type StrategySource } from "../research/index.ts";
import type { CallerGate } from "../risk/index.ts";
import type { OrderRequest } from "../venue/index.ts";
import { deskConfigDigest, subjectOf } from "./config.ts";
import { equityOf, measure } from "./drift.ts";
import {
  type DeskEvent,
  deskStream,
  encodeDeskEvent,
  type Interval,
} from "./events.ts";
import { answerOf, gateRecordOf, readLost } from "./gate-stream.ts";
import { type BarHistory, StrategyWalk } from "./history.ts";
import {
  goalsOf,
  nextSlice,
  reducesFirst,
  type Slice,
  sweep,
} from "./planner.ts";
import { stageDown } from "./stage.ts";
import { bookOf, type DeskState, readDeskState } from "./state.ts";
import type {
  Book,
  DeskConfig,
  Expectation,
  MarketReader,
  Mode,
  Quote,
  Stage,
} from "./types.ts";

type Bar = Extract<DeskEvent, { readonly type: "bar" }>;
type Answer = Extract<DeskEvent, { readonly type: "answer" }>;

// Refused this often, a symbol is left alone until the next bar.
const MAX_REFUSALS = 3;
// Orders for one symbol and one bar.
const MAX_ORDERS = 200;
const DESK = "desk";

export type DeskOptions = {
  readonly config: DeskConfig;
  readonly journal: Journal;
  readonly clock: Clock;
  readonly market: MarketReader;
  readonly gate: CallerGate;
  // The stream the gate writes to.
  readonly gateStream: string;
  readonly history: BarHistory;
  readonly mode: Mode;
  // The person who started it.
  readonly by: string;
  readonly source?: StrategySource;
  // Where a replay starts. A live desk gets nowhere without evidence.
  readonly start?: { readonly stage: Stage; readonly expectation: Expectation };
};

export type DeskStatus = {
  readonly stage: Stage;
  readonly since: number;
  readonly lastBar: number;
  readonly bars: number;
  readonly divergence?: number;
  readonly execution?: Interval;
  readonly result?: Interval;
  // Orders nobody knows the end of.
  readonly unanswered: readonly string[];
};

export async function openDesk(options: DeskOptions): Promise<Desk> {
  const { config, journal, history, start } = options;
  const stream = deskStream(config.name);
  const state = await readDeskState(journal, stream, config);
  if (state.mode !== undefined && state.mode !== options.mode) {
    throw new GauntletError(
      "denied",
      `${stream} is the stream of a ${state.mode} desk. A replay and a live desk do not share one`,
    );
  }
  if (state.isForAgents) {
    throw new GauntletError(
      "denied",
      `${stream} belongs to agents. A strategy gets a desk of its own`,
    );
  }
  if (start !== undefined && options.mode !== "replay") {
    throw new GauntletError(
      "denied",
      "only a replay starts at a stage without evidence",
    );
  }
  const source = options.source ?? findStrategy(config.strategy.name);
  const walk = new StrategyWalk(history, source, config.strategy);
  const desk = new Desk(options, stream, state, walk);
  await desk.start(start);
  return desk;
}

// Turns closed bars into targets, targets into orders, and follows each order
// until somebody knows how it ended. It asks the gate for everything and has
// no other way to the venue.
export class Desk {
  readonly #config: DeskConfig;
  readonly #journal: Journal;
  readonly #clock: Clock;
  readonly #market: MarketReader;
  readonly #gate: CallerGate;
  readonly #gateStream: string;
  readonly #history: BarHistory;
  readonly #stream: string;
  readonly #state: DeskState;
  readonly #walk: StrategyWalk;
  readonly #instruments: ReadonlyMap<string, Instrument>;
  readonly #options: DeskOptions;
  readonly #turn = new Semaphore(1);
  // How orders ended by the stream of the gate, until it is written here.
  readonly #endings = new Map<string, string>();
  #transfers: { readonly t: number; readonly amount: Fixed }[] = [];
  #unsubscribe: () => void = () => {};
  #failure: GauntletError | undefined;

  constructor(
    options: DeskOptions,
    stream: string,
    state: DeskState,
    walk: StrategyWalk,
  ) {
    this.#options = options;
    this.#config = options.config;
    this.#journal = options.journal;
    this.#clock = options.clock;
    this.#market = options.market;
    this.#gate = options.gate;
    this.#gateStream = options.gateStream;
    this.#history = options.history;
    this.#stream = stream;
    this.#state = state;
    this.#walk = walk;
    this.#instruments = new Map(
      options.market.instruments().map((item) => [item.symbol, item]),
    );
  }

  async start(start: DeskOptions["start"]): Promise<void> {
    const state = this.#state;
    const { config, mode, by, market } = this.#options;
    const t = this.#clock.now();
    const subject = subjectOf(config);
    const events: DeskEvent[] = [
      {
        type: "opened",
        t,
        mode,
        venue: market.name,
        by,
        config: deskConfigDigest(config),
        subject,
      },
    ];
    if (state.stage !== "research" && state.subject !== subject) {
      events.push(
        stageDown(state, "research", {
          t,
          cause: "configuration",
          by: DESK,
          reason: "the configuration names another strategy or other data",
          subject,
        }),
      );
    }
    if (start !== undefined && state.mode === undefined) {
      const { stage, expectation } = start;
      events.push({
        type: "stage",
        t,
        from: "research",
        to: stage,
        cause: "replay",
        by,
        reason: "a replay starts here",
        subject,
        expectation,
      });
    }
    this.#unsubscribe = this.#journal.subscribe((record) => this.#hear(record));
    await this.#emit(...events);
    await this.#recover();
  }

  get stage(): Stage {
    return this.#state.stage;
  }

  status(): DeskStatus {
    const { drift, stage, since, lastBar, open } = this.#state;
    return {
      stage,
      since,
      lastBar,
      bars: drift?.bars ?? 0,
      ...(drift?.divergence === undefined
        ? {}
        : { divergence: drift.divergence }),
      ...(drift?.execution ? { execution: drift.execution } : {}),
      ...(drift?.result ? { result: drift.result } : {}),
      unanswered: [...open.keys()],
    };
  }

  // Decides on the last bar of the history, once. False while a quote it needs
  // is too old, and then the caller asks again. When the bar itself has become
  // too old it is passed over, and so is every bar before the last one: what
  // they said was for a market that is gone.
  onBar(): Promise<boolean> {
    return this.#turn.run(() => this.#onBar());
  }

  // Sends what can be sent now. Returns how many orders that was.
  work(): Promise<number> {
    return this.#turn.run(() => this.#work());
  }

  // Leaves the positions as they are.
  close(): Promise<void> {
    return this.#turn.run(async () => {
      this.#unsubscribe();
      if (this.#failure) return;
      const t = this.#clock.now();
      const book = this.#shadowed(this.#state.lastBar) ?? this.#account();
      await this.#emit({ type: "closed", t, book });
    });
  }

  async #onBar(): Promise<boolean> {
    this.#mustWork();
    await this.#settle();
    await this.#obey();
    const state = this.#state;
    const { end } = this.#history;
    if (end <= state.lastBar) return true;
    const decided = this.#walk.advance();
    if (state.stage === "research") return true;
    const { maxTargetAgeMs, maxGross, band } = this.#config.execution;
    const t = this.#clock.now();
    const book = this.#shadowed(end) ?? this.#account();
    const before = state.bar;
    const symbols = new Set([
      ...[...decided.targets].filter(([, x]) => x !== 0).map(([name]) => name),
      ...book.holdings.map((item) => item.symbol),
      ...Object.keys(before?.goals ?? {}),
    ]);
    const quotes = new Map<string, Quote>();
    const stale: string[] = [];
    for (const symbol of [...symbols].sort()) {
      const quote = this.#quote(symbol);
      if (quote !== undefined) quotes.set(symbol, quote);
      if (quote === undefined || !this.#isFresh(quote)) stale.push(symbol);
    }
    const isLate = t - end > maxTargetAgeMs;
    // Nothing is tried while the switch is engaged, so such a bar is no proof
    // of how the strategy does, for a promotion or against it.
    const { engaged } = this.#gate.killState();
    if (stale.length > 0 && !isLate) return false;

    const missed = Number.isFinite(state.lastBar)
      ? Math.round((end - state.lastBar) / this.#history.intervalMs) - 1
      : 0;
    const events: DeskEvent[] = [];
    if (before && before.action !== "skipped") {
      const counted = missed === 0 && !isLate && !engaged;
      events.push(this.#outcome(before, book, quotes, counted));
      // The state has it before the journal does, because the verdict goes
      // into the same append. When that fails, this desk is over.
      state.apply(events[0] as DeskEvent);
      const verdict = state.drift?.verdict();
      if (verdict) {
        const { cause, reason, statistic } = verdict;
        const to = state.stage === "paper" ? "shadow" : "research";
        const down = stageDown(state, to, {
          t,
          cause,
          by: DESK,
          reason,
          statistic,
        });
        events.push(down);
        state.apply(down);
      }
    }
    const stage = this.stage;
    if (stage !== "research") {
      // A book in shadow starts from what the account is worth.
      const own =
        stage === "shadow" ? (this.#shadowed(end) ?? this.#flat()) : book;
      const { goals, left } = goalsOf({
        targets: decided.targets,
        equity: fromFloat(equityOf(own)),
        instruments: this.#instruments,
        held: new Map(own.holdings.map((item) => [item.symbol, item.size])),
        quotes,
        maxGross,
        band,
      });
      const reason = isLate
        ? `the bar closed ${t - end} ms ago, and ${maxTargetAgeMs} is allowed`
        : engaged
          ? "the kill switch is engaged"
          : undefined;
      const bar: Bar = {
        type: "bar",
        t,
        bar: end,
        index: decided.index,
        action: reason === undefined ? stage : "skipped",
        ...(reason === undefined ? {} : { reason }),
        missed,
        closes: decided.closes,
        funding: decided.funding,
        targets: Object.fromEntries(decided.targets),
        quotes: Object.fromEntries(quotes),
        book: own,
        goals: reason === undefined ? Object.fromEntries(goals) : {},
        left: Object.fromEntries(left),
      };
      events.push(bar);
      state.apply(bar);
    }
    this.#transfers = this.#transfers.filter((item) => item.t > t);
    await this.#write(events, `bar:${end}`);
    return true;
  }

  #outcome(
    bar: Bar,
    after: Book,
    quotes: ReadonlyMap<string, Quote>,
    counted: boolean,
  ): DeskEvent {
    const { end } = this.#history;
    const { expectation } = this.#state;
    if (expectation === undefined) throw notStarted();
    const marks = new Map<string, number>();
    for (const [symbol, { mark }] of quotes) marks.set(symbol, toNumber(mark));
    const transfers = this.#transfers.reduce(
      (total, item) => total + (item.t > bar.t ? toNumber(item.amount) : 0),
      0,
    );
    return {
      type: "outcome",
      t: this.#clock.now(),
      bar: bar.bar,
      ...measure({
        bar,
        after,
        marks,
        costs: expectation.costs,
        transfers: this.#state.stage === "paper" ? transfers : 0,
        paid: (symbol) => this.#history.paid(symbol, bar.bar, end),
        volume: (symbol) => this.#history.traded(symbol),
      }),
      counted,
      funding: this.#owed(bar.bar, end),
    };
  }

  async #work(): Promise<number> {
    this.#mustWork();
    await this.#settle();
    await this.#obey();
    const { bar, dropped } = this.#state;
    if (bar === undefined || dropped) return 0;
    const goals = Object.entries(bar.goals);
    const age = this.#clock.now() - bar.bar;
    if (age > this.#config.execution.maxTargetAgeMs) {
      const held = this.#held();
      const symbols = goals
        .filter(([symbol, goal]) => (held.get(symbol) ?? ZERO) !== goal)
        .map(([symbol]) => symbol);
      if (symbols.length === 0) return 0;
      await this.#emit({
        type: "dropped",
        t: this.#clock.now(),
        bar: bar.bar,
        symbols,
        reason: `the targets are ${age} ms old`,
      });
      return 0;
    }
    let sent = 0;
    // What gives up a position goes first. It frees the margin and the room
    // under the limits that the others may need, and when the process stops
    // half way, less is held and not more.
    const reduces = ([symbol, goal]: readonly [string, Fixed]): boolean =>
      reducesFirst(this.#held().get(symbol) ?? ZERO, goal);
    for (const [symbol, goal] of goals.filter(reduces)) {
      if (await this.#advance(bar, symbol, goal)) sent += 1;
    }
    const waits = goals.some(
      (item) => reduces(item) && !this.#isGivenUp(item[0]),
    );
    if (waits) return sent;
    for (const [symbol, goal] of goals.filter((item) => !reduces(item))) {
      if (await this.#advance(bar, symbol, goal)) sent += 1;
    }
    return sent;
  }

  #isGivenUp(symbol: string): boolean {
    const { refusals, sent } = this.#state;
    return (
      (refusals.get(symbol)?.count ?? 0) >= MAX_REFUSALS ||
      (sent.get(symbol) ?? 0) >= MAX_ORDERS
    );
  }

  // One order toward the goal, if there is one to send.
  async #advance(bar: Bar, symbol: string, goal: Fixed): Promise<boolean> {
    const state = this.#state;
    // The switch, or the end of the stage, in the middle of the list.
    if (state.bar !== bar || this.#gate.killState().engaged) return false;
    if (state.pending(symbol) || this.#isGivenUp(symbol)) return false;
    const now = this.#clock.now();
    const refused = state.refusals.get(symbol);
    const { execution } = this.#config;
    if (refused && now < refused.at + execution.retryMs) return false;
    const quote = this.#quote(symbol);
    const book = this.#market.book(symbol);
    const instrument = this.#instruments.get(symbol);
    if (!quote || !book || !instrument || !this.#isFresh(quote)) return false;
    const { maxOrderNotional, maxParticipation } = this.#gate.limits;
    const next = nextSlice({
      goal,
      held: this.#held().get(symbol) ?? ZERO,
      instrument,
      mark: quote.mark,
      book,
      maxOrderNotional,
      execution: {
        slippage: execution.slippage,
        participation: Math.min(execution.participation, maxParticipation),
      },
    });
    if (next.kind !== "send") return false;
    await this.#send(bar, symbol, next.slice);
    return true;
  }

  // The name of the order comes from the strategy, the bar, the symbol, and
  // its number, and it is in the journal before anybody hears of it. After a
  // crash the same step has the same name, and the gate and the venue both
  // refuse to have it twice.
  async #send(bar: Bar, symbol: string, slice: Slice): Promise<void> {
    const number = (this.#state.sent.get(symbol) ?? 0) + 1;
    const clientId = `${this.#config.name}/${bar.bar}/${symbol}/${number}`;
    const isShadow = bar.action === "shadow";
    const order: OrderRequest = {
      clientId,
      symbol,
      tif: "ioc",
      ...slice,
      // The gate knows the account and not the book in shadow. For it there is
      // no position to reduce, and it would refuse every way out.
      reduceOnly: slice.reduceOnly && !isShadow,
    };
    const t = this.#clock.now();
    const event: DeskEvent = {
      type: "order",
      t,
      source: { kind: "strategy", bar: bar.bar },
      order,
    };
    this.#state.apply(event);
    await this.#write([event], `order:${clientId}`);
    if (isShadow) {
      const decision = this.#gate.check(order);
      const shadow = decision.approved ? this.#pretend(order) : undefined;
      await this.#emit({
        ...answerOf(clientId, decision, this.#clock.now()),
        ...(shadow === undefined ? {} : { shadow }),
      });
      return;
    }
    let result: Awaited<ReturnType<CallerGate["submit"]>>;
    try {
      result = await this.#gate.submit(order);
    } catch (error) {
      // The gate could not write down what it decided. Nobody knows more
      // until the journal is opened again.
      this.#failure = toGauntletError(error);
      throw error;
    }
    const { decision, order: placed } = result;
    await this.#emit({
      ...answerOf(clientId, decision, this.#clock.now()),
      ...(placed === undefined ? {} : { status: placed.status }),
      ...(placed?.reject === undefined
        ? {}
        : {
            problems: [
              { check: "venue", detail: `the venue said ${placed.reject}` },
            ],
          }),
    });
  }

  // What the quotes of this moment would have given a taker.
  #pretend(order: OrderRequest): Answer["shadow"] {
    const book = this.#market.book(order.symbol);
    const levels = (order.side === "buy" ? book?.asks : book?.bids) ?? [];
    const { size, notional } = sweep(
      levels,
      order.side,
      order.price,
      order.size,
    );
    const { expectation } = this.#state;
    if (expectation === undefined) throw notStarted();
    const fee = mul(notional, fromFloat(expectation.costs.takerFee));
    return { size, notional, fee };
  }

  // The switch stops the orders at the gate. This takes the stage down as
  // well, once for each time it was engaged, so that a release does not bring
  // the strategy back by itself.
  async #obey(): Promise<void> {
    const { engaged, at, reason } = this.#gate.killState();
    if (!engaged || at === undefined || at === this.#state.killedAt) return;
    if (this.#state.stage !== "paper") return;
    await this.#emit(
      stageDown(this.#state, "shadow", {
        t: this.#clock.now(),
        cause: "kill-switch",
        by: DESK,
        reason: `the kill switch is engaged: ${reason ?? "no reason given"}`,
        killedAt: at,
      }),
    );
  }

  // Writes down the end of orders that had no answer.
  async #settle(): Promise<void> {
    for (const [clientId, ending] of [...this.#endings]) {
      this.#endings.delete(clientId);
      if (!this.#state.open.has(clientId)) continue;
      await this.#emit({
        type: "answer",
        t: this.#clock.now(),
        clientId,
        approved: true,
        problems: [],
        status: ending,
        note: "the gate found out later",
      });
    }
  }

  #hear(record: JournalRecord): void {
    if (record.stream !== this.#gateStream) return;
    const item = gateRecordOf(record);
    if (item?.type === "ended" && this.#state.open.has(item.clientId)) {
      this.#endings.set(item.clientId, item.ending);
    }
    if (item?.type === "transfer") this.#transfers.push(item);
  }

  // What the last process did not get to write. An order that the gate never
  // saw cannot be at the venue, and the next slice takes its place.
  async #recover(): Promise<void> {
    const { open, bar } = this.#state;
    if (open.size === 0 && bar === undefined) return;
    const lost = await readLost(
      this.#journal,
      this.#gateStream,
      new Map([...open].map(([id, item]) => [id, item.answered])),
      this.#clock.now(),
      "answer",
    );
    for (const [clientId, ending] of lost.endings) {
      this.#endings.set(clientId, ending);
    }
    this.#transfers.push(
      ...lost.transfers.filter((item) => bar && item.t > bar.t),
    );
    for (const answer of lost.answers) await this.#emit(answer);
  }

  #isFresh(quote: Quote): boolean {
    const age = Math.abs(this.#clock.now() - quote.t);
    return age <= this.#gate.limits.maxMarketAgeMs;
  }

  #quote(symbol: string): Quote | undefined {
    if (!this.#instruments.has(symbol)) return undefined;
    const book = this.#market.book(symbol);
    const mark = this.#market.markPrice(symbol);
    if (book === undefined || mark === undefined) return undefined;
    const [bid, ask] = [book.bids[0]?.price, book.asks[0]?.price];
    return {
      t: book.t,
      mark,
      ...(bid === undefined ? {} : { bid }),
      ...(ask === undefined ? {} : { ask }),
    };
  }

  #account(): Book {
    return bookOf(this.#market.account());
  }

  // The worth of the account, and none of its positions.
  #flat(): Book {
    const account = this.#market.account();
    return { t: account.t, cash: account.equity, holdings: [] };
  }

  // The book in shadow at the marks of now, less the funding up to `until`
  // that it did not pay yet. Undefined when there is none.
  #shadowed(until: number): Book | undefined {
    const { shadow, lastBar, stage } = this.#state;
    if (shadow === undefined || stage !== "shadow") return undefined;
    const holdings = [...shadow.positions].map(([symbol, size]) => ({
      symbol,
      size,
      mark: this.#market.markPrice(symbol) ?? ZERO,
    }));
    const cash = (shadow.cash - this.#owed(lastBar, until)) as Fixed;
    return { t: this.#clock.now(), cash, holdings };
  }

  #owed(from: number, to: number): Fixed {
    let owed = ZERO;
    if (this.#state.stage !== "shadow") return owed;
    for (const [symbol, size] of this.#state.shadow?.positions ?? []) {
      const rate = this.#history.paid(symbol, from, to);
      const mark = this.#market.markPrice(symbol) ?? ZERO;
      owed = add(owed, mul(mul(size, mark), fromFloat(rate)));
    }
    return owed;
  }

  #held(): ReadonlyMap<string, Fixed> {
    if (this.#state.stage === "shadow") {
      return this.#state.shadow?.positions ?? new Map();
    }
    return new Map(
      this.#market.account().positions.map((item) => [item.symbol, item.size]),
    );
  }

  #emit(...events: readonly DeskEvent[]): Promise<void> {
    for (const event of events) this.#state.apply(event);
    return this.#write(events);
  }

  // The state already has the events. When they cannot be written the two are
  // apart, and the only way on is to open the journal again.
  async #write(events: readonly DeskEvent[], key?: string): Promise<void> {
    if (events.length === 0) return;
    try {
      await this.#journal.append(
        events.map((event, at) =>
          encodeDeskEvent(
            this.#stream,
            event,
            key !== undefined && at === events.length - 1 ? key : undefined,
          ),
        ),
      );
    } catch (error) {
      this.#failure = toGauntletError(error);
      throw error;
    }
  }

  #mustWork(): void {
    if (this.#failure === undefined) return;
    throw new GauntletError(
      "unavailable",
      `the desk stopped: ${this.#failure.message}`,
      { cause: this.#failure },
    );
  }
}

function notStarted(): GauntletError {
  return new GauntletError("internal", "a stage without an expectation");
}
