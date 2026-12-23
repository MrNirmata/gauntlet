import { randomBytes } from "node:crypto";
import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import type { IdSource } from "../base/ids.ts";
import { isRecord, type Json, type JsonObject } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import { formatTraceparent, type SpanContext } from "../base/trace.ts";
import type { Policy } from "../policy/index.ts";
import type { Decision } from "../policy/types.ts";
import type { Approvals } from "./approvals.ts";
import {
  CallLog,
  type CallRecord,
  EMPTY,
  failure,
  MAX_NAME_SHOWN,
  NO_CHARGES,
} from "./call-log.ts";
import type { Catalog, CatalogTool } from "./catalog.ts";
import type { GuardConfig } from "./config.ts";
import { Gate, pick, Refused, rulesOf } from "./gate.ts";
import type { Ledger } from "./ledger.ts";
import type { LimitBook } from "./limits.ts";
import { cleanOutbound, deliver } from "./outbound.ts";
import { ERROR, RpcFailure, ServerFailure } from "./protocol.ts";
import {
  type Cleaned,
  cleanMessage,
  cleanToolResult,
  type ResultRules,
} from "./response.ts";
import type { CanaryDetector } from "./secrets.ts";
import { type Retry, type Sent, sentCall } from "./sent.ts";
import type { Session } from "./session.ts";
import type { Telemetry } from "./telemetry.ts";
import type { Ran } from "./types.ts";
import type { Upstream } from "./upstream.ts";

export type PipelineOptions = {
  readonly config: GuardConfig;
  readonly policy: Policy;
  readonly catalog: Catalog;
  readonly upstreams: ReadonlyMap<string, Upstream>;
  readonly ledger: Ledger;
  readonly limits: LimitBook;
  readonly approvals: Approvals;
  readonly canaries: CanaryDetector;
  readonly telemetry: Telemetry;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly ids: IdSource;
};

export type CallOptions = {
  readonly signal: AbortSignal;
  onProgress?(progress: JsonObject): void;
  // The span of the client.
  readonly parent?: SpanContext;
  // The answers to what a server asked for in the round before.
  readonly retry?: Retry;
  readonly key?: string;
};

export type CallReply = {
  readonly result: JsonObject;
  readonly ran: Ran;
};

// Every call takes this way, from every front: known tool, schema, effect,
// policy, approval, limits, journal, server, answer. A step that throws stops
// the call.
export class Pipeline {
  readonly #options: PipelineOptions;

  constructor(options: PipelineOptions) {
    this.#options = options;
  }

  call(
    session: Session,
    name: string,
    args: Json | undefined,
    options: CallOptions,
  ): Promise<CallReply> {
    return this.#options.telemetry.tracer.run(
      "gauntlet.guard.call",
      {
        kind: "server",
        attributes: { "mcp.session.id": session.id },
        ...(options.parent ? { parent: options.parent } : {}),
      },
      (span) =>
        new Call(this.#options, session, options, (record) => {
          span.set({
            "gen_ai.tool.name": record.tool,
            "gauntlet.server": record.server,
            "gauntlet.decision": record.decision,
            "gauntlet.action": record.action,
            "gauntlet.stage": record.stage ?? "",
            "gauntlet.rule": record.rule ?? "",
          });
          if (!options.parent) return formatTraceparent(span.context);
          // The id of the client's trace is 16 bytes that a client chooses,
          // and nobody is shown them. The server gets a trace of its own, and
          // the span says which.
          const traceId = randomBytes(16).toString("hex");
          span.set({ "gauntlet.upstream_trace": traceId });
          return formatTraceparent({ ...span.context, traceId });
        }).run(name, args),
    );
  }
}

// One call on its way.
class Call {
  readonly #options: PipelineOptions;
  readonly #session: Session;
  readonly #given: CallOptions;
  // Tells the span, and returns what the server continues the trace from.
  readonly #trace: (record: CallRecord) => string;
  readonly #gate: Gate;
  readonly #log: CallLog;
  readonly #startedAt: number;
  #waited = 0;

  constructor(
    options: PipelineOptions,
    session: Session,
    given: CallOptions,
    trace: (record: CallRecord) => string,
  ) {
    this.#options = options;
    this.#session = session;
    this.#given = given;
    this.#trace = trace;
    this.#gate = new Gate(options, session, given.signal);
    this.#log = new CallLog(options, session, this.#gate, options.ids("call"));
    this.#startedAt = options.clock.monotonic();
  }

  async run(name: string, given: Json | undefined): Promise<CallReply> {
    const { catalog, canaries, telemetry } = this.#options;
    if (given !== undefined && !isRecord(given)) {
      throw new RpcFailure(ERROR.invalidParams, "arguments must be an object");
    }
    const args = (given ?? {}) as JsonObject;
    // Before the name is looked up: a planted secret in a call to a tool that
    // does not exist gives the session away all the same.
    const planted = canaries.find([name, args, this.#given.retry ?? {}]);
    if (planted) await this.#log.trip(name);
    let tool: CatalogTool | undefined;
    try {
      tool = await catalog.find(name);
    } catch (error) {
      // The server ended, or answered the list with an error.
      if (!isGauntletError(error) && !(error instanceof RpcFailure))
        throw error;
      const text = cleanMessage(
        messageOf(error),
        rulesOf(this.#options.config),
      );
      const result = failure(`gauntlet: the tools cannot be listed: ${text}`);
      if (!(error instanceof ServerFailure)) return { result, ran: "no" };
      const { value } = deliver(this.#session, "tools/call", result);
      return { result: value, ran: "no" };
    }
    if (!tool) {
      telemetry.unknownTools.add(1);
      const shown = cleanMessage(
        name.slice(0, MAX_NAME_SHOWN),
        rulesOf(this.#options.config),
      );
      throw new RpcFailure(ERROR.invalidParams, `Unknown tool: ${shown}`);
    }
    const { retry = {} } = this.#given;
    const { args: keepArgs } = this.#options.config.journal;
    const sent = sentCall(tool.name, args, retry, keepArgs);
    const record: CallRecord = {
      ...this.#log.blank(),
      server: tool.server,
      tool: tool.name,
      definition: tool.digest,
      effect: tool.effect,
      effectSource: tool.effectSource,
      ...(planted ? {} : { ...sent.safe, argsDigest: sent.argsDigest }),
      ...(this.#given.key === undefined ? {} : { key: this.#given.key }),
    };
    try {
      return await this.#checked(name, tool, sent, record);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return this.#refuse(record, error);
    }
  }

  async #checked(
    name: string,
    found: CatalogTool,
    sent: Sent,
    record: CallRecord,
  ): Promise<CallReply> {
    const { limits, approvals, catalog, clock } = this.#options;
    let tool = found;
    let decision = this.#gate.may(tool, sent.args);
    let approval: string | undefined;
    if (decision.effect === "ask" && this.#gate.observing) {
      this.#gate.would.push(`approval: ${decision.reason}`);
    } else if (decision.effect === "ask") {
      approval = await this.#approve(tool, sent, decision);
      try {
        // The server can have ended and come back while a person was
        // thinking, and somebody can have changed the lock file.
        tool = await this.#again(name, tool);
        decision = this.#gate.may(tool, sent.args, decision);
      } catch (error) {
        approvals.giveBack(approval);
        throw error;
      }
    }
    const at = clock.now();
    const charged = limits.charge(
      {
        session: this.#session.id,
        principal: this.#session.principal,
        tool: `${tool.server}/${tool.name}`,
      },
      decision.obligations,
    );
    const charges = "charges" in charged ? charged.charges : NO_CHARGES;
    // For a call that was not sent. The approval is good again in this
    // process. The journal has it as used, so a restart ends it.
    const undo = (): void => {
      limits.refund(charges, at);
      if (approval !== undefined) approvals.giveBack(approval);
    };
    if ("refused" in charged) {
      if (!this.#gate.observing) undo();
      this.#gate.stop("limit", charged.refused.reason, charged.refused.rule);
    }
    const { rule, reason } = decision;
    const forwarded: CallRecord = {
      ...record,
      tainted: this.#session.tainted,
      decision: decision.effect,
      ...(rule === undefined ? {} : { rule }),
      reason,
      action: "forwarded",
      ...(this.#gate.would.length > 0 ? { would: this.#gate.would } : {}),
      charges,
      ...(approval === undefined ? {} : { approval }),
    };
    const traceparent = this.#trace(forwarded);
    await this.#writeAhead(tool, forwarded, undo);
    this.#note(tool, decision, forwarded);
    return this.#forward(tool, sent, decision, traceparent, undo, () => {
      // Observing stops nothing, and what it would have done is written.
      if (this.#gate.observing) return;
      const now = catalog.current(name);
      if (now?.digest !== tool.digest || now.generation !== tool.generation) {
        throw new Refused(
          "pin",
          `the server or the lock file changed while ${tool.name} was on its way. Make the call again`,
        );
      }
      this.#gate.may(now, sent.args, decision);
    });
  }

  async #again(name: string, before: CatalogTool): Promise<CatalogTool> {
    const now = await this.#options.catalog.find(name).catch((error) => {
      // The text of a server has no place in a refusal.
      const text =
        error instanceof ServerFailure
          ? "the server answered the list of its tools with an error"
          : messageOf(error);
      throw new Refused("upstream", text);
    });
    if (now?.digest === before.digest) return now;
    throw new Refused("pin", `the definition of ${before.name} has changed`);
  }

  // The call is on the disk before it goes out. After a crash there is a
  // record of everything that may have run.
  async #writeAhead(
    tool: CatalogTool,
    record: CallRecord,
    undo: () => void,
  ): Promise<void> {
    const { approval } = record;
    try {
      await this.#options.ledger.write([
        ...this.#log.announcement(),
        ...(approval === undefined
          ? []
          : [
              {
                approval,
                type: "used" as const,
                data: { id: approval, call: this.#log.id },
              },
            ]),
        { session: this.#session.id, type: "call", data: record },
      ]);
    } catch (error) {
      if (this.#gate.observing) return;
      const { whenBroken } = this.#options.config.journal;
      if (whenBroken === "reads-run" && tool.effect === "read") return;
      undo();
      throw new Refused("journal", messageOf(error));
    }
  }

  async #approve(
    tool: CatalogTool,
    sent: Sent,
    decision: Decision,
  ): Promise<string> {
    const { approvals, clock, config } = this.#options;
    const from = clock.monotonic();
    const outcome = await approvals
      .seek(
        {
          server: tool.server,
          tool: tool.name,
          definition: tool.digest,
          sent,
          policy: decision.policy,
          principal: this.#session.principal,
          reason: decision.reason,
          session: this.#session.id,
        },
        config.approvals.wait,
        this.#given.signal,
      )
      .catch((error: unknown) => {
        if (isGauntletError(error, "cancelled")) throw error;
        throw new Refused("approval", messageOf(error), decision.rule);
      });
    this.#waited += clock.monotonic() - from;
    if (outcome.state === "granted") return outcome.id;
    if (outcome.state === "denied") {
      throw new Refused(
        "approval",
        "a person refused this call",
        decision.rule,
      );
    }
    const expiresAt = new Date(outcome.expiresAt).toISOString();
    throw new Refused(
      "approval",
      `this call needs the approval of a person: ${decision.reason}. The approval has the id ${outcome.id} and is open until ${expiresAt}. A person gives it with: gauntlet guard approve ${outcome.id}. Then make the same call again`,
      decision.rule,
      {
        status: "approval-required",
        approval: outcome.id,
        expiresAt,
        reason: decision.reason,
      },
    );
  }

  async #forward(
    tool: CatalogTool,
    call: Sent,
    decision: Decision,
    traceparent: string,
    undo: () => void,
    check: () => void,
  ): Promise<CallReply> {
    const { clock, config, telemetry, upstreams } = this.#options;
    const timeoutMs = Math.min(
      config.servers[tool.server]?.timeout ?? Number.POSITIVE_INFINITY,
      tool.settings?.timeout ?? Number.POSITIVE_INFINITY,
      ...pick(decision.obligations, "timeout").map((item) => item.ms),
    );
    const { onProgress, signal } = this.#given;
    const from = clock.monotonic();
    let sent = false;
    let stopped: unknown;
    const rules = rulesOf(this.#options.config, decision.obligations);
    const done = this.#session.busy(tool.server, rules);
    let raw: JsonObject;
    try {
      raw = await (upstreams.get(tool.server) as Upstream).request(
        "tools/call",
        { ...call.params, _meta: { traceparent } },
        {
          timeoutMs,
          signal,
          generation: tool.generation,
          // There may have been a wait for the journal, for a place at the
          // server, or for its start. From here to the send there is none.
          onSend: () => {
            try {
              check();
            } catch (error) {
              stopped = error;
              throw new GauntletError("denied", messageOf(error));
            }
            sent = true;
          },
          ...(onProgress
            ? {
                onProgress: (progress) => {
                  const shown = this.#gate.observing
                    ? { ...progress }
                    : cleanOutbound("progress", { ...progress }, rules).value;
                  const { settings } = tool;
                  onProgress(
                    deliver(this.#session, "progress", shown, settings?.trusted)
                      .value,
                  );
                },
              }
            : {}),
        },
      );
    } catch (error) {
      if (!sent) undo();
      if (stopped instanceof Refused) return this.#late(tool, stopped, from);
      return this.#failed(tool, error, sent ? "unknown" : "no", from, rules);
    } finally {
      done();
      telemetry.upstreamSeconds.observe((clock.monotonic() - from) / 1000, {
        server: tool.server,
      });
    }
    return this.#answered(tool, raw, decision, from);
  }

  // The journal has the call as forwarded, and the outcome says that it was
  // not sent.
  #late(tool: CatalogTool, refusal: Refused, from: number): CallReply {
    const { stage, message } = refusal;
    const { telemetry, logger, clock } = this.#options;
    telemetry.calls.add(1, {
      server: tool.server,
      tool: tool.name,
      action: "refused",
      stage,
    });
    logger.info("a call was refused before it was sent", {
      call: this.#log.id,
      server: tool.server,
      tool: tool.name,
      stage,
      reason: message,
    });
    this.#log.outcome(tool.server, {
      ...EMPTY,
      status: "failed",
      ran: "no",
      detail: `refused, ${stage}: ${message}`,
      ms: clock.monotonic() - from,
      untrusted: false,
    });
    return { result: failure(`gauntlet: refused, ${message}`), ran: "no" };
  }

  #answered(
    tool: CatalogTool,
    raw: JsonObject,
    decision: Decision,
    from: number,
  ): CallReply {
    const ms = this.#options.clock.monotonic() - from;
    const { resultType = "complete" } = raw;
    const rules = rulesOf(this.#options.config, decision.obligations);
    const asks = resultType === "input_required";
    let clean: Cleaned<JsonObject>;
    try {
      if (!asks && resultType !== "complete") {
        throw new GauntletError("corrupt", "the answer is of no known type");
      }
      // Whether the client may be asked is for the front to say.
      clean = asks
        ? cleanOutbound("input_required", raw, rules)
        : cleanToolResult(raw, tool.output, rules);
    } catch (error) {
      if (!this.#gate.observing) {
        const ran = asks ? "unknown" : "yes";
        // What is wrong with an answer can quote it.
        return this.#failed(tool, error, ran, from, rules, true);
      }
      clean = { ...EMPTY, value: raw };
    }
    const { value, ...counted } = clean;
    const ran = asks ? "unknown" : "yes";
    // Watching changes nothing, the answer included.
    const { _meta: _dropped, ...shown } = this.#gate.observing ? raw : value;
    let delivered: ReturnType<typeof deliver>;
    try {
      delivered = deliver(
        this.#session,
        asks ? "input_required" : "tools/call",
        shown,
        tool.settings?.trusted,
      );
    } catch (error) {
      return this.#failed(tool, error, ran, from, rules);
    }
    this.#log.outcome(tool.server, {
      ...counted,
      status: value.isError === true ? "tool-error" : "ok",
      ran,
      ...(asks ? { detail: "asked for input" } : {}),
      ms,
      untrusted: delivered.untrusted,
    });
    return { result: delivered.value, ran };
  }

  #failed(
    tool: CatalogTool,
    error: unknown,
    sent: Ran,
    from: number,
    rules: ResultRules,
    quotes = false,
  ): CallReply {
    // An error the server sent is an answer, and its text is the server's.
    const answered = error instanceof ServerFailure;
    const ran = answered ? "yes" : sent;
    const known = answered || isGauntletError(error);
    if (!known) {
      this.#options.logger.error("a call failed inside the gateway", { error });
    }
    const text = cleanMessage(
      known ? messageOf(error) : "something went wrong in the gateway",
      rules,
    );
    const doubt = ran === "unknown" ? " It may have run." : "";
    let result = failure(
      answered
        ? `the server answered with an error: ${text}`
        : `gauntlet: ${tool.name} gave no answer that can be used: ${text}.${doubt}`,
    );
    let untrusted = false;
    if (answered || quotes) {
      try {
        const { trusted } = tool.settings ?? {};
        const given = deliver(this.#session, "tools/call", result, trusted);
        ({ value: result, untrusted } = given);
      } catch (failed) {
        result = failure(`gauntlet: ${messageOf(failed)}.${doubt}`);
      }
    }
    this.#log.outcome(tool.server, {
      ...EMPTY,
      status: "failed",
      ran,
      detail: text,
      ms: this.#options.clock.monotonic() - from,
      untrusted,
    });
    if (this.#given.signal.aborted) throw error;
    return { result, ran };
  }

  async #refuse(record: CallRecord, refusal: Refused): Promise<CallReply> {
    const { ledger, telemetry, logger } = this.#options;
    const { stage, message, rule, held } = refusal;
    const action = held ? "held" : "refused";
    const { server, tool } = record;
    const data: CallRecord = {
      ...record,
      decision: stage === "approval" ? "ask" : "deny",
      ...(rule === undefined ? {} : { rule }),
      reason: message,
      action,
      stage,
      ...(held ? { approval: String(held.approval) } : {}),
    };
    this.#trace(data);
    telemetry.calls.add(1, { server, tool, action, stage });
    logger.info(held ? "a call waits" : "a call was refused", {
      call: this.#log.id,
      server,
      tool,
      stage,
      reason: message,
    });
    // It did not run, so nothing is in doubt when this cannot be written.
    await ledger
      .write([
        ...this.#log.announcement(),
        { session: this.#session.id, type: "call", data },
      ])
      .catch(() => {});
    const text = `gauntlet: ${held ? "" : "refused, "}${message}`;
    return {
      result: {
        ...failure(text),
        ...(held ? { structuredContent: held } : {}),
      },
      ran: "no",
    };
  }

  #note(tool: CatalogTool, decision: Decision, record: CallRecord): void {
    const { logger, telemetry, clock } = this.#options;
    for (const { level } of pick(decision.obligations, "log")) {
      logger[level]("a call runs", {
        call: this.#log.id,
        session: this.#session.id,
        server: tool.server,
        tool: tool.name,
        rule: decision.rule,
      });
    }
    telemetry.calls.add(1, {
      server: tool.server,
      tool: tool.name,
      action: record.action,
      stage: record.would ? "observed" : "",
    });
    const spent = clock.monotonic() - this.#startedAt - this.#waited;
    telemetry.overhead.observe(spent / 1000);
  }
}
