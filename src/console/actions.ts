import { KeyedMutex } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { type Command, EXIT } from "../base/command.ts";
import { type Decoder, decoders as d, decode } from "../base/decode.ts";
import { GauntletError, unreachable } from "../base/errors.ts";
import { digest, isRecord, type Json, parseJson } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import { commands as guardCommands } from "../guard/cli.ts";
import { commands as riskCommands } from "../risk/cli.ts";
import { commands as agentCommands } from "../runtime/cli.ts";
import { type GuardDesk, NO_GUARD_STATE } from "./guard-view.ts";
import { type Given, runQuietly } from "./run-command.ts";
import { NO_AGENT_STATE, type Runs } from "./runs.ts";
import type { Source, Sources } from "./sources.ts";
import type { Action, Done } from "./types.ts";

// What a person can change from the page. Each action is a command of the
// command line, run in this process: the same checks, the same lock, the same
// inbox, the same record. There is no second way to approve a call that could
// come to differ from the first.

const MAX_TEXT = 2000;
// Requests whose answer is kept, for one that is sent twice.
const MAX_REMEMBERED = 512;
const REQUEST_ID = /^[a-z0-9]{16,64}$/;

const id = d.string({ min: 1, max: 200 });
const text = d.string({ max: MAX_TEXT });
const source = d.string({ min: 10, max: 10 });

const action: Decoder<Action> = d.union(
  d.object({
    kind: d.enumeration(["approve", "deny"]),
    source,
    run: id,
    approval: id,
    digest: id,
    note: d.optional(text),
  }),
  d.object({
    kind: d.literal("settle"),
    source,
    run: id,
    call: id,
    attempt: d.integer({ min: 0 }),
    verdict: d.enumeration(["happened", "not-happened"]),
    text: d.optional(text),
  }),
  d.object({
    kind: d.literal("cancel"),
    source,
    run: id,
    reason: d.optional(text),
  }),
  d.object({
    kind: d.enumeration(["guard-approve", "guard-deny"]),
    source,
    approval: id,
    digest: id,
  }),
  d.object({
    kind: d.literal("kill"),
    source,
    name: id,
    reason: d.string({ min: 1, max: MAX_TEXT }),
  }),
);

const request = d.object({ id: d.string({ min: 16, max: 64 }), action });

type Sent = { readonly body: string; readonly answer: Promise<Done> };

export class Actions {
  readonly #sources: Sources;
  readonly #runs: Runs;
  readonly #desk: GuardDesk;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #cwd: string;
  readonly #by: string;
  readonly #turns = new KeyedMutex();
  readonly #sent = new Map<string, Sent>();
  readonly #signal: AbortSignal;

  constructor(options: {
    readonly sources: Sources;
    readonly runs: Runs;
    readonly guard: GuardDesk;
    readonly clock: Clock;
    readonly logger: Logger;
    readonly cwd: string;
    // The page cannot choose it. Whoever started the console answers for it.
    readonly by: string;
    readonly signal: AbortSignal;
  }) {
    this.#sources = options.sources;
    this.#runs = options.runs;
    this.#desk = options.guard;
    this.#clock = options.clock;
    this.#logger = options.logger;
    this.#cwd = options.cwd;
    this.#by = options.by;
    this.#signal = options.signal;
  }

  // The same request sent twice is done once, and both get its answer.
  act(body: Json): Promise<Done> {
    const given = decode(request, body);
    if (!REQUEST_ID.test(given.id)) {
      throw new GauntletError("invalid-argument", "the id is not one");
    }
    const key = digest(given.action);
    const before = this.#sent.get(given.id);
    if (before) {
      if (before.body === key) return before.answer;
      throw new GauntletError(
        "conflict",
        "another action was sent with this id",
      );
    }
    const answer = this.#turns.run(given.action.source, () =>
      this.#do(given.action),
    );
    answer.catch(() => {});
    this.#sent.set(given.id, { body: key, answer });
    if (this.#sent.size > MAX_REMEMBERED) {
      const [oldest] = this.#sent.keys();
      if (oldest !== undefined) this.#sent.delete(oldest);
    }
    return answer;
  }

  async #do(given: Action): Promise<Done> {
    const from = this.#sources.get(given.source);
    // What the page showed may have been answered since.
    await from.sync();
    try {
      const done = await this.#perform(from, given);
      this.#logger.info("an action was done", {
        kind: given.kind,
        dir: from.shown,
        by: this.#by,
      });
      return { done };
    } finally {
      await this.#sources.sync();
    }
  }

  async #perform(from: Source, given: Action): Promise<string> {
    switch (given.kind) {
      case "approve":
      case "deny": {
        const { run, approval, note } = given;
        const state = agentState(from);
        const open = await this.#runs.question(
          from,
          run,
          (item) => item.kind === "approval" && item.approval === approval,
        );
        // Without one the command says what became of it.
        if (open?.kind === "approval") requireSame(open.digest, given.digest);
        return this.#agent(given.kind, [run, approval], { state, note });
      }
      case "settle": {
        const { run, call, verdict } = given;
        const state = agentState(from);
        const open = await this.#runs.question(
          from,
          run,
          (item) => item.kind === "doubt" && item.call === call,
        );
        if (open?.kind === "doubt") {
          requireSame(String(open.attempt), String(given.attempt));
        }
        const said = given.text;
        return this.#agent("settle", [run, call], {
          state,
          verdict,
          text: said,
        });
      }
      case "cancel": {
        const { run, reason } = given;
        const state = agentState(from);
        return this.#agent("cancel", [run], { state, reason });
      }
      case "guard-approve":
      case "guard-deny": {
        const { approval } = given;
        const stateDir = from.guardState;
        if (stateDir === undefined) {
          throw new GauntletError("denied", NO_GUARD_STATE);
        }
        // Asked again, and not taken from what was read for the page: the
        // gateway can have ended since, and then a part is not there any more.
        const open = await this.#desk.question(from, approval);
        if (open?.kind === "guard") {
          if (open.blocked !== undefined) {
            throw new GauntletError("denied", open.blocked);
          }
          requireSame(open.digest, given.digest);
        }
        const word = given.kind === "guard-approve" ? "approve" : "deny";
        await this.#run(guardCommands, `guard ${word}`, {
          positionals: [approval],
          strings: { "state-dir": stateDir },
          booleans: word === "approve" ? ["yes"] : [],
        });
        return word === "approve" ? "approved" : "denied";
      }
      case "kill": {
        const { name, reason } = given;
        const said = await this.#run(riskCommands, "risk kill", {
          positionals: [from.dir],
          strings: { by: this.#by, reason, name },
          booleans: ["json"],
        });
        const result = parseJson(said);
        return isRecord(result) && result.engaged === true
          ? "the kill switch is engaged"
          : "the kill switch was requested. The desk that is running picks it up in its next round, and it is not engaged before that";
      }
      default:
        return unreachable(given);
    }
  }

  async #agent(
    word: string,
    positionals: readonly string[],
    flags: Readonly<Record<string, string | undefined>>,
  ): Promise<string> {
    const said = await this.#run(agentCommands, `agent ${word}`, {
      positionals,
      strings: { by: this.#by, ...flags },
      booleans: ["json"],
    });
    const result = parseJson(said);
    return isRecord(result) ? String(result.done) : "";
  }

  async #run(
    commands: readonly Command[],
    path: string,
    given: Given,
  ): Promise<string> {
    const { code, out, err } = await runQuietly(commands, path, given, {
      by: this.#by,
      cwd: this.#cwd,
      clock: this.#clock,
      signal: this.#signal,
    });
    if (code === EXIT.ok) return out.join("");
    throw new GauntletError(
      "conflict",
      (err || out.join("")).trim() || "refused",
    );
  }
}

function agentState(from: Source): string {
  const state = from.agentState;
  if (state !== undefined) return state;
  throw new GauntletError("denied", NO_AGENT_STATE);
}

function requireSame(now: string, shown: string): void {
  if (now === shown) return;
  throw new GauntletError(
    "conflict",
    "this is not the call that the page showed. Load the page again and read it",
  );
}
