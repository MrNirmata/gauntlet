import type { Clock } from "../base/clock.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import type { JsonObject } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import type { ResultRules } from "./response.ts";
import type { Standing } from "./standing.ts";

export type SessionDeps = {
  readonly standing: Standing;
  readonly clock: Clock;
  readonly logger: Logger;
  // Nobody is locked out, and nothing is held back.
  readonly observing: boolean;
  // Whether what was read has to be on the disk before the client sees it.
  readonly sync: boolean;
};

// The id of a connection. It is made here and at random, and no client can
// come back to it: after a restart the server over HTTP knows no session, and
// a client on stdio starts a new process. Every other id, of a run or of a
// principal without sessions, means the same after a restart.
export const CONNECTION = /^ses_/;

// One connection of a client, or one run of the runtime. What the policy sees
// of the past of a call is here.
export class Session {
  readonly id: string;
  readonly principal: string;
  // As the client calls itself. Nothing is decided by it.
  client: string;
  // The connection has ended, and nobody waits for an answer.
  closed = false;
  // The journal has a record of it.
  announced = false;
  // Sends a request to the client. Absent when the client cannot take one.
  ask?: (method: string, params: JsonObject) => Promise<JsonObject>;
  // The rules for the results of the calls that are out, by server.
  readonly #out = new Map<string, Set<ResultRules>>();
  readonly #deps: SessionDeps;
  #tainted = false;
  #recorded: boolean;

  constructor(
    id: string,
    principal: string,
    client: string,
    deps: SessionDeps,
  ) {
    this.id = id;
    this.principal = principal;
    this.client = client;
    this.#deps = deps;
    this.#recorded = CONNECTION.test(id);
  }

  // It has read something a third party could have written. Nothing makes a
  // session clean again: what was read stays in the context of the model.
  // Looked up each time, since another gateway can have part of the session.
  get tainted(): boolean {
    this.#tainted ||=
      !CONNECTION.test(this.id) && this.#deps.standing.isTainted(this.id);
    return this.#tainted;
  }

  // Before the text is handed out. Throws when a session that can go on after
  // a restart would then have forgotten it.
  taint(): void {
    this.#tainted = true;
    if (this.#recorded) return;
    const { standing, clock, logger, observing, sync } = this.#deps;
    try {
      standing.taint(this.id, clock.now(), sync);
      this.#recorded = true;
    } catch (error) {
      if (!observing) throw error;
      logger.warn("it was not recorded that a session read untrusted text", {
        session: this.id,
        reason: messageOf(error),
      });
    }
  }

  // A canary was in an argument, of this session or of another one of the
  // principal. A new session is a way out of a lockout of a session, and a
  // restart makes a new session, so it is the principal who is locked out.
  get tripped(): boolean {
    const { standing, observing } = this.#deps;
    return !observing && standing.isLocked(this.principal);
  }

  trip(): void {
    const { standing, clock, logger, observing } = this.#deps;
    if (observing) return;
    const { principal, id: session } = this;
    try {
      standing.lock({ principal, session, at: clock.now() });
    } catch (error) {
      logger.error("a lockout holds in this process and is not on the disk", {
        principal,
        reason: messageOf(error),
      });
    }
  }

  // Until the function that is returned is called.
  busy(server: string, rules: ResultRules): () => void {
    const out = this.#out.get(server) ?? new Set();
    out.add(rules);
    this.#out.set(server, out);
    return () => {
      out.delete(rules);
      if (out.size === 0) this.#out.delete(server);
    };
  }

  // What holds for a text from the server that does not say which call it
  // belongs to: the rules of all of them. Undefined when none is out.
  rulesFor(server: string): ResultRules | undefined {
    const all = [...(this.#out.get(server) ?? [])];
    const [first] = all;
    return (
      first && {
        ...first,
        maxBytes: Math.min(...all.map((rules) => rules.maxBytes)),
        patterns: [...new Set(all.flatMap((rules) => rules.patterns))],
      }
    );
  }
}

const MAX_SESSIONS = 10_000;

export class SessionStore {
  readonly #sessions = new Map<string, Session>();
  readonly #deps: SessionDeps;
  readonly #onChange: (count: number) => void;

  constructor(deps: SessionDeps, onChange: (count: number) => void) {
    this.#deps = deps;
    this.#onChange = onChange;
  }

  open(id: string, principal: string, client: string): Session {
    const found = this.#sessions.get(id);
    if (found) {
      if (found.principal === principal) return found;
      throw new GauntletError("denied", "the session is someone else's");
    }
    if (this.#sessions.size >= MAX_SESSIONS) {
      throw new GauntletError("limit-exceeded", "too many sessions are open");
    }
    const session = new Session(id, principal, client, this.#deps);
    this.#sessions.set(id, session);
    this.#onChange(this.#sessions.size);
    return session;
  }

  close(id: string): void {
    const session = this.#sessions.get(id);
    if (!session) return;
    session.closed = true;
    this.#sessions.delete(id);
    this.#onChange(this.#sessions.size);
  }

  // A request from a server goes to the client it is working for: the only
  // session with a call out to this server. With two, it cannot be
  // known which one the server means, and the wrong person would be asked.
  workingWith(server: string): Session | undefined {
    const busy = [...this.#sessions.values()].filter(
      (session) => session.rulesFor(server) !== undefined,
    );
    return busy.length === 1 ? busy[0] : undefined;
  }
}
