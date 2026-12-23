import type { JsonObject } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import type { Policy } from "../policy/index.ts";
import type { GuardConfig } from "./config.ts";
import { type Gate, rulesOf } from "./gate.ts";
import type { Ledger } from "./ledger.ts";
import { cleanMessage } from "./response.ts";
import type { CanaryDetector } from "./secrets.ts";
import type { Session } from "./session.ts";
import type { Telemetry } from "./telemetry.ts";
import type { GuardRecords } from "./types.ts";

export type CallRecord = GuardRecords["call"];
export type OutcomeRecord = GuardRecords["outcome"];

export type CallLogDeps = {
  readonly config: GuardConfig;
  readonly policy: Policy;
  readonly ledger: Ledger;
  readonly canaries: CanaryDetector;
  readonly telemetry: Telemetry;
  readonly logger: Logger;
};

export const NO_CHARGES: CallRecord["charges"] = { limits: [], budgets: [] };
export const MAX_NAME_SHOWN = 128;
export const EMPTY = { bytes: 0, cut: false, hidden: 0, secrets: 0 } as const;

// What the journal, the log and the metrics get to know of one call.
export class CallLog {
  readonly id: string;
  readonly #deps: CallLogDeps;
  readonly #session: Session;
  readonly #gate: Gate;

  constructor(deps: CallLogDeps, session: Session, gate: Gate, id: string) {
    this.id = id;
    this.#deps = deps;
    this.#session = session;
    this.#gate = gate;
  }

  // A planted secret was in it, which locks the principal out.
  async trip(name: string): Promise<void> {
    const { ledger, telemetry, logger, canaries } = this.#deps;
    if (this.#gate.observing) this.#gate.would.push("canary: a planted secret");
    else {
      if (this.#session.tripped) return;
      this.#session.trip();
    }
    telemetry.trips.add(1);
    logger.error("a planted secret was in the arguments of a call", {
      session: this.#session.id,
      principal: this.#session.principal,
    });
    // The name can be the secret itself.
    const tool = canaries.find(name)
      ? "[planted secret]"
      : cleanMessage(name.slice(0, MAX_NAME_SHOWN), rulesOf(this.#deps.config));
    await ledger
      .write([
        ...this.announcement(),
        {
          session: this.#session.id,
          type: "tripped",
          data: {
            call: this.id,
            tool,
            principal: this.#session.principal,
            mode: this.#deps.config.mode,
          },
        },
      ])
      .catch(() => {});
  }

  blank(): CallRecord {
    return {
      call: this.id,
      server: "",
      tool: "",
      definition: "",
      principal: this.#session.principal,
      effect: "unknown",
      effectSource: "none",
      tainted: this.#session.tainted,
      argsDigest: "",
      policy: this.#deps.policy.digest,
      decision: "deny",
      reason: "",
      action: "refused",
      charges: NO_CHARGES,
    };
  }

  announcement(): readonly {
    readonly session: string;
    readonly type: "session";
    readonly data: GuardRecords["session"];
  }[] {
    if (this.#session.announced) return [];
    this.#session.announced = true;
    const { id, principal, client } = this.#session;
    const { config, policy } = this.#deps;
    const data = {
      principal,
      client,
      mode: config.mode,
      policy: policy.digest,
    };
    return [{ session: id, type: "session", data }];
  }

  outcome(server: string, outcome: Omit<OutcomeRecord, "call">): void {
    const { telemetry, ledger } = this.#deps;
    const { hidden, secrets, cut, ms } = outcome;
    if (hidden > 0) telemetry.hidden.add(hidden, { server });
    if (secrets > 0) telemetry.secrets.add(secrets, { server });
    if (cut) telemetry.cut.add(1, { server });
    ledger.writeLater(this.#session.id, {
      type: "outcome",
      data: { call: this.id, ...outcome, ms: Math.round(ms * 1000) / 1000 },
    });
  }
}

export function failure(text: string): JsonObject {
  return { content: [{ type: "text", text }], isError: true };
}
