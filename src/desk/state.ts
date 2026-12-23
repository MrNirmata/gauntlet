import { GauntletError } from "../base/errors.ts";
import { add, type Fixed, mul, sub, ZERO } from "../base/fixed.ts";
import type { Journal } from "../journal/index.ts";
import type { AccountState, OrderRequest } from "../venue/index.ts";
import { Drift } from "./drift.ts";
import { type DeskEvent, decodeDeskEvent } from "./events.ts";
import type { Book, DeskConfig, Expectation, Mode, Stage } from "./types.ts";

type Of<T extends DeskEvent["type"]> = Extract<DeskEvent, { readonly type: T }>;

export type OpenOrder = {
  readonly order: OrderRequest;
  // False until the first answer. After a crash the gate may or may not have
  // seen it.
  readonly answered: boolean;
};

type Refusals = { readonly count: number; readonly at: number };

export function bookOf(account: AccountState): Book {
  let cash: bigint = account.equity;
  const holdings = account.positions.map(({ symbol, size, markPrice }) => {
    cash -= mul(size, markPrice);
    return { symbol, size, mark: markPrice };
  });
  return { t: account.t, cash: cash as Fixed, holdings };
}

// The account of a desk that sends nothing.
export type ShadowBook = {
  readonly cash: Fixed;
  readonly positions: ReadonlyMap<string, Fixed>;
};

// What the stream says. The running desk changes it through apply() with the
// events it writes, and a restart with the ones it reads.
export class DeskState {
  readonly #config: DeskConfig;
  mode: Mode | undefined;
  subject: string | undefined;
  // Orders of agents were seen, and no strategy trades here.
  isForAgents = false;
  stage: Stage = "research";
  // When it got to this stage.
  since = Number.NEGATIVE_INFINITY;
  expectation: Expectation | undefined;
  evidence: { readonly id: string; readonly digest: string } | undefined;
  drift: Drift | undefined;
  // The engagement of the kill switch that was answered last.
  killedAt: number | undefined;
  // The last bar somebody looked at, at any stage.
  lastBar = Number.NEGATIVE_INFINITY;
  // The decision that is being worked on, or waits for its outcome.
  bar: Of<"bar"> | undefined;
  dropped = false;
  // Orders of this bar by symbol, which is the number of the next one.
  readonly sent = new Map<string, number>();
  readonly refusals = new Map<string, Refusals>();
  // One for each symbol at most, since a symbol waits for its order.
  readonly open = new Map<string, OpenOrder>();
  shadow: ShadowBook | undefined;

  constructor(config: DeskConfig) {
    this.#config = config;
  }

  apply(event: DeskEvent): void {
    switch (event.type) {
      case "opened":
        this.mode ??= event.mode;
        return;
      case "stage":
        this.#stage(event);
        return;
      case "bar":
        this.bar = event;
        this.lastBar = event.bar;
        this.dropped = event.action === "skipped";
        this.sent.clear();
        this.refusals.clear();
        if (this.stage === "shadow") {
          this.shadow = {
            cash: event.book.cash,
            positions: new Map(
              event.book.holdings.map(({ symbol, size }) => [symbol, size]),
            ),
          };
        }
        return;
      case "outcome":
        this.drift?.push(event);
        return;
      case "dropped":
        this.dropped = true;
        return;
      case "refused":
        this.isForAgents = true;
        return;
      case "order":
        if (event.source.kind === "agent") {
          this.isForAgents = true;
          return;
        }
        this.sent.set(
          event.order.symbol,
          (this.sent.get(event.order.symbol) ?? 0) + 1,
        );
        this.open.set(event.order.clientId, {
          order: event.order,
          answered: false,
        });
        return;
      case "answer":
        this.#answer(event);
        return;
      default:
        return;
    }
  }

  // The order a symbol waits for.
  pending(symbol: string): OpenOrder | undefined {
    for (const item of this.open.values()) {
      if (item.order.symbol === symbol) return item;
    }
    return undefined;
  }

  #stage(event: Of<"stage">): void {
    this.stage = event.to;
    this.subject = event.subject;
    this.since = event.t;
    this.bar = undefined;
    this.shadow = undefined;
    if (event.killedAt !== undefined) this.killedAt = event.killedAt;
    if (event.to === "research") {
      this.expectation = undefined;
      this.evidence = undefined;
      this.drift = undefined;
      return;
    }
    this.expectation = event.expectation ?? this.expectation;
    this.evidence = event.evidence ?? this.evidence;
    if (this.expectation === undefined) {
      throw new GauntletError(
        "corrupt",
        `the desk got to ${event.to} without an expectation`,
      );
    }
    this.drift = new Drift(
      this.#config.demotion,
      this.expectation.returnPerBar,
    );
  }

  #answer(event: Of<"answer">): void {
    const item = this.open.get(event.clientId);
    if (item === undefined) return;
    const { order } = item;
    if (event.approved && event.status === undefined && !event.shadow) {
      this.open.set(event.clientId, { order, answered: true });
      return;
    }
    this.open.delete(event.clientId);
    // An order that a crash kept from the gate was not refused by anyone.
    if (event.problems.length > 0) {
      const count = (this.refusals.get(order.symbol)?.count ?? 0) + 1;
      this.refusals.set(order.symbol, { count, at: event.t });
    }
    if (event.shadow === undefined || this.shadow === undefined) return;
    const { size, notional, fee } = event.shadow;
    const isBuy = order.side === "buy";
    const before = this.shadow.positions.get(order.symbol) ?? ZERO;
    const after = isBuy ? add(before, size) : sub(before, size);
    const positions = new Map(this.shadow.positions);
    if (after === 0n) positions.delete(order.symbol);
    else positions.set(order.symbol, after);
    const cash = isBuy
      ? sub(this.shadow.cash, notional)
      : add(this.shadow.cash, notional);
    this.shadow = { cash: sub(cash, fee), positions };
  }
}

export async function readDeskState(
  journal: Journal,
  stream: string,
  config: DeskConfig,
): Promise<DeskState> {
  const state = new DeskState(config);
  for await (const record of journal.read({ stream })) {
    state.apply(decodeDeskEvent(record));
  }
  return state;
}
