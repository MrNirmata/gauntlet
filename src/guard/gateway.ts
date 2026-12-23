import type { Clock } from "../base/clock.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { type IdSource, idSource } from "../base/ids.ts";
import type { JsonObject } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import type { SpanExporter } from "../base/trace.ts";
import {
  compilePolicy,
  fileLoader,
  formatDiagnostic,
  loadPolicy,
  type Policy,
} from "../policy/index.ts";
import { Approvals } from "./approvals.ts";
import { Catalog, type CatalogTool } from "./catalog.ts";
import type { GuardConfig, GuardSetup } from "./config.ts";
import { clientFeature } from "./features.ts";
import { createFleet, type FleetDeps } from "./fleet.ts";
import { Ledger, readState } from "./ledger.ts";
import { countsAcrossSessions, type LimitBook } from "./limits.ts";
import { cleanOutbound, deliver, type OutboundKind } from "./outbound.ts";
import { Passage } from "./passage.ts";
import { chargedBefore, standingBefore } from "./past.ts";
import { PinStore } from "./pins.ts";
import { Pipeline } from "./pipeline.ts";
import { ERROR, RpcFailure } from "./protocol.ts";
import { CanaryDetector } from "./secrets.ts";
import { type Session, SessionStore } from "./session.ts";
import { Standing } from "./standing.ts";
import { createTelemetry, type Telemetry } from "./telemetry.ts";
import type { Upstream } from "./upstream.ts";

export type GatewayOptions = FleetDeps & {
  readonly setup: GuardSetup;
  readonly exporter?: SpanExporter;
};

// What holds when no policy is given. Reads run. For the rest a person is
// asked, since nothing is known about it.
export const DEFAULT_POLICY = `policy "guard-default"

rule reads {
  when effect == "read"
  allow
  limit 240 per 1m by session
}

rule everything-else {
  when effect != "read"
  ask "no policy says that this tool may run"
}

default deny
`;

export function loadGuardPolicy(setup: GuardSetup, logger: Logger): Policy {
  if (setup.policyFile === undefined) return compilePolicy(DEFAULT_POLICY);
  const result = loadPolicy(setup.policyFile, fileLoader());
  if (!result.ok) {
    throw new GauntletError(
      "invalid-config",
      `the policy does not compile\n${result.diagnostics.map(formatDiagnostic).join("")}`,
    );
  }
  for (const item of result.diagnostics) {
    logger.warn("the policy has a warning", { text: formatDiagnostic(item) });
  }
  return result.policy;
}

// Everything behind the fronts. One per process.
export class Gateway {
  readonly config: GuardConfig;
  readonly policy: Policy;
  readonly telemetry: Telemetry;
  readonly pipeline: Pipeline;
  readonly passage: Passage;
  readonly approvals: Approvals;
  readonly sessions: SessionStore;
  readonly ledger: Ledger;
  readonly catalog: Catalog;
  readonly upstreams: ReadonlyMap<string, Upstream>;
  readonly ids: IdSource;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly #canaries: CanaryDetector;
  readonly #stateDir: string;
  readonly #listeners = new Set<() => void>();
  #closing: Promise<void> | undefined;

  static async open(options: GatewayOptions): Promise<Gateway> {
    const { setup, clock, logger } = options;
    const policy = loadGuardPolicy(setup, logger);
    const fixed = policy.compiled.rules.flatMap((rule) => rule.fixed);
    const alone =
      fixed.some(countsAcrossSessions) ||
      policy.compiled.rules.some((rule) => rule.budgets.length > 0);
    // Before the journal, so that a bad lock file leaves no slot behind.
    const pins = new PinStore(setup.lockFile, clock, options.prng);
    await pins.refresh();
    const ledger = await Ledger.open({
      stateDir: setup.stateDir,
      alone,
      sync: setup.config.journal.sync,
      clock,
      logger,
    });
    try {
      const { stateDir } = setup;
      const standing = await Standing.open(stateDir, () =>
        standingBefore(stateDir, { clock, logger }),
      );
      const limits = await chargedBefore(ledger, policy, {
        ...{ stateDir, alone, clock, logger },
      });
      const gateway = new Gateway(
        options,
        policy,
        pins,
        ledger,
        limits,
        standing,
      );
      const expires = clock.now() - setup.config.approvals.expires;
      await gateway.approvals.restore(ledger.read(await ledger.since(expires)));
      return gateway;
    } catch (error) {
      await ledger.close().catch(() => {});
      throw error;
    }
  }

  private constructor(
    options: GatewayOptions,
    policy: Policy,
    pins: PinStore,
    ledger: Ledger,
    limits: LimitBook,
    standing: Standing,
  ) {
    const { setup, clock, logger } = options;
    const { config } = setup;
    this.config = config;
    this.#stateDir = setup.stateDir;
    this.policy = policy;
    this.ledger = ledger;
    this.clock = clock;
    this.logger = logger;
    this.ids = idSource(clock);
    this.telemetry = createTelemetry(clock, options.exporter);
    this.sessions = new SessionStore(
      {
        standing,
        clock,
        logger,
        observing: config.mode === "observe",
        sync: config.journal.sync === "always",
      },
      (count) => this.telemetry.sessions.set(count),
    );
    this.#canaries = new CanaryDetector(config.canaries);
    this.approvals = new Approvals({
      ledger,
      clock,
      ids: this.ids,
      expiresMs: config.approvals.expires,
      onChange: (pending) => this.telemetry.pending.set(pending),
    });
    this.upstreams = createFleet(setup, options, {
      onRequest: (server, method, params) =>
        this.#asked(server, method, params),
      onListChanged: (server) => this.#reload(server),
      onState: (server, state) => {
        this.telemetry.upstreamState(server, state);
        if (state === "resting" || state === "open")
          this.catalog.forget(server);
      },
    });
    for (const name of this.upstreams.keys()) {
      this.telemetry.upstreamState(name, "idle");
    }
    this.catalog = new Catalog({
      servers: [...this.upstreams].map(([name, upstream]) => ({
        name,
        config: config.servers[name] as GuardConfig["servers"][string],
        list: () => upstream.list("tools/list", "tools"),
        generation: () => upstream.generation,
      })),
      pins,
      prefix: config.prefix,
      ...(config.mode === "observe"
        ? {}
        : { rules: { ...config.results, patterns: [] } }),
      logger,
      onChange: () => {
        for (const listener of this.#listeners) listener();
      },
    });
    const deps = {
      config,
      policy,
      catalog: this.catalog,
      upstreams: this.upstreams,
      ledger,
      limits,
      approvals: this.approvals,
      canaries: this.#canaries,
      telemetry: this.telemetry,
      clock,
      logger,
      ids: this.ids,
    };
    this.pipeline = new Pipeline(deps);
    this.passage = new Passage(deps);
  }

  // What a client is shown: the tools it could call. In observe mode that is
  // all of them.
  async tools(): Promise<readonly CatalogTool[]> {
    const all = await this.catalog.refresh();
    if (this.config.mode === "observe") return all;
    return all.filter((tool) => tool.blocked === undefined);
  }

  onToolsChanged(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  // What the journal says about the last call with a key, in any slot: a
  // runtime that starts again can get another one than before.
  async lookBack(
    session: string,
    key: string,
  ): Promise<"none" | "unknown" | "ok" | "error"> {
    await this.ledger.settled();
    let call: unknown;
    let state: "none" | "unknown" | "ok" | "error" = "none";
    const stream = `guard:${session}`;
    const { clock, logger } = this;
    for await (const { type, data } of readState(this.#stateDir, {
      clock,
      logger,
      stream,
    })) {
      const fields = data as JsonObject;
      if (type === "call" && fields.key === key) {
        // One that was refused before says nothing about one that ran.
        if (fields.action !== "forwarded") continue;
        call = fields.call;
        state = "unknown";
      }
      if (type !== "outcome" || fields.call !== call) continue;
      if (fields.ran === "no") state = "none";
      if (fields.ran === "yes") state = fields.status === "ok" ? "ok" : "error";
    }
    return state;
  }

  close(): Promise<void> {
    this.#closing ??= (async () => {
      await Promise.all(
        [...this.upstreams.values()].map((upstream) => upstream.close()),
      );
      await this.ledger.close();
    })();
    return this.#closing;
  }

  #reload(name: string): void {
    this.catalog.reload(name).catch((error: unknown) => {
      this.logger.warn("cannot list the tools of a server", {
        server: name,
        reason: messageOf(error),
      });
    });
  }

  // A server wants something from the client: a completion, an answer from
  // the person, the open directories. Each has to be switched on.
  async #asked(
    server: string,
    method: string,
    params: JsonObject,
  ): Promise<JsonObject> {
    if (method === "ping") return {};
    const kind = clientFeature(method);
    if (kind === undefined || !this.config.passThrough[kind]) {
      this.logger.warn("a server asked for something that is not allowed", {
        server,
        method,
      });
      throw new RpcFailure(ERROR.methodNotFound, "Not allowed by the gateway");
    }
    const session = this.sessions.workingWith(server);
    const rules = session?.rulesFor(server);
    if (!session?.ask || !rules) {
      throw new RpcFailure(ERROR.methodNotFound, "The client cannot be asked");
    }
    // As a kind of message it has the name of its method.
    const clean = cleanOutbound(method as OutboundKind, params, rules).value;
    const shown = deliver(session, method as OutboundKind, clean).value;
    const answer = await session.ask(method, shown);
    await this.#checkAnswer(session, method, answer);
    return answer;
  }

  // What a client gives back to a server is on its way out like an argument.
  async #checkAnswer(
    session: Session,
    method: string,
    answer: JsonObject,
  ): Promise<void> {
    if (this.#canaries.find(answer)) {
      session.trip();
      this.telemetry.trips.add(1);
      this.logger.error("a planted secret was in an answer to a server", {
        session: session.id,
      });
      const { principal } = session;
      const { mode } = this.config;
      const data = { call: "", tool: method, principal, mode };
      await this.ledger
        .write([{ session: session.id, type: "tripped", data }])
        .catch(() => {});
    }
    if (session.tripped) {
      throw new RpcFailure(ERROR.refused, "Refused by the gateway");
    }
  }
}
