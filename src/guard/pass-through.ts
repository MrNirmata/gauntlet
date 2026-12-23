import { messageOf } from "../base/errors.ts";
import type { IdSource } from "../base/ids.ts";
import type { JsonObject } from "../base/json.ts";
import {
  CallLog,
  type CallLogDeps,
  type CallRecord,
  EMPTY,
} from "./call-log.ts";
import { Gate, type GateDeps, Refused, rulesOf } from "./gate.ts";
import { cleanOutbound, deliver } from "./outbound.ts";
import { ERROR, RpcFailure, ServerFailure } from "./protocol.ts";
import { cleanMessage } from "./response.ts";
import { type Retry, sentRequest } from "./sent.ts";
import type { Session } from "./session.ts";
import type { Ran } from "./types.ts";

export type PassThroughDeps = GateDeps &
  CallLogDeps & { readonly ids: IdSource };

export type PassThroughOptions = {
  readonly signal: AbortSignal;
  readonly retry?: Retry;
};

// Resources and prompts. The switch in the configuration decided already.
// They change nothing on the server, and what they return is read by the
// model, so they skip the policy and keep the rest.
export async function passThrough(
  deps: PassThroughDeps,
  session: Session,
  options: PassThroughOptions,
  server: string,
  method: "resources/read" | "prompts/get",
  params: JsonObject,
): Promise<JsonObject> {
  const gate = new Gate(deps, session, options.signal);
  const log = new CallLog(deps, session, gate, deps.ids("call"));
  const { upstreams, canaries, ledger, clock, config } = deps;
  const upstream = upstreams.get(server);
  if (!upstream) throw new RpcFailure(ERROR.invalidParams, "Unknown server");
  const { retry = {} } = options;
  if (canaries.find([params, retry])) await log.trip(method);
  const switched = method === "prompts/get" ? "prompts" : "resources";
  if (!config.passThrough[switched]) {
    gate.stop("policy", `${switched} are switched off`);
  }
  const mayGo = (): void => {
    try {
      gate.sessionMay();
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      throw new RpcFailure(
        ERROR.refused,
        `gauntlet: refused, ${error.message}`,
      );
    }
  };
  mayGo();
  const sent = sentRequest(params, retry, config.journal.args);
  const data: CallRecord = {
    ...log.blank(),
    server,
    tool: method,
    effect: "read",
    effectSource: "config",
    ...sent.safe,
    argsDigest: sent.argsDigest,
    decision: "allow",
    reason: "passThrough in the configuration",
    action: "forwarded",
    ...(gate.would.length > 0 ? { would: gate.would } : {}),
  };
  try {
    await ledger.write([
      ...log.announcement(),
      { session: session.id, type: "call", data },
    ]);
  } catch (error) {
    const { whenBroken } = config.journal;
    if (!gate.observing && whenBroken === "refuse") throw error;
  }
  const from = clock.monotonic();
  const done = session.busy(server, rulesOf(deps.config));
  let ran: Ran = "no";
  try {
    const raw = await upstream.request(method, sent.params, {
      timeoutMs: config.servers[server]?.timeout ?? 0,
      signal: options.signal,
      onSend: () => {
        mayGo();
        ran = "unknown";
      },
    });
    ran = "yes";
    const asks = raw.resultType === "input_required";
    const { value, ...counted } = gate.observing
      ? { ...EMPTY, value: raw }
      : cleanOutbound(
          asks ? "input_required" : method,
          raw,
          rulesOf(deps.config),
        );
    const { _meta: _dropped, ...shown } = value;
    const delivered = deliver(session, asks ? "input_required" : method, shown);
    log.outcome(server, {
      ...counted,
      status: "ok",
      ran: "yes",
      ms: clock.monotonic() - from,
      untrusted: true,
    });
    return delivered.value;
  } catch (error) {
    const text = cleanMessage(messageOf(error), rulesOf(deps.config));
    // What is wrong with an answer can quote it.
    const said = error instanceof ServerFailure || ran === "yes";
    log.outcome(server, {
      ...EMPTY,
      status: "failed",
      ran: said ? "yes" : ran,
      detail: text,
      ms: clock.monotonic() - from,
      untrusted: said,
    });
    const code =
      error instanceof RpcFailure ? error.error.code : ERROR.internal;
    // The front marks it, and the session has read it then.
    if (said) throw new ServerFailure(code, text);
    throw new RpcFailure(code, text);
  } finally {
    done();
  }
}
