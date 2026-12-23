import type { Clock } from "../base/clock.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { canonicalJson, type JsonObject } from "../base/json.ts";
import type { Policy } from "../policy/index.ts";
import type { Decision, Obligation } from "../policy/types.ts";
import { argumentProblem } from "./arguments.ts";
import type { CatalogTool } from "./catalog.ts";
import type { GuardConfig } from "./config.ts";
import type { ResultRules } from "./response.ts";
import type { Session } from "./session.ts";
import type { Stage } from "./types.ts";
import type { Upstream } from "./upstream.ts";

export type GateDeps = {
  readonly config: GuardConfig;
  readonly policy: Policy;
  readonly upstreams: ReadonlyMap<string, Upstream>;
  readonly clock: Clock;
};

const LOCKED_OUT =
  "a planted secret was in an argument, and nothing runs for this principal until a person lifts the lockout. gauntlet guard unlock shows it";

// Stops a call. The text goes to the model, which can do something about most
// of these, so it is a result that says it is an error and not an error of
// the protocol.
export class Refused extends Error {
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

// Says whether one call may go.
export class Gate {
  // Nothing is stopped, and would says what would have been.
  readonly observing: boolean;
  readonly would: string[] = [];
  readonly #deps: GateDeps;
  readonly #session: Session;
  readonly #signal: AbortSignal;

  constructor(deps: GateDeps, session: Session, signal: AbortSignal) {
    this.observing = deps.config.mode === "observe";
    this.#deps = deps;
    this.#session = session;
    this.#signal = signal;
  }

  // Whether a call may go out, as things are now. Everything that can say no
  // is here and nothing in it waits, so that it holds for as long as nobody
  // else has a turn. It is asked at the start, after a person has decided, and
  // in the turn in which the call is sent. before is what was decided the last
  // time: what a person saw, what was charged, and what is in the journal
  // belong to that, so another decision is a no.
  may(tool: CatalogTool, args: JsonObject, before?: Decision): Decision {
    const { policy, config, clock, upstreams } = this.#deps;
    this.sessionMay();
    if (tool.blocked) this.stop("pin", tool.blocked);
    const problem = argumentProblem(tool, args);
    if (problem) this.stop(problem.stage, problem.reason);
    const upstream = upstreams.get(tool.server);
    if (!upstream) {
      throw new GauntletError("internal", `no server ${tool.server}`);
    }
    try {
      upstream.checkOpen();
    } catch (error) {
      throw new Refused("upstream", messageOf(error));
    }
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
      this.stop("policy", decision.reason, decision.rule);
    }
    if (before && !this.observing && !isSame(decision, before)) {
      throw new Refused(
        "policy",
        `the policy decided otherwise while the call was on its way: ${decision.reason}. Make the call again`,
        decision.rule,
      );
    }
    return decision;
  }

  // The part that holds for a resource or a prompt as well.
  sessionMay(): void {
    if (this.#session.closed || this.#signal.aborted) {
      throw new GauntletError("cancelled", "the client is gone");
    }
    if (this.#session.tripped) {
      throw new Refused("canary", LOCKED_OUT);
    }
  }

  // In observe mode this notes and goes on.
  stop(stage: Stage, reason: string, rule?: string): void {
    if (!this.observing) throw new Refused(stage, reason, rule);
    this.would.push(`${stage}: ${reason}`);
  }
}

function isSame(one: Decision, other: Decision): boolean {
  const of = ({ effect, rule, reason, obligations }: Decision): string =>
    canonicalJson({ effect, rule: rule ?? null, reason, obligations });
  return of(one) === of(other);
}

// What the policy asks for besides the decision.
export function pick<K extends Obligation["kind"]>(
  obligations: readonly Obligation[],
  kind: K,
): readonly Extract<Obligation, { readonly kind: K }>[] {
  return obligations.filter(
    (item): item is Extract<Obligation, { readonly kind: K }> =>
      item.kind === kind,
  );
}

export function rulesOf(
  { results }: GuardConfig,
  obligations: readonly Obligation[] = [],
): ResultRules {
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
