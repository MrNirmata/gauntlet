import type { Clock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import type { JsonObject } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import type { Journal } from "../journal/types.ts";
import type { Decision } from "../policy/types.ts";
import {
  type Above,
  type ChildOutcome,
  type Children,
  childAgentOf,
  isReadResult,
  type ReadyAgent,
} from "./agent.ts";
import { decide, denied, refuse } from "./authorize.ts";
import { approvalId, callDigest, judgeCall, type ReadyTool } from "./calls.ts";
import {
  bothDecisions,
  type Charges,
  checkCharges,
  NO_CHARGES,
  NOTHING_PAID,
  type Paid,
  sameDecision,
  sumCharges,
} from "./charges.ts";
import type { DataOf, RunEvent, Spent } from "./events.ts";
import {
  hiddenPatterns,
  isRefusal,
  plainResult,
  readStored,
  type StoredResult,
  settle,
  shortest,
  storeResult,
} from "./execute.ts";
import type { Stop } from "./limits.ts";
import type { RunLog } from "./run-log.ts";
import type { Call, RunState } from "./state.ts";
import { errorText } from "./text.ts";
import type { Tool, ToolContext, ToolResult } from "./types.ts";

// Calls of one response that are looked at. The rest get an error.
const MAX_CALLS_PER_STEP = 64;
// How often one call is started before a person has to look at it. A call that
// takes the process down with it would otherwise do so for ever.
const MAX_ATTEMPTS = 4;

export type CallStepDeps = {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly cleanupMs: number;
  readonly approvalMs: number;
  readonly toolTimeoutMs: number;
  readonly maxParallel: number;
  readonly maxDepth: number;
  readonly children: Children;
};

export type CallSignals = {
  // Fires for everything that is under way.
  readonly abort: AbortSignal;
  readonly childCancel: AbortSignal;
  readonly childStop: AbortSignal;
  readonly drain?: AbortSignal | undefined;
};

export type Pause = {
  readonly pause: DataOf<"run.paused">["reason"];
  readonly until?: number;
};

type Verdict = "ready" | "settled" | "blocked" | Stop;
type Cleared = { readonly tool: ReadyTool; readonly args: JsonObject };

// Takes the calls of the last response from the request to the result. A
// driver has one, and calls it again until every call is done.
export class CallStep {
  readonly #deps: CallStepDeps;
  readonly #log: RunLog;
  readonly #ready: ReadyAgent;
  readonly #signals: CallSignals;
  readonly #above: Above;
  // Calls that may start, with the arguments that were checked.
  readonly #cleared = new Map<string, Cleared>();
  #childPause: Extract<ChildOutcome, { kind: "suspended" }> | undefined;

  constructor(
    deps: CallStepDeps,
    log: RunLog,
    ready: ReadyAgent,
    signals: CallSignals,
    above: Above,
  ) {
    this.#deps = deps;
    this.#log = log;
    this.#ready = ready;
    this.#signals = signals;
    this.#above = above;
  }

  // The calls of one response, in order. Reads that follow each other run
  // together. Everything else has the run to itself.
  async run(state: RunState): Promise<Stop | Pause | undefined> {
    if (state.stop === "refusal") {
      return { stop: "refusal", detail: "the model refused" };
    }
    const open = state.calls.filter((call) => call.phase !== "done");
    const starting: string[] = [];
    let blocked = false;
    for (const call of this.#group(open)) {
      const verdict = await this.#clear(call);
      if (this.#signals.abort.aborted) return undefined;
      if (typeof verdict === "object") return verdict;
      if (verdict === "ready") starting.push(call.id);
      if (verdict === "blocked") blocked = true;
    }
    if (starting.length > 0) await this.#start(starting);
    else if (blocked) {
      const pause = this.#childPause;
      this.#childPause = undefined;
      const until = pause?.until;
      return {
        pause: pause?.reason ?? "person",
        ...(until === undefined ? {} : { until }),
      };
    }
    return undefined;
  }

  #group(open: readonly Call[]): readonly Call[] {
    const reads = (call: Call): boolean => {
      const tool = this.#ready.tools.get(call.part.name)?.tool;
      // A child run is given what is left of all limits and has it to itself.
      // Two at once could each use it up.
      return tool?.effect === "read" && !childAgentOf(tool);
    };
    const end = open.findIndex((call) => !reads(call));
    const count = end === -1 ? open.length : Math.max(1, end);
    return open.slice(0, Math.min(count, this.#deps.maxParallel));
  }

  // Brings a call to where it may start, has a result, or needs someone.
  async #clear(call: Call): Promise<Verdict> {
    switch (call.phase) {
      case "new":
        return this.#judge(call);
      case "asked":
        return this.#checkApproval(call);
      case "approved":
      case "authorized":
        return this.#clearAgain(call);
      case "started":
        await this.#doubt(
          call,
          "the worker that started it stopped before it had the answer",
        );
        return this.#settleDoubt(this.#call(call.id));
      case "doubt":
        return this.#settleDoubt(call);
      case "suspended":
        return this.#childPause ? "blocked" : this.#clearAgain(call);
      default:
        return "settled";
    }
  }

  async #judge(call: Call): Promise<Verdict> {
    const ready = this.#ready;
    const { state } = this.#log;
    const reject = async (
      problem: DataOf<"call.rejected">["problem"],
      text: string,
    ): Promise<Verdict> => {
      await this.#log.own((_, epoch) => [
        {
          type: "call.rejected",
          data: { epoch, call: call.id, problem, text },
        },
      ]);
      return "settled";
    };
    // Whatever a cut-off response holds, its last call may be missing its
    // end, and a call before it was made by a model that had more to say.
    if (state.stop !== "tool-calls" && state.stop !== "end") {
      return reject(
        "cut-off",
        "Not run: the response was cut off before it was complete. Send the call again, in a shorter response.",
      );
    }
    if (
      state.calls.findIndex((item) => item.id === call.id) >= MAX_CALLS_PER_STEP
    ) {
      return reject(
        "too-many",
        `Not run: a response can make at most ${MAX_CALLS_PER_STEP} calls.`,
      );
    }
    const judged = judgeCall(call, ready.tools, ready.maxArgumentBytes);
    if (!judged.ok) return reject(judged.problem, judged.text);
    const { tool, args } = judged;
    if (childAgentOf(tool.tool) && state.depth >= this.#deps.maxDepth) {
      return reject(
        "depth",
        `Not run: agents may start agents ${this.#deps.maxDepth} deep, and this one is at the end.`,
      );
    }
    const waiting = state.calls.filter(
      (item) => item.phase === "authorized" && item.attempt === 0,
    ).length;
    if (state.toolCalls + waiting >= state.limits.maxToolCalls) {
      return {
        stop: "tool-call-limit",
        detail: `all ${state.limits.maxToolCalls} tool calls are used`,
      };
    }
    const decision = await this.#decide(tool, args);
    if (!decision) return "settled";
    const digest = this.#digest(call, tool, args);
    const { taint } = state;
    await this.#log.own((now, epoch) => {
      if (now.cancel) return [];
      const id = call.id;
      const final = this.#charge(now, NOTHING_PAID, decision);
      const requested: RunEvent = {
        type: "call.requested",
        data: {
          epoch,
          call: id,
          tool: tool.tool.spec.name,
          effect: tool.tool.effect,
          taint,
          digest,
        },
      };
      if (final.effect === "deny") {
        return [requested, denied(epoch, id, final)];
      }
      return final.effect === "ask"
        ? [requested, this.#askFor(epoch, id, digest, final)]
        : [
            requested,
            {
              type: "call.authorized",
              data: { epoch, call: id, decision: final },
            },
          ];
    });
    return this.#verdict(call.id, { tool, args });
  }

  async #checkApproval(call: Call): Promise<Verdict> {
    const { approval } = call;
    if (approval && this.#deps.clock.now() <= approval.until) return "blocked";
    await this.#log.own((state, epoch) => {
      const now = state.calls.find((item) => item.id === call.id);
      return now?.phase === "asked" && now.approval
        ? [
            {
              type: "approval.expired",
              data: { epoch, approval: now.approval.id },
            },
          ]
        : [];
    });
    return "settled";
  }

  // A call that was allowed before a pause or by a person. The call has to be
  // the one that was looked at, and the policy still has its say: a yes from
  // yesterday does not outlive a rule from today.
  async #clearAgain(call: Call): Promise<Verdict> {
    const ready = this.#ready;
    const id = call.id;
    const deny = async (
      reason: string,
      by: Decision | undefined = call.decision,
    ): Promise<Verdict> => {
      const decision = refuse(by, reason);
      if (call.phase === "doubt" || call.phase === "suspended") {
        return this.#giveUp(call, reason);
      }
      await this.#log.own((_, epoch) => [denied(epoch, id, decision)]);
      return "settled";
    };
    const judged = judgeCall(call, ready.tools, ready.maxArgumentBytes);
    if (!judged.ok)
      return deny("the tool was changed after the call was allowed");
    const { tool, args } = judged;
    const digest = this.#digest(call, tool, args);
    if (digest !== call.digest) {
      return deny(
        "the tool or the arguments are not the ones that were allowed",
      );
    }
    const { approval } = call;
    const now = this.#deps.clock.now();
    if (call.phase === "approved" && approval && now > approval.until) {
      return deny("the approval ran out before the call could start");
    }
    const decision = await this.#decide(tool, args);
    if (!decision) return "settled";
    if (decision.effect === "deny") return deny(decision.reason, decision);
    const yes = approval?.by === undefined ? undefined : approval;
    if (decision.effect === "ask" && !yes) {
      if (call.phase !== "authorized") {
        return this.#giveUp(call, "the policy now asks for a person");
      }
      await this.#log.own((state, epoch) =>
        state.cancel ? [] : [this.#askFor(epoch, id, digest, decision)],
      );
      return this.#verdict(id, { tool, args });
    }
    // What the call has to keep to now. The person who said yes did so under
    // the decision of that time, so that one holds as well.
    const wanted =
      yes && call.decision ? bothDecisions(call.decision, decision) : decision;
    const paid = call.paid ?? NOTHING_PAID;
    const { state } = this.#log;
    const below = await this.#deps.children.charges(state, call);
    const final = this.#charge(state, paid, wanted, below);
    if (final.effect === "deny") return deny(final.reason, final);
    const isNew =
      call.phase === "approved" ||
      !call.decision ||
      !sameDecision(call.decision, final);
    // The timeout, the cuts, and what is hidden are read from the record, so
    // the call cannot start under a decision that is not in it.
    if (isNew) {
      await this.#log.own((state, epoch) =>
        state.cancel
          ? []
          : [
              {
                type: "call.authorized",
                data: {
                  epoch,
                  call: id,
                  decision: final,
                  ...(yes ? { approval: yes.id } : {}),
                },
              },
            ],
      );
      if (this.#log.state.cancel) return "settled";
    }
    this.#cleared.set(id, { tool, args });
    return "ready";
  }

  // The call may have happened. What to do was settled when it was started,
  // by the tool.
  async #settleDoubt(call: Call): Promise<Verdict> {
    if (call.doubt?.handling === "halt") return "blocked";
    const isChild = this.#isChild(call);
    if (call.attempt >= MAX_ATTEMPTS && !isChild) {
      return this.#giveUp(
        call,
        `it was started ${call.attempt} times and never answered`,
      );
    }
    const verdict = await this.#clearAgain(call);
    if (verdict !== "ready" || call.doubt?.handling !== "reconcile") {
      return verdict;
    }
    // With the decision that was just made.
    const current = this.#call(call.id);
    const { tool, args } = this.#cleared.get(call.id) as Cleared;
    const { reconcile } = tool.tool;
    if (!reconcile) return this.#giveUp(current, "the tool cannot be asked");
    const settled = await settle(
      (signal) =>
        reconcile.call(tool.tool, args, this.#context(current, signal)),
      this.#callLimits(current, tool.tool),
    );
    if (settled.kind === "value" && settled.value === undefined) return "ready";
    this.#cleared.delete(call.id);
    if (settled.kind === "value") {
      const result = this.#store(current, settled.value);
      await this.#finish(current, "reconcile", result);
      return "settled";
    }
    if (
      settled.kind === "never" ||
      (settled.kind === "silent" && settled.after === "abort")
    ) {
      return "settled";
    }
    return this.#giveUp(
      current,
      settled.kind === "threw"
        ? `the tool was asked and failed: ${this.#errorOf(current, settled.error)}`
        : "the tool was asked and did not answer",
    );
  }

  // Nothing here can find out. A read has nothing to find out, and of a child
  // run everything is known: it is ended, and what it used is counted.
  async #giveUp(call: Call, why: string): Promise<Verdict> {
    const { state } = this.#log;
    const spent = await this.#deps.children.cancel(state, call, why);
    if (spent || this.#isChild(call)) {
      const text = `No result: ${why}.`;
      await this.#finish(call, "runtime", plainResult(text, true), spent);
      return "settled";
    }
    if (call.effect === "read") {
      await this.#finish(
        call,
        "runtime",
        plainResult(`The call gave no answer: ${why}.`, true),
      );
      return "settled";
    }
    await this.#doubt(call, why, "halt");
    return "blocked";
  }

  // The record that a call begins is durable before the tool hears of it. A
  // call that is under way when the process dies is then always known.
  async #start(ids: readonly string[]): Promise<void> {
    const state = await this.#log.own((now, epoch) => {
      if (now.cancel || this.#signals.abort.aborted) return [];
      return now.calls
        .filter((call) => ids.includes(call.id))
        .map((call): RunEvent => {
          const { tool } = this.#ready.tools.get(call.part.name) as ReadyTool;
          return {
            type: "call.started",
            data: {
              epoch,
              call: call.id,
              attempt: call.attempt + 1,
              key: this.#key(call),
              inDoubt: tool.inDoubt,
              timeoutMs: this.#timeout(call, tool),
            },
          };
        });
    });
    const started = state.calls.filter(
      (call) => ids.includes(call.id) && call.phase === "started",
    );
    // A worker that slept past its lease may have been replaced. Writing to
    // the stream is how it finds out.
    while (started.length > 0 && !this.#log.isLeaseLive()) {
      await this.#log.renew();
    }
    const done = await Promise.allSettled(
      started.map((call) => this.#execute(call)),
    );
    for (const outcome of done) {
      if (outcome.status === "rejected") throw outcome.reason;
    }
  }

  async #execute(call: Call): Promise<void> {
    const { tool, args } = this.#cleared.get(call.id) as Cleared;
    this.#cleared.delete(call.id);
    if (childAgentOf(tool.tool)) return this.#executeChild(call, tool, args);
    const settled = await settle<unknown>(
      isReadResult(tool.tool)
        ? () => this.#readResult(call, args)
        : (signal) => tool.tool.execute(args, this.#context(call, signal)),
      this.#callLimits(call, tool.tool),
    );
    if (settled.kind === "value") {
      return this.#finish(call, "execute", this.#store(call, settled.value));
    }
    if (settled.kind === "never") {
      const text = "Not run: the run was stopped first.";
      return this.#finish(call, "runtime", plainResult(text, true));
    }
    const isRead = call.effect === "read";
    if (settled.kind === "threw" && (isRead || isRefusal(settled.error))) {
      const text = `The tool failed: ${this.#errorOf(call, settled.error)}`;
      return this.#finish(call, "execute", plainResult(text, true, true));
    }
    const aborted = settled.kind === "silent" && settled.after === "abort";
    if (isRead) {
      // A read that was stopped is made again when the run goes on.
      if (aborted) return;
      const text = `The call gave no answer in ${this.#timeout(call, tool.tool)}ms.`;
      return this.#finish(call, "runtime", plainResult(text, true));
    }
    const why =
      settled.kind === "threw"
        ? `the tool failed and did not say whether it took effect: ${this.#errorOf(call, settled.error)}`
        : aborted
          ? "the run was stopped before the tool answered"
          : "the tool did not answer in time";
    await this.#doubt(call, why);
  }

  async #doubt(
    call: Call,
    why: string,
    handling = handlingOf(call),
  ): Promise<void> {
    const { id, attempt } = call;
    await this.#log.own((_, epoch) => [
      {
        type: "call.in-doubt",
        data: { epoch, call: id, attempt, why, handling },
      },
    ]);
  }

  async #executeChild(
    call: Call,
    tool: ReadyTool,
    args: JsonObject,
  ): Promise<void> {
    const outcome = await this.#deps.children.run(
      { state: this.#log.state, ready: this.#ready, above: this.#above },
      call,
      tool.tool,
      args,
      {
        cancel: this.#signals.childCancel,
        stop: this.#signals.childStop,
        drain: this.#signals.drain,
      },
    );
    if (outcome.kind === "ended") {
      const result = this.#store(call, outcome.result);
      return this.#finish(call, "execute", result, outcome.spent);
    }
    this.#childPause = outcome;
    await this.#log.own((_, epoch) => [
      {
        type: "call.suspended",
        data: { epoch, call: call.id, child: outcome.child },
      },
    ]);
  }

  async #finish(
    call: Call,
    source: DataOf<"call.finished">["source"],
    result: StoredResult,
    spent?: Spent,
  ): Promise<void> {
    await this.#log.own((_, epoch) => [
      {
        type: "call.finished",
        data: {
          epoch,
          call: call.id,
          attempt: call.attempt,
          source,
          ...result,
          ...(spent ? { spent } : {}),
        },
      },
    ]);
  }

  #readResult(call: Call, args: JsonObject): Promise<ToolResult> {
    return readStored(
      this.#deps.journal,
      this.#log.state,
      args,
      call.decision?.obligations ?? [],
      this.#ready.resultChars,
    );
  }

  #errorOf(call: Call, error: unknown): string {
    return errorText(error, hiddenPatterns(call.decision?.obligations ?? []));
  }

  #call(id: string): Call {
    const call = this.#log.state.calls.find((item) => item.id === id);
    if (!call) throw new GauntletError("internal", `call ${id} is gone`);
    return call;
  }

  // Where a call stands after its decision was written, or was not because
  // the run was cancelled in between.
  #verdict(id: string, cleared: Cleared): Verdict {
    const call = this.#log.state.calls.find((item) => item.id === id);
    if (call?.phase === "asked") return "blocked";
    if (call?.phase !== "authorized") return "settled";
    this.#cleared.set(id, cleared);
    return "ready";
  }

  #isChild(call: Call): boolean {
    const tool = this.#ready.tools.get(call.part.name)?.tool;
    return tool !== undefined && childAgentOf(tool) !== undefined;
  }

  #key(call: Call): string {
    return `${this.#log.runId}:${call.id}`;
  }

  #digest(call: Call, tool: ReadyTool, args: JsonObject): string {
    const { runId, spec } = this.#log.state;
    const run = { runId, principal: spec.principal };
    return callDigest(run, call.id, tool, args);
  }

  #context(call: Call, signal: AbortSignal): ToolContext {
    return {
      runId: this.#log.runId,
      session: this.#above.session,
      untrusted: this.#log.state.taint === "untrusted",
      callId: call.id,
      idempotencyKey: this.#key(call),
      signal,
    };
  }

  #timeout(call: Call, tool: Tool): number {
    const own = tool.timeoutMs ?? this.#deps.toolTimeoutMs;
    return shortest(own, call.decision?.obligations ?? []);
  }

  #callLimits(call: Call, tool: Tool) {
    return {
      clock: this.#deps.clock,
      timeoutMs: this.#timeout(call, tool),
      cleanupMs: this.#deps.cleanupMs,
      signal: this.#signals.abort,
    };
  }

  #store(call: Call, value: unknown): StoredResult {
    return storeResult(
      value,
      call.decision?.obligations ?? [],
      this.#ready.resultChars,
    );
  }

  #decide(tool: ReadyTool, args: JsonObject): Promise<Decision | undefined> {
    const { state } = this.#log;
    return decide(
      this.#ready.authorize,
      {
        server: "runtime",
        tool: tool.tool.spec.name,
        toolEffect: tool.tool.effect,
        args,
        principal: state.spec.principal,
        session: this.#above.session,
        taint: state.taint,
        now: this.#deps.clock.now(),
        labels: state.spec.labels,
      },
      this.#signals.abort,
    );
  }

  #charge(
    state: RunState,
    paid: Paid,
    decision: Decision,
    below: Charges = NO_CHARGES,
  ): Decision {
    for (const item of decision.obligations) {
      if (item.kind !== "log") continue;
      this.#deps.logger[item.level]("the policy asks to log a call", {
        run: state.runId,
        rule: decision.rule,
        effect: decision.effect,
      });
    }
    if (decision.effect === "deny") return decision;
    const now = this.#deps.clock.now();
    const tree = sumCharges([this.#above.charges, state.charges, below]);
    const over = checkCharges(tree, paid, decision.obligations, now);
    return over === undefined ? decision : refuse(decision, over);
  }

  #askFor(
    epoch: number,
    call: string,
    digest: string,
    decision: Decision,
  ): RunEvent {
    return {
      type: "approval.requested",
      data: {
        epoch,
        call,
        approval: approvalId(digest),
        digest,
        decision,
        until: this.#deps.clock.now() + this.#deps.approvalMs,
      },
    };
  }
}

function handlingOf(call: Call): "retry" | "reconcile" | "halt" {
  return call.effect === "read" ? "retry" : (call.inDoubt ?? "halt");
}
