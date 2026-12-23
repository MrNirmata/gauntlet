import { type Deferred, deferred } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import type { IdSource } from "../base/ids.ts";
import { digest, type JsonObject } from "../base/json.ts";
import type { JournalRecord } from "../journal/index.ts";
import { type ApprovalRecords, type Ledger, requestedOf } from "./ledger.ts";

export type ApprovalSubject = {
  readonly server: string;
  readonly tool: string;
  // The digest of the tool definition, the policy, and the principal are part
  // of it: an approval is for what the person saw, and for nothing that
  // changed since.
  readonly definition: string;
  readonly args: JsonObject;
  readonly policy: string;
  readonly principal: string;
};

export type ApprovalDetails = {
  readonly subject: ApprovalSubject;
  readonly session: string;
  readonly reason: string;
  // What the journal may hold.
  readonly safeArgs: JsonObject | undefined;
  readonly holdsSecret: boolean;
};

export type ApprovalState = "pending" | "granted" | "denied" | "used";

// For the person who decides.
export type ApprovalView = {
  readonly id: string;
  readonly state: ApprovalState;
  readonly session: string;
  readonly principal: string;
  readonly server: string;
  readonly tool: string;
  readonly args: JsonObject | undefined;
  // False when secrets were taken out, since only the journal was left.
  readonly exact: boolean;
  readonly reason: string;
  readonly expiresAt: number;
};

type Entry = {
  view: ApprovalView;
  readonly binding: string;
  // Resolves when a person has decided, and is made anew never: a decision
  // stands.
  readonly decided: Deferred<void>;
};

export type ApprovalOutcome =
  // Used up by this call from now on.
  | { readonly state: "granted"; readonly id: string }
  | { readonly state: "denied"; readonly id: string }
  | {
      readonly state: "pending";
      readonly id: string;
      readonly expiresAt: number;
    };

const MAX_APPROVALS = 256;

export class Approvals {
  readonly #ledger: Ledger;
  readonly #clock: Clock;
  readonly #ids: IdSource;
  readonly #expiresMs: number;
  readonly #onChange: (pending: number) => void;
  readonly #entries = new Map<string, Entry>();

  constructor(options: {
    readonly ledger: Ledger;
    readonly clock: Clock;
    readonly ids: IdSource;
    readonly expiresMs: number;
    onChange(pending: number): void;
  }) {
    this.#ledger = options.ledger;
    this.#clock = options.clock;
    this.#ids = options.ids;
    this.#expiresMs = options.expiresMs;
    this.#onChange = options.onChange;
  }

  // Waits for a decision about this very call, for as long as it may. A
  // second call with the same arguments joins the request that is open. When
  // it is granted, one of the two runs and the other asks again.
  async seek(
    details: ApprovalDetails,
    waitMs: number,
    signal: AbortSignal,
  ): Promise<ApprovalOutcome> {
    const binding = digest(details.subject);
    const until = this.#clock.monotonic() + waitMs;
    for (;;) {
      const entry = this.#find(binding) ?? (await this.#open(binding, details));
      const { id, state, expiresAt } = entry.view;
      if (state === "granted") {
        // No await between the check and this, so nobody else gets it.
        this.#set(entry, "used");
        return { state: "granted", id };
      }
      if (state === "denied") return { state: "denied", id };
      const left = Math.min(
        until - this.#clock.monotonic(),
        expiresAt - this.#clock.now(),
      );
      if (left <= 0) return { state: "pending", id, expiresAt };
      await this.#wait(entry, left, signal);
      if (expiresAt <= this.#clock.now()) {
        return { state: "pending", id, expiresAt };
      }
    }
  }

  // The call that took an approval did not run after all.
  giveBack(id: string): void {
    const entry = this.#entries.get(id);
    if (entry?.view.state === "used") this.#set(entry, "granted");
  }

  async decide(
    id: string,
    granted: boolean,
    by: string,
  ): Promise<ApprovalView> {
    this.#expire();
    const entry = this.#entries.get(id);
    if (!entry) {
      throw new GauntletError(
        "not-found",
        `there is no approval ${id}. It may have expired`,
      );
    }
    if (entry.view.state !== "pending") {
      throw new GauntletError(
        "conflict",
        `approval ${id} was ${entry.view.state} already`,
      );
    }
    // Decided from here on, so that a second decision that arrives during the
    // write is refused. The call goes on after the write.
    const type = granted ? "granted" : "denied";
    this.#set(entry, type);
    try {
      await this.#ledger.write([
        { approval: id, type, data: { id, by: by.slice(0, MAX_NAME) } },
      ]);
    } catch (error) {
      // Unless a call took it in the meantime.
      if (this.#entries.get(id)?.view.state === type) {
        this.#set(entry, "pending");
      }
      throw error;
    }
    entry.decided.resolve();
    return entry.view;
  }

  list(): readonly ApprovalView[] {
    this.#expire();
    return [...this.#entries.values()]
      .map((entry) => entry.view)
      .filter((view) => view.state === "pending");
  }

  // Takes up what an earlier gateway left in the same journal.
  async restore(records: AsyncIterable<JournalRecord>): Promise<void> {
    for await (const record of records) {
      if (!record.stream.startsWith("approval:")) continue;
      if (record.type === "requested") {
        const { binding, expiresAt, ...rest } = requestedOf(record);
        if (binding === undefined || expiresAt <= this.#clock.now()) continue;
        this.#entries.set(rest.id, {
          view: {
            ...rest,
            args: rest.args,
            state: "pending",
            exact: false,
            expiresAt,
          },
          binding,
          decided: deferred(),
        });
        continue;
      }
      const id = record.stream.slice("approval:".length);
      const entry = this.#entries.get(id);
      const state = STATES.find((name) => name === record.type);
      if (!entry || !state) continue;
      entry.view = { ...entry.view, state };
      if (state !== "used") entry.decided.resolve();
    }
    this.#changed();
  }

  #find(binding: string): Entry | undefined {
    this.#expire();
    for (const entry of this.#entries.values()) {
      if (entry.binding === binding && entry.view.state !== "used")
        return entry;
    }
    return undefined;
  }

  async #open(binding: string, details: ApprovalDetails): Promise<Entry> {
    if (this.#entries.size >= MAX_APPROVALS) {
      throw new GauntletError(
        "limit-exceeded",
        `${MAX_APPROVALS} approvals are open already`,
      );
    }
    const { subject, session, reason, safeArgs, holdsSecret } = details;
    const id = this.#ids("apr");
    const expiresAt = this.#clock.now() + this.#expiresMs;
    const entry: Entry = {
      view: {
        id,
        state: "pending",
        session,
        principal: subject.principal,
        server: subject.server,
        tool: subject.tool,
        args: subject.args,
        exact: true,
        reason,
        expiresAt,
      },
      binding,
      decided: deferred(),
    };
    this.#entries.set(id, entry);
    const data: ApprovalRecords["requested"] = {
      id,
      ...(holdsSecret ? {} : { binding }),
      session,
      principal: subject.principal,
      server: subject.server,
      tool: subject.tool,
      ...(safeArgs ? { args: safeArgs } : {}),
      policy: subject.policy,
      reason,
      expiresAt,
    };
    try {
      await this.#ledger.write([{ approval: id, type: "requested", data }]);
    } catch (error) {
      this.#entries.delete(id);
      throw error;
    }
    this.#changed();
    return entry;
  }

  async #wait(entry: Entry, ms: number, signal: AbortSignal): Promise<void> {
    const timer = new AbortController();
    const stop = AbortSignal.any([signal, timer.signal]);
    const timeout = this.#clock.sleep(ms, stop).catch((error: unknown) => {
      if (signal.aborted || !isGauntletError(error, "cancelled")) throw error;
    });
    try {
      await Promise.race([entry.decided.promise, timeout]);
    } finally {
      timer.abort();
      timeout.catch(() => {});
    }
  }

  #set(entry: Entry, state: ApprovalState): void {
    entry.view = { ...entry.view, state };
    this.#changed();
  }

  // Used ones are kept until they expire, for the message about them.
  #expire(): void {
    const now = this.#clock.now();
    for (const [id, { view }] of this.#entries) {
      if (view.expiresAt <= now) this.#entries.delete(id);
    }
  }

  #changed(): void {
    let pending = 0;
    for (const { view } of this.#entries.values()) {
      if (view.state === "pending") pending += 1;
    }
    this.#onChange(pending);
  }
}

const MAX_NAME = 128;
const STATES = ["granted", "denied", "used"] as const;
