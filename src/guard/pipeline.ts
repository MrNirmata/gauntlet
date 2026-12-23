import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import type { IdSource } from "../base/ids.ts";
import { digest, isRecord, type Json, type JsonObject } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import { formatTraceparent, type SpanContext } from "../base/trace.ts";
import type { Policy } from "../policy/index.ts";
import type { Decision, Obligation } from "../policy/types.ts";
import type { Approvals } from "./approvals.ts";
import { argumentProblem } from "./arguments.ts";
import type { Catalog, CatalogTool } from "./catalog.ts";
import type { GuardConfig } from "./config.ts";
import type { Ledger } from "./ledger.ts";
import type { LimitBook } from "./limits.ts";
import { cleanOutbound } from "./outbound.ts";
import { ERROR, RpcFailure } from "./protocol.ts";
import {
  type Cleaned,
  cleanMessage,
  cleanToolResult,
  type ResultRules,
  UNTRUSTED_META,
} from "./response.ts";
import { type CanaryDetector, redactJson } from "./secrets.ts";
import type { Session } from "./session.ts";
import type { Telemetry } from "./telemetry.ts";
import type { Charges, GuardRecords, Ran, Stage } from "./types.ts";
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
  readonly retry?: JsonObject;
  readonly key?: string;
};

export type CallReply = {
  readonly result: JsonObject;
  readonly ran: Ran;
};

type CallRecord = GuardRecords["call"];
type OutcomeRecord = GuardRecords["outcome"];

// Stops a call. The text goes to the model, which can do something about most
// of these, so it is a result that says it is an error and not an error of
// the protocol.
class Refused extends Error {
  readonly stage: Stage;
  readonly rule: string | undefined;
  // For a call that waits for a person.
  readonly held: JsonObject | undefined;

  constructor(stage: Stage, message: string, rule?: string, held?: JsonObject) {
    super(message);
    this.stage = stage;
    this.rule = rule;
    this.held = held;
  }
}

const NO_CHARGES: Charges = { limits: [], budgets: [] };
const MAX_NAME_SHOWN = 128;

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
          return formatTraceparent(span.context);
        }).run(name, args),
    );
  }

  // Resources and prompts. The switch in the configuration decided already.
  // They change nothing on the server, and what they return is read by the
  // model, so they skip the policy and keep the rest.
  passThrough(
    session: Session,
    server: string,
    method: "resources/read" | "prompts/get",
    params: JsonObject,
    options: CallOptions,
  ): Promise<JsonObject> {
    const call = new Call(this.#options, session, options, () => "");
    return call.passThrough(server, method, params);
  }
}

// One call on its way.
class Call {
  readonly #options: PipelineOptions;
  readonly #observing: boolean;
  readonly #session: Session;
  readonly #given: CallOptions;
  // Tells the span, and returns what the server continues the trace from.
  readonly #trace: (record: CallRecord) => string;
  readonly #id: string;
  readonly #startedAt: number;
  // In observe mode, what would have stopped it.
  readonly #would: string[] = [];
  #waited = 0;

  constructor(
    options: PipelineOptions,
    session: Session,
    given: CallOptions,
    trace: (record: CallRecord) => string,
  ) {
    this.#options = options;
    this.#observing = options.config.mode === "observe";
    this.#session = session;
    this.#given = given;
    this.#trace = trace;
    this.#id = options.ids("call");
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
    if (planted) await this.#trip(name);
    let tool: CatalogTool | undefined;
    try {
      tool = await catalog.find(name);
    } catch (error) {
      // The server ended, or answered the list with an error.
      if (!isGauntletError(error) && !(error instanceof RpcFailure))
        throw error;
      const text = cleanMessage(messageOf(error), this.#rules());
      const result = failure(`gauntlet: the tools cannot be listed: ${text}`);
      return { result, ran: "no" };
    }
    if (!tool) {
      telemetry.unknownTools.add(1);
      const shown = cleanMessage(name.slice(0, MAX_NAME_SHOWN), this.#rules());
      throw new RpcFailure(ERROR.invalidParams, `Unknown tool: ${shown}`);
    }
    const safe = redactJson(args);
    const record: CallRecord = {
      ...this.#blank(),
      server: tool.server,
      tool: tool.name,
      definition: tool.digest,
      effect: tool.effect,
      effectSource: tool.effectSource,
      ...(planted ? {} : this.#journaled(safe.value as JsonObject)),
      ...(this.#given.key === undefined ? {} : { key: this.#given.key }),
    };
    try {
      return await this.#checked(name, tool, args, record, safe.count > 0);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return this.#refuse(record, error);
    }
  }

  async #checked(
    name: string,
    tool: CatalogTool,
    args: JsonObject,
    record: CallRecord,
    holdsSecret: boolean,
  ): Promise<CallReply> {
    const { limits, approvals, clock } = this.#options;
    if (this.#session.tripped) {
      throw new Refused(
        "canary",
        "a planted secret was in an argument of this session, and nothing in it runs any more",
      );
    }
    if (tool.blocked) this.#stop("pin", tool.blocked);
    const problem = argumentProblem(tool, args);
    if (problem) this.#stop(problem.stage, problem.reason);
    const upstream = this.#options.upstreams.get(tool.server);
    if (!upstream) {
      throw new GauntletError("internal", `no server ${tool.server}`);
    }
    try {
      upstream.checkOpen();
    } catch (error) {
      throw new Refused("upstream", messageOf(error));
    }

    let decision = this.#decide(tool, args);
    let approval: string | undefined;
    let { generation } = tool;
    if (decision.effect === "ask") {
      approval = await this.#approve(tool, args, record, decision, holdsSecret);
      // A person can take minutes, and the session can have read something in
      // the meantime.
      try {
        decision = this.#decide(tool, args);
        generation = await this.#stillSame(name, tool);
      } catch (error) {
        if (approval !== undefined) approvals.giveBack(approval);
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
    const undo = (): void => {
      limits.refund(charges, at);
      if (approval !== undefined) approvals.giveBack(approval);
    };
    if ("refused" in charged) {
      if (!this.#observing) undo();
      this.#stop("limit", charged.refused.reason, charged.refused.rule);
    }
    const { rule, reason } = decision;
    const forwarded: CallRecord = {
      ...record,
      tainted: this.#session.tainted,
      decision: decision.effect,
      ...(rule === undefined ? {} : { rule }),
      reason,
      action: "forwarded",
      ...(this.#would.length > 0 ? { would: this.#would } : {}),
      charges,
      ...(approval === undefined ? {} : { approval }),
    };
    const traceparent = this.#trace(forwarded);
    await this.#writeAhead(tool, forwarded, undo);
    this.#note(tool, decision, forwarded);
    return this.#forward(
      { ...tool, generation },
      upstream,
      args,
      decision,
      traceparent,
      undo,
    );
  }

  // The server can have ended and come back while a person was thinking.
  async #stillSame(name: string, before: CatalogTool): Promise<number> {
    const now = await this.#options.catalog.find(name).catch((error) => {
      throw new Refused("upstream", messageOf(error));
    });
    if (now?.digest === before.digest) return now.generation;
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
        ...this.#announcement(),
        ...(approval === undefined
          ? []
          : [
              {
                approval,
                type: "used" as const,
                data: { id: approval, call: this.#id },
              },
            ]),
        { session: this.#session.id, type: "call", data: record },
      ]);
    } catch (error) {
      if (this.#observing) return;
      const { whenBroken } = this.#options.config.journal;
      if (whenBroken === "reads-run" && tool.effect === "read") return;
      undo();
      throw new Refused("journal", messageOf(error));
    }
  }

  #decide(tool: CatalogTool, args: JsonObject): Decision {
    const { policy, config, clock } = this.#options;
    const decision = policy.evaluate({
      server: tool.server,
      tool: tool.name,
      toolEffect: tool.effect,
      args,
      principal: this.#session.principal,
      session: this.#session.id,
      taint: this.#session.tainted ? "untrusted" : "trusted",
      now: clock.now(),
      labels: { ...config.labels, effect_source: tool.effectSource },
    });
    if (decision.effect === "deny") {
      this.#stop("policy", decision.reason, decision.rule);
    }
    return decision;
  }

  async #approve(
    tool: CatalogTool,
    args: JsonObject,
    record: CallRecord,
    decision: Decision,
    holdsSecret: boolean,
  ): Promise<string | undefined> {
    const { approvals, clock, config } = this.#options;
    if (this.#observing) {
      this.#would.push(`approval: ${decision.reason}`);
      return undefined;
    }
    const from = clock.monotonic();
    const { retry = {} } = this.#given;
    const subject = {
      server: tool.server,
      tool: tool.name,
      definition: tool.digest,
      // Answers to what the server asked are sent along, so the person who
      // approves has to see them.
      args:
        Object.keys(retry).length > 0 ? { arguments: args, ...retry } : args,
      policy: decision.policy,
      principal: this.#session.principal,
    };
    const outcome = await approvals
      .seek(
        {
          subject,
          session: this.#session.id,
          reason: decision.reason,
          safeArgs: record.args,
          holdsSecret,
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
    upstream: Upstream,
    args: JsonObject,
    decision: Decision,
    traceparent: string,
    undo: () => void,
  ): Promise<CallReply> {
    const { clock, config, telemetry } = this.#options;
    const timeoutMs = Math.min(
      config.servers[tool.server]?.timeout ?? Number.POSITIVE_INFINITY,
      tool.settings?.timeout ?? Number.POSITIVE_INFINITY,
      ...pick(decision.obligations, "timeout").map((item) => item.ms),
    );
    const { onProgress, signal, retry } = this.#given;
    const from = clock.monotonic();
    let sent = false;
    const rules = this.#rules(decision.obligations);
    const done = this.#session.busy(tool.server, rules);
    let raw: JsonObject;
    try {
      raw = await upstream.request(
        "tools/call",
        { name: tool.name, arguments: args, ...retry, _meta: { traceparent } },
        {
          timeoutMs,
          signal,
          generation: tool.generation,
          onSend: () => {
            sent = true;
          },
          ...(onProgress
            ? {
                onProgress: (progress) => {
                  onProgress(
                    this.#observing
                      ? { ...progress }
                      : cleanOutbound("progress", { ...progress }, rules).value,
                  );
                },
              }
            : {}),
        },
      );
    } catch (error) {
      if (!sent) undo();
      return this.#failed(tool, error, sent ? "unknown" : "no", from, rules);
    } finally {
      done();
      telemetry.upstreamSeconds.observe((clock.monotonic() - from) / 1000, {
        server: tool.server,
      });
    }
    return this.#answered(tool, raw, decision, from);
  }

  #answered(
    tool: CatalogTool,
    raw: JsonObject,
    decision: Decision,
    from: number,
  ): CallReply {
    const ms = this.#options.clock.monotonic() - from;
    const { resultType = "complete" } = raw;
    const rules = this.#rules(decision.obligations);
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
      if (!this.#observing) {
        const ran = asks ? "unknown" : "yes";
        return this.#failed(tool, error, ran, from, rules);
      }
      clean = { ...EMPTY, value: raw };
    }
    const untrusted = this.#taint(tool);
    const { value, ...counted } = clean;
    const ran = asks ? "unknown" : "yes";
    this.#outcome(tool.server, {
      ...counted,
      status: value.isError === true ? "tool-error" : "ok",
      ran,
      ...(asks ? { detail: "asked for input" } : {}),
      ms,
      untrusted,
    });
    // Watching changes nothing, the answer included.
    const { _meta: _dropped, ...shown } = this.#observing ? raw : value;
    return { result: untrusted ? marked(shown) : shown, ran };
  }

  #failed(
    tool: CatalogTool,
    error: unknown,
    sent: Ran,
    from: number,
    rules: ResultRules,
  ): CallReply {
    // An error the server sent is an answer, and its text is the server's.
    const answered = error instanceof RpcFailure;
    const ran = answered ? "yes" : sent;
    const known = answered || isGauntletError(error);
    if (!known) {
      this.#options.logger.error("a call failed inside the gateway", { error });
    }
    const text = cleanMessage(
      known ? messageOf(error) : "something went wrong in the gateway",
      rules,
    );
    const untrusted = answered && this.#taint(tool);
    this.#outcome(tool.server, {
      ...EMPTY,
      status: "failed",
      ran,
      detail: text,
      ms: this.#options.clock.monotonic() - from,
      untrusted,
    });
    if (this.#given.signal.aborted) throw error;
    if (answered) {
      const result = failure(`the server answered with an error: ${text}`);
      return { result: untrusted ? marked(result) : result, ran };
    }
    const doubt = ran === "unknown" ? " It may have run." : "";
    const result = failure(
      `gauntlet: ${tool.name} gave no answer that can be used: ${text}.${doubt}`,
    );
    return { result, ran };
  }

  async passThrough(
    server: string,
    method: "resources/read" | "prompts/get",
    params: JsonObject,
  ): Promise<JsonObject> {
    const { upstreams, canaries, ledger, clock, config } = this.#options;
    const upstream = upstreams.get(server);
    if (!upstream) throw new RpcFailure(ERROR.invalidParams, "Unknown server");
    const { retry = {} } = this.#given;
    if (canaries.find([params, retry])) await this.#trip(method);
    const switched = method === "prompts/get" ? "prompts" : "resources";
    if (!config.passThrough[switched]) {
      this.#stop("policy", `${switched} are switched off`);
    }
    if (this.#session.tripped) {
      throw new RpcFailure(
        ERROR.refused,
        "gauntlet: refused, a planted secret was in this session",
      );
    }
    const data: CallRecord = {
      ...this.#blank(),
      server,
      tool: method,
      effect: "read",
      effectSource: "config",
      ...this.#journaled(redactJson(params).value as JsonObject),
      decision: "allow",
      reason: "passThrough in the configuration",
      action: "forwarded",
      ...(this.#would.length > 0 ? { would: this.#would } : {}),
    };
    try {
      await ledger.write([
        ...this.#announcement(),
        { session: this.#session.id, type: "call", data },
      ]);
    } catch (error) {
      const { whenBroken } = config.journal;
      if (!this.#observing && whenBroken === "refuse") throw error;
    }
    const from = clock.monotonic();
    const done = this.#session.busy(server, this.#rules());
    try {
      const raw = await upstream.request(
        method,
        { ...params, ...retry },
        {
          timeoutMs: config.servers[server]?.timeout ?? 0,
          signal: this.#given.signal,
        },
      );
      const asks = raw.resultType === "input_required";
      const { value, ...counted } = this.#observing
        ? { ...EMPTY, value: raw }
        : cleanOutbound(asks ? "input_required" : method, raw, this.#rules());
      this.#session.tainted = true;
      this.#outcome(server, {
        ...counted,
        status: "ok",
        ran: "yes",
        ms: clock.monotonic() - from,
        untrusted: true,
      });
      const { _meta: _dropped, ...shown } = value;
      return marked(shown);
    } catch (error) {
      const text = cleanMessage(messageOf(error), this.#rules());
      this.#outcome(server, {
        ...EMPTY,
        status: "failed",
        ran: "unknown",
        detail: text,
        ms: clock.monotonic() - from,
        untrusted: false,
      });
      const rpc = error instanceof RpcFailure;
      throw new RpcFailure(rpc ? error.error.code : ERROR.internal, text);
    } finally {
      done();
    }
  }

  async #trip(name: string): Promise<void> {
    if (this.#session.tripped) return;
    const { ledger, telemetry, logger, canaries } = this.#options;
    if (this.#observing) this.#would.push("canary: a planted secret");
    else this.#session.tripped = true;
    telemetry.trips.add(1);
    logger.error("a planted secret was in the arguments of a call", {
      session: this.#session.id,
      principal: this.#session.principal,
    });
    // The name can be the secret itself.
    const tool = canaries.find(name)
      ? "[planted secret]"
      : cleanMessage(name.slice(0, MAX_NAME_SHOWN), this.#rules());
    await ledger
      .write([
        ...this.#announcement(),
        {
          session: this.#session.id,
          type: "tripped",
          data: { call: this.#id, tool },
        },
      ])
      .catch(() => {});
  }

  // In observe mode this notes and goes on.
  #stop(stage: Stage, reason: string, rule?: string): void {
    if (!this.#observing) throw new Refused(stage, reason, rule);
    this.#would.push(`${stage}: ${reason}`);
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
    };
    this.#trace(data);
    telemetry.calls.add(1, { server, tool, action, stage });
    logger.info(held ? "a call waits" : "a call was refused", {
      call: this.#id,
      server,
      tool,
      stage,
      reason: message,
    });
    // It did not run, so nothing is in doubt when this cannot be written.
    await ledger
      .write([
        ...this.#announcement(),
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

  #blank(): CallRecord {
    return {
      call: this.#id,
      server: "",
      tool: "",
      definition: "",
      principal: this.#session.principal,
      effect: "unknown",
      effectSource: "none",
      tainted: this.#session.tainted,
      argsDigest: "",
      policy: this.#options.policy.digest,
      decision: "deny",
      reason: "",
      action: "refused",
      charges: NO_CHARGES,
    };
  }

  // The digest is of what is left after the secrets are out. The digest of a
  // short password can be guessed.
  #journaled(safe: JsonObject): Pick<CallRecord, "args" | "argsDigest"> {
    return {
      ...(this.#options.config.journal.args ? { args: safe } : {}),
      argsDigest: digest(safe),
    };
  }

  #announcement(): readonly {
    readonly session: string;
    readonly type: "session";
    readonly data: GuardRecords["session"];
  }[] {
    if (this.#session.announced) return [];
    this.#session.announced = true;
    const { id, principal, client } = this.#session;
    const { config, policy } = this.#options;
    const data = {
      principal,
      client,
      mode: config.mode,
      policy: policy.digest,
    };
    return [{ session: id, type: "session", data }];
  }

  #outcome(server: string, outcome: Omit<OutcomeRecord, "call">): void {
    const { telemetry, ledger } = this.#options;
    const { hidden, secrets, cut, ms } = outcome;
    if (hidden > 0) telemetry.hidden.add(hidden, { server });
    if (secrets > 0) telemetry.secrets.add(secrets, { server });
    if (cut) telemetry.cut.add(1, { server });
    ledger.writeLater(this.#session.id, {
      type: "outcome",
      data: { call: this.#id, ...outcome, ms: Math.round(ms * 1000) / 1000 },
    });
  }

  // True when the answer is not known to be trusted. The session has read it
  // from then on.
  #taint(tool: CatalogTool): boolean {
    if (tool.settings?.trusted) return false;
    this.#session.tainted = true;
    return true;
  }

  #rules(obligations: readonly Obligation[] = []): ResultRules {
    const { results } = this.#options.config;
    return {
      maxBytes: Math.min(
        results.maxBytes,
        ...pick(obligations, "max-result-bytes").map((item) => item.bytes),
      ),
      hidden: results.hidden,
      redactSecrets: results.redactSecrets,
      patterns: pick(obligations, "redact").flatMap((item) => item.patterns),
    };
  }

  #note(tool: CatalogTool, decision: Decision, record: CallRecord): void {
    const { logger, telemetry, clock } = this.#options;
    for (const { level } of pick(decision.obligations, "log")) {
      logger[level]("a call runs", {
        call: this.#id,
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

const EMPTY = { bytes: 0, cut: false, hidden: 0, secrets: 0 } as const;

function pick<K extends Obligation["kind"]>(
  obligations: readonly Obligation[],
  kind: K,
): readonly Extract<Obligation, { readonly kind: K }>[] {
  return obligations.filter(
    (item): item is Extract<Obligation, { readonly kind: K }> =>
      item.kind === kind,
  );
}

function failure(text: string): JsonObject {
  return { content: [{ type: "text", text }], isError: true };
}

function marked(result: JsonObject): JsonObject {
  return { ...result, _meta: { [UNTRUSTED_META]: true } };
}
