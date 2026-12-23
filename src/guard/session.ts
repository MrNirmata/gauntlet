import { GauntletError } from "../base/errors.ts";
import type { JsonObject } from "../base/json.ts";
import type { ResultRules } from "./response.ts";

// One connection of a client, or one run of the runtime. What the policy sees
// of the past of a call is here.
export class Session {
  readonly id: string;
  readonly principal: string;
  // As the client calls itself. Nothing is decided by it.
  client: string;
  // It has read something a third party could have written. Nothing makes a
  // session clean again: what was read stays in the context of the model.
  tainted: boolean;
  // A canary was in an argument.
  tripped: boolean;
  // The journal has a record of it.
  announced = false;
  // Sends a request to the client. Absent when the client cannot take one.
  ask?: (method: string, params: JsonObject) => Promise<JsonObject>;
  // The rules for the results of the calls that are out, by server.
  readonly #out = new Map<string, Set<ResultRules>>();

  constructor(
    id: string,
    principal: string,
    client: string,
    past: { readonly tainted: boolean; readonly tripped: boolean },
  ) {
    this.id = id;
    this.principal = principal;
    this.client = client;
    this.tainted = past.tainted;
    this.tripped = past.tripped;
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
  readonly #past: {
    readonly tainted: ReadonlySet<string>;
    readonly tripped: ReadonlySet<string>;
  };
  readonly #onChange: (count: number) => void;

  // past: the sessions that a gateway before this one saw tainted or tripped.
  constructor(
    past: {
      readonly tainted: ReadonlySet<string>;
      readonly tripped: ReadonlySet<string>;
    },
    onChange: (count: number) => void,
  ) {
    this.#past = past;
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
    const session = new Session(id, principal, client, {
      tainted: this.#past.tainted.has(id),
      tripped: this.#past.tripped.has(id),
    });
    this.#sessions.set(id, session);
    this.#onChange(this.#sessions.size);
    return session;
  }

  close(id: string): void {
    if (this.#sessions.delete(id)) this.#onChange(this.#sessions.size);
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
