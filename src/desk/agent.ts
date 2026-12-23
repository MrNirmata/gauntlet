import { Semaphore } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import { fixed, formatFixed, toNumber } from "../base/fixed.ts";
import type { Json, JsonObject } from "../base/json.ts";
import type { Journal, JournalRecord } from "../journal/index.ts";
import type { Decision, PolicyEngine, ToolEffect } from "../policy/index.ts";
import type { CallerGate, RiskDecision } from "../risk/index.ts";
import { printable } from "../text.ts";
import type { OrderRequest } from "../venue/index.ts";
import { AgentOrders, type Known, sameOrder } from "./agent-orders.ts";
import { ChargeBook, type Held } from "./charges.ts";
import {
  type Charge,
  type DeskEvent,
  decodeDeskEvent,
  deskStream,
  encodeDeskEvent,
  toJson,
} from "./events.ts";
import {
  gateRecordOf,
  problemsOf,
  readFilled,
  readLost,
} from "./gate-stream.ts";
import { Taints } from "./taints.ts";
import type { MarketReader, PolicyAnswer, Problem } from "./types.ts";

export type AgentDeskOptions = {
  // The stream is desk:<name>.
  readonly name: string;
  readonly journal: Journal;
  readonly clock: Clock;
  readonly market: MarketReader;
  readonly gate: CallerGate;
  readonly gateStream: string;
  readonly policy: PolicyEngine;
  // Facts for the policy.
  readonly labels?: Readonly<Record<string, string>>;
};

export type Caller = {
  // Who the agent acts for. It comes from whoever starts the agent and never
  // from the agent.
  readonly principal: string;
  // The tree of runs, or the connection.
  readonly session: string;
};

export type Answer = {
  readonly ok: boolean;
  readonly data: JsonObject;
  // It holds text that came from the exchange.
  readonly untrusted?: boolean;
};

// What an agent asks for, with every field of the right form.
export type Proposal = {
  readonly clientId: string;
  readonly symbol: string;
  readonly side: "buy" | "sell";
  readonly size: string;
  readonly price: string;
  readonly tif: OrderRequest["tif"];
  readonly reduceOnly: boolean;
};

const SERVER = "desk";
const PRINCIPAL = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MAX_REQUEST = 500;
const MAX_SYMBOLS = 200;
const MAX_REASON = 300;
// An order with one of these can still fill.
const RESTS: ReadonlySet<string> = new Set(["open", "pending-trigger"]);
// Between two looks at the policy a record is written. When each look says
// something else than the one before, the order is not sent.
const MAX_LOOKS = 5;

export async function openAgentDesk(
  options: AgentDeskOptions,
): Promise<AgentDesk> {
  const desk = new AgentDesk(options);
  await desk.start();
  return desk;
}

// The one way from an agent to the gate. The tools of a run and the tools of
// an MCP connection both end here, so a rule that holds for one holds for the
// other. An order passes the policy first and then the gate, and what one of
// them refuses is still shown to the other, so that the answer lists all that
// is wrong.
export class AgentDesk {
  readonly #options: AgentDeskOptions;
  readonly #stream: string;
  readonly #known = new AgentOrders();
  readonly #charges = new ChargeBook();
  readonly #turn = new Semaphore(1);
  readonly #taints = new Taints((event) => this.#emit(event));
  #unsubscribe: () => void = () => {};

  constructor(options: AgentDeskOptions) {
    this.#options = options;
    this.#stream = deskStream(options.name);
  }

  async start(): Promise<void> {
    const { journal, gateStream, clock } = this.#options;
    for await (const record of journal.read({ stream: this.#stream })) {
      const event = decodeDeskEvent(record);
      if (event.type === "opened") {
        throw new GauntletError(
          "denied",
          `${this.#stream} belongs to a strategy. Agents get a desk of their own`,
        );
      }
      this.#known.apply(event);
      if (event.type === "order" || event.type === "admitted") {
        this.#charges.take(event.charges ?? [], event.t);
      }
      if (event.type === "tainted") this.#taints.restore(event);
    }
    const filled = await readFilled(journal, gateStream);
    this.#unsubscribe = journal.subscribe((record) => this.#hear(record));
    const open = new Map(
      [...this.#known.entries()]
        .filter(
          ([, { state }]) => state === "sending" || state === "unanswered",
        )
        .map(([id, { state }]) => [id, state !== "sending"]),
    );
    if (open.size > 0) {
      const lost = await readLost(
        journal,
        gateStream,
        open,
        clock.now(),
        "ignore",
      );
      for (const answer of lost.answers) await this.#emit(answer);
      for (const [id, ending] of lost.endings) this.#known.end(id, ending);
    }
    for (const [id, size] of filled) {
      this.#known.fill(id, size);
    }
  }

  close(): Promise<void> {
    return this.#turn.run(async () => this.#unsubscribe());
  }

  // Prices, for one symbol or for all. The names are those of the exchange,
  // and a name is text that somebody else chose.
  async readMarket(caller: Caller, symbol?: string): Promise<Answer> {
    const refused = await this.#admit(caller, "read_market", "read", {
      ...(symbol === undefined ? {} : { symbol }),
    });
    if (refused) return refused;
    const { market, clock } = this.#options;
    await this.taint(caller, "read_market");
    const listed = market
      .instruments()
      .filter((item) => symbol === undefined || item.symbol === symbol)
      .slice(0, MAX_SYMBOLS);
    const now = clock.now();
    const markets = listed.map((item): JsonObject => {
      const book = market.book(item.symbol);
      const [bid, ask] = [book?.bids[0], book?.asks[0]];
      return toJson({
        symbol: printable(item.symbol),
        mark: market.markPrice(item.symbol),
        bid: bid?.price,
        bid_size: bid?.size,
        ask: ask?.price,
        ask_size: ask?.size,
        quote_age_ms: book === undefined ? undefined : now - book.t,
        size_decimals: item.sizeDecimals,
        smallest_notional: item.minNotional,
      }) as JsonObject;
    });
    return { ok: true, untrusted: true, data: { time: now, markets } };
  }

  // For what the session has read elsewhere. See Taints.
  async taint(caller: Caller, by: "read_market" | "run"): Promise<void> {
    checkCaller(caller);
    await this.#taints.add(caller, by, this.#options.clock.now());
  }

  async readPositions(caller: Caller): Promise<Answer> {
    const refused = await this.#admit(caller, "read_positions", "read", {});
    if (refused) return refused;
    const account = this.#options.market.account();
    const own = prefixOf(caller);
    const orders = [...this.#known.entries()]
      .filter(([id, { state }]) => id.startsWith(own) && state === "unanswered")
      .map(([id, { order }]) => ({
        client_id: id.slice(own.length),
        symbol: order.symbol,
      }));
    const data = toJson({
      equity: account.equity,
      free_margin: account.freeMargin,
      positions: account.positions.map((item) => ({
        symbol: item.symbol,
        size: item.size,
        entry_price: item.entryPrice,
        mark: item.markPrice,
        unrealized_pnl: item.unrealizedPnl,
      })),
      unanswered_orders: orders,
    });
    return { ok: true, data: data as JsonObject };
  }

  async readLimits(caller: Caller): Promise<Answer> {
    const refused = await this.#admit(caller, "read_limits", "read", {});
    if (refused) return refused;
    const { limits, limitsDigest } = this.#options.gate;
    const { engaged } = this.#options.gate.killState();
    const data = toJson({
      limits,
      limits_digest: limitsDigest,
      kill_switch: { engaged },
    });
    return { ok: true, data: data as JsonObject };
  }

  // What proposeOrder would say now. It takes nothing and places nothing.
  checkOrder(caller: Caller, proposal: Proposal): Promise<Answer> {
    return this.#turn.run(async () => {
      const refused = await this.#admit(caller, "check_order", "read", {});
      if (refused) return refused;
      const order = orderOf(caller, proposal);
      const known = this.#known.get(order.clientId);
      const { problems } = this.#ask(caller, proposal, order, known?.held);
      const { decision, found } = this.#preview(order);
      const all = [
        ...problems,
        ...this.#waiting(order),
        ...(known && !sameOrder(known.order, order) ? [reused(proposal)] : []),
        ...found,
      ];
      return {
        ok: true,
        data: {
          would_be_accepted: all.length === 0,
          problems: told(all),
          risk_decision: decision.id,
        },
      };
    });
  }

  // One client id is one order. Asking again with the same id and the same
  // order gives the answer of the first time, so a retry after a timeout is
  // safe, and it is the only safe retry.
  proposeOrder(caller: Caller, proposal: Proposal): Promise<Answer> {
    return this.#turn.run(() => this.#propose(caller, proposal));
  }

  // An agent has a name for its own orders only. There is none for an order
  // of somebody else.
  cancelOrder(caller: Caller, clientId: string): Promise<Answer> {
    return this.#turn.run(async () => {
      const refused = await this.#admit(caller, "cancel_order", "write", {
        client_id: clientId,
      });
      if (refused) return refused;
      const id = `${prefixOf(caller)}${clientId}`;
      const known = this.#known.get(id);
      if (known === undefined || known.state === "unsent") {
        return this.#refuse(caller, "cancel_order", { client_id: clientId }, [
          {
            check: "ownership",
            detail: "you have no order with this client id",
          },
        ]);
      }
      const over =
        known.state === "refused"
          ? "it was refused"
          : known.state === "answered" && !RESTS.has(known.status ?? "")
            ? `it has ended: ${known.status}`
            : undefined;
      if (over !== undefined && known.status !== "cancelled") {
        return this.#refuse(caller, "cancel_order", { client_id: clientId }, [
          { check: "not-open", detail: `there is nothing to cancel, ${over}` },
        ]);
      }
      const { clock, gate } = this.#options;
      const { principal } = caller;
      await this.#emit({
        type: "cancel",
        t: clock.now(),
        principal,
        clientId: id,
      });
      try {
        await gate.cancel(id);
      } catch (error) {
        if (!isGauntletError(error, "not-found")) {
          return problemsAnswer([{ check: "venue", detail: messageOf(error) }]);
        }
      }
      // It may have filled while the cancel was on its way.
      const cancelled = this.#known.get(id)?.status !== "filled";
      return { ok: true, data: { client_id: clientId, cancelled } };
    });
  }

  // Anybody may stop the desk, and no policy is asked. It does not wait for
  // an order that is on its way.
  async engageKillSwitch(caller: Caller, reason: string): Promise<Answer> {
    checkCaller(caller);
    const { clock, gate } = this.#options;
    const by = `agent ${caller.principal}`;
    const text = printable(reason).slice(0, MAX_REASON);
    await gate.kill(text, by);
    await this.#emit({ type: "kill", t: clock.now(), by, reason: text });
    return {
      ok: true,
      data: { engaged: true, note: "Only a person can release it." },
    };
  }

  // For a request that is not even the right shape.
  refuseMalformed(
    caller: Caller,
    tool: string,
    args: Json,
    problems: readonly Problem[],
  ): Promise<Answer> {
    checkCaller(caller);
    return this.#refuse(caller, tool, args, problems);
  }

  async #propose(caller: Caller, proposal: Proposal): Promise<Answer> {
    checkCaller(caller);
    const order = orderOf(caller, proposal);
    const id = order.clientId;
    const known = this.#known.get(id);
    if (known && !sameOrder(known.order, order)) {
      return this.#refuse(caller, "propose_order", { ...proposal }, [
        reused(proposal),
      ]);
    }
    if (known && known.state !== "unsent") return this.#report(proposal, known);
    const refused = await this.#admitOrder(caller, proposal, order);
    if (refused) return refused;
    // Nothing is waited for between the last look at the policy and this. The
    // gate looks at the switch now, and again when its decision is written. An
    // order it has taken was asked for before anybody read anything more.
    const { decision, order: placed } = await this.#options.gate.submit(order);
    await this.#emit({
      type: "answer",
      t: this.#options.clock.now(),
      clientId: id,
      decision: decision.id,
      approved: decision.approved,
      problems: placed?.reject
        ? [{ check: "venue", detail: `the venue said ${placed.reject}` }]
        : problemsOf(decision.findings),
      ...(placed === undefined ? {} : { status: placed.status }),
    });
    const answer = this.#report(proposal, this.#known.get(id) as Known);
    if (placed === undefined || !answer.ok) return answer;
    const filled = {
      filled: formatFixed(placed.filled),
      average_price: formatFixed(placed.averagePrice),
    };
    return { ...answer, data: { ...answer.data, ...filled } };
  }

  // Asks the policy until its last answer is the one in the journal, and all
  // that the order takes is taken. Every record is a wait, and in a wait the
  // policy, the session, or another order can change. So the look that lets
  // the order go is one that had nothing to write. It returns the refusal, and
  // an order that is written down can be asked about again after one.
  async #admitOrder(
    caller: Caller,
    proposal: Proposal,
    order: OrderRequest,
  ): Promise<Answer | undefined> {
    const id = order.clientId;
    for (let look = 0; look < MAX_LOOKS; look += 1) {
      const known = this.#known.get(id);
      const { problems, policy, charges } = this.#ask(
        caller,
        proposal,
        order,
        known?.held,
      );
      const blocked = [...problems, ...this.#waiting(order)];
      if (blocked.length > 0) {
        return this.#turnDown(caller, proposal, order, blocked, policy);
      }
      const isWritten = known !== undefined && sameAnswer(known.policy, policy);
      if (isWritten && charges.length === 0) return undefined;
      const t = this.#options.clock.now();
      if (known !== undefined) {
        await this.#emit({
          type: "admitted",
          t,
          clientId: id,
          policy,
          charges,
        });
      } else {
        const { principal } = caller;
        const source = { kind: "agent", principal } as const;
        try {
          await this.#emit(
            { type: "order", t, source, order, policy, charges },
            `order:${id}`,
          );
        } catch (error) {
          // An id from before the ones that are remembered.
          if (!isGauntletError(error, "conflict")) throw error;
          return this.#refuse(caller, "propose_order", { ...proposal }, [
            reused(proposal),
          ]);
        }
      }
      this.#charges.take(charges, t);
    }
    return this.#turnDown(caller, proposal, order, [
      { check: "policy", detail: "the policy keeps changing, ask again" },
    ]);
  }

  // Shows the gate what the policy turned down, so that the answer lists all
  // that is wrong.
  #turnDown(
    caller: Caller,
    proposal: Proposal,
    order: OrderRequest,
    problems: readonly Problem[],
    policy?: PolicyAnswer,
  ): Promise<Answer> {
    const { decision, found } = this.#preview(order);
    return this.#refuse(
      caller,
      "propose_order",
      { ...proposal },
      [...problems, ...found],
      {
        ...(policy === undefined ? {} : { policy }),
        decision: decision.id,
        ...(this.#known.get(order.clientId) ? { unsent: true } : {}),
      },
    );
  }

  #report(proposal: Proposal, known: Known): Answer {
    const { clientId } = proposal;
    if (known.state === "refused")
      return problemsAnswer(known.problems, clientId);
    if (known.state !== "answered") {
      return {
        ok: true,
        data: {
          client_id: clientId,
          status: "unanswered",
          note: "The venue did not answer. The order may exist. Do not send another one for it: ask again with the same client_id.",
        },
      };
    }
    return {
      ok: true,
      data: {
        client_id: clientId,
        status: known.status ?? "unknown",
        ...(known.filled === undefined
          ? {}
          : { filled: formatFixed(known.filled) }),
      },
    };
  }

  // Orders without an answer hold up their symbol for everybody.
  #waiting(order: OrderRequest): readonly Problem[] {
    for (const [id, item] of this.#known.entries()) {
      if (item.state !== "unanswered" || id === order.clientId) continue;
      if (item.order.symbol !== order.symbol) continue;
      return [
        {
          check: "unanswered-order",
          detail: `an earlier order for ${order.symbol} has no answer yet, and it may have been filled`,
        },
      ];
    }
    return [];
  }

  #preview(order: OrderRequest): {
    readonly decision: RiskDecision;
    readonly found: readonly Problem[];
  } {
    const decision = this.#options.gate.check(order);
    return { decision, found: problemsOf(decision.findings) };
  }

  // The policy about an order. Its numbers are for the rules to compare. The
  // order itself is made from the decimals.
  #ask(
    caller: Caller,
    proposal: Proposal,
    order: OrderRequest,
    held?: Held,
  ): {
    readonly policy: PolicyAnswer;
    readonly charges: readonly Charge[];
    readonly problems: readonly Problem[];
  } {
    const mark = this.#options.market.markPrice(order.symbol);
    const size = toNumber(order.size);
    const price = toNumber(order.price);
    const args = {
      client_id: proposal.clientId,
      symbol: order.symbol,
      side: order.side,
      size,
      price,
      notional: size * Math.max(price, mark === undefined ? 0 : toNumber(mark)),
      time_in_force: order.tif,
      reduce_only: order.reduceOnly,
    };
    return this.#evaluate(caller, "propose_order", "spend", args, held);
  }

  #evaluate(
    caller: Caller,
    tool: string,
    toolEffect: ToolEffect,
    args: JsonObject,
    held?: Held,
  ): {
    readonly policy: PolicyAnswer;
    readonly charges: readonly Charge[];
    readonly problems: readonly Problem[];
  } {
    checkCaller(caller);
    const { policy: engine, clock, labels } = this.#options;
    const now = clock.now();
    const decision: Decision = engine.evaluate({
      server: SERVER,
      tool,
      toolEffect,
      args,
      principal: caller.principal,
      session: caller.session,
      taint: this.#taints.has(caller) ? "untrusted" : "trusted",
      now,
      labels: labels ?? {},
    });
    const { effect, rule, reason, policy } = decision;
    const answer: PolicyAnswer = {
      effect,
      ...(rule === undefined ? {} : { rule }),
      reason,
      digest: policy,
    };
    if (effect !== "allow") {
      const detail =
        effect === "ask"
          ? `${reason}. The desk has nobody to ask, so this is a no`
          : reason;
      const problem = { check: "policy", detail: named(rule, detail) };
      return { policy: answer, charges: [], problems: [problem] };
    }
    const quota = this.#charges.quote(decision, tool, caller, now, held);
    return { policy: answer, ...quota };
  }

  // For every call but an order. What it takes from a limit is kept in memory
  // only: a restart forgets how often somebody looked.
  async #admit(
    caller: Caller,
    tool: string,
    effect: ToolEffect,
    args: JsonObject,
  ): Promise<Answer | undefined> {
    const { policy, charges, problems } = this.#evaluate(
      caller,
      tool,
      effect,
      args,
    );
    if (problems.length > 0) {
      return this.#refuse(caller, tool, args, problems, { policy });
    }
    this.#charges.take(charges, this.#options.clock.now());
    return undefined;
  }

  async #refuse(
    caller: Caller,
    tool: string,
    request: Json,
    problems: readonly Problem[],
    more: {
      readonly policy?: PolicyAnswer;
      readonly decision?: string;
      readonly unsent?: true;
    } = {},
  ): Promise<Answer> {
    const clientId =
      typeof request === "object" && request !== null && "clientId" in request
        ? request.clientId
        : undefined;
    await this.#emit({
      type: "refused",
      t: this.#options.clock.now(),
      principal: caller.principal,
      tool,
      ...(typeof clientId === "string"
        ? { clientId: clientId.slice(0, MAX_REQUEST) }
        : {}),
      problems,
      request: JSON.stringify(request).slice(0, MAX_REQUEST),
      ...more,
    });
    return problemsAnswer(
      problems,
      typeof clientId === "string" ? clientId : undefined,
    );
  }

  #hear(record: JournalRecord): void {
    if (record.stream !== this.#options.gateStream) return;
    const item = gateRecordOf(record);
    if (item?.type === "ended") {
      this.#known.end(item.clientId, item.ending, item.filled);
    }
  }

  async #emit(event: DeskEvent, key?: string): Promise<void> {
    await this.#options.journal.append([
      encodeDeskEvent(this.#stream, event, key),
    ]);
    this.#known.apply(event);
  }
}

function checkCaller({ principal, session }: Caller): void {
  if (PRINCIPAL.test(principal) && session.length <= 200) return;
  throw new GauntletError(
    "invalid-argument",
    "a principal is 1 to 32 of a-z, 0-9, and ._-",
  );
}

function prefixOf(caller: Caller): string {
  return `agent/${caller.principal}/`;
}

function orderOf(caller: Caller, proposal: Proposal): OrderRequest {
  checkCaller(caller);
  const { clientId, symbol, side, size, price, tif, reduceOnly } = proposal;
  return {
    clientId: `${prefixOf(caller)}${clientId}`,
    symbol,
    side,
    size: fixed(size),
    price: fixed(price),
    tif,
    reduceOnly,
  };
}

function sameAnswer(a: PolicyAnswer | undefined, b: PolicyAnswer): boolean {
  return a?.digest === b.digest && a.rule === b.rule && a.effect === b.effect;
}

function reused({ clientId }: Proposal): Problem {
  return {
    check: "client-id-reused",
    detail: `${clientId} is the client id of another order of yours. A new order needs a new id`,
  };
}

function named(rule: string | undefined, detail: string): string {
  return rule === undefined ? detail : `rule ${rule}: ${detail}`;
}

// The reason for the kill switch can be the words of another agent, which may
// have read anything. It is in the journal for people, and no agent gets it.
function told(problems: readonly Problem[]): Json {
  return toJson(
    problems.map((problem) =>
      problem.check === "kill-switch"
        ? { check: problem.check, detail: "engaged" }
        : problem,
    ),
  );
}

function problemsAnswer(
  problems: readonly Problem[],
  clientId?: string,
): Answer {
  return {
    ok: false,
    data: {
      refused: true,
      ...(clientId === undefined ? {} : { client_id: clientId }),
      problems: told(problems),
      ...(clientId === undefined
        ? {}
        : {
            note: "Nothing was placed. A corrected order needs a new client_id.",
          }),
    },
  };
}
