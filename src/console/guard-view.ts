import {
  type Decoded,
  type Decoder,
  decoders as d,
  tryDecode,
} from "../base/decode.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { type Json, sha256 } from "../base/json.ts";
import { scrubSecrets } from "../base/secrets.ts";
import { commands as guardCommands } from "../guard/cli.ts";
import { requestedOf } from "../guard/ledger.ts";
import { Standing } from "../guard/standing.ts";
import type { JournalRecord } from "../journal/index.ts";
import { printable } from "../text.ts";
import { newestFirst } from "./paging.ts";
import { cutBlock } from "./redact.ts";
import { type Person, runQuietly } from "./run-command.ts";
import type { Source, Sources } from "./sources.ts";
import type { GuardRow, LockoutRow, Page, Question } from "./types.ts";

// What the gateway decided about the calls that went through it. A record may
// have more fields than these: a decoder that refuses them would hide a call
// that a newer gateway wrote.

const json = { expects: "JSON", read: (value: unknown) => value as Json };

const call = d.object({
  call: d.string(),
  server: d.string(),
  tool: d.string(),
  principal: d.string(),
  effect: d.string(),
  tainted: d.boolean,
  args: d.optional(json),
  decision: d.string(),
  rule: d.optional(d.string()),
  reason: d.string(),
  action: d.string(),
  stage: d.optional(d.string()),
  would: d.optional(d.array(d.string())),
  inputResponses: d.optional(json),
  withheld: d.optional(
    d.record(d.object({ bytes: d.number(), sha256: d.optional(d.string()) })),
  ),
});

const outcome = d.object({
  status: d.string(),
  ran: d.string(),
  detail: d.optional(d.string()),
  ms: d.number(),
  bytes: d.number(),
  hidden: d.number(),
  secrets: d.number(),
  untrusted: d.boolean,
});

type Call = Decoded<typeof call>;

const CALL_FIELDS = [
  "call",
  "server",
  "tool",
  "principal",
  "effect",
  "tainted",
  "args",
  "decision",
  "rule",
  "reason",
  "action",
  "stage",
  "would",
  "inputResponses",
  "withheld",
] as const;
const OUTCOME_FIELDS = [
  "status",
  "ran",
  "detail",
  "ms",
  "bytes",
  "hidden",
  "secrets",
  "untrusted",
] as const;

function readFields<T>(
  record: JournalRecord,
  shape: Decoder<T>,
  fields: readonly string[],
): T {
  const data = record.data as Readonly<Record<string, Json>>;
  const known = Object.fromEntries(
    fields
      .filter((name) => Object.hasOwn(data, name))
      .map((name) => [name, data[name]]),
  );
  const result = tryDecode(shape, known);
  if (result.ok) return result.value;
  const [first] = result.problems;
  throw new GauntletError(
    "corrupt",
    `record ${record.seq}: ${first?.path}: ${first?.message}`,
  );
}

export async function recordAt(
  source: Source,
  seq: number,
): Promise<JournalRecord> {
  const { journal } = source;
  if (seq >= journal.firstSeq() && seq <= journal.head().seq) {
    for await (const record of journal.read({ from: seq, limit: 1 })) {
      return record;
    }
  }
  throw new GauntletError(
    "not-found",
    seq > 0 && seq < journal.firstSeq()
      ? `record ${seq} was archived. The journal starts at ${journal.firstSeq()}`
      : `there is no record ${seq}`,
  );
}

export async function guardCalls(
  sources: Sources,
  cursor: string | undefined,
  onlyStopped: boolean,
): Promise<Page<GuardRow>> {
  const listOf = (source: Source) =>
    onlyStopped ? source.projection.guardStopped : source.projection.guardCalls;
  const { picks, older } = newestFirst(
    sources.all
      .filter((source) => source.isReady)
      .map((source) => ({ source: source.id, list: listOf(source) })),
    cursor,
  );
  const rows: GuardRow[] = [];
  for (const { source: id, index } of picks) {
    const source = sources.get(id);
    rows.push(await rowAt(source, listOf(source).seq(index)));
  }
  return older === undefined ? { rows } : { rows, older };
}

async function rowAt(source: Source, seq: number): Promise<GuardRow> {
  const record = await recordAt(source, seq);
  const place = {
    source: source.id,
    seq,
    ts: record.ts,
    session: record.stream.slice(record.stream.indexOf(":") + 1),
  };
  let read: Call;
  try {
    read = readFields(record, call, CALL_FIELDS);
  } catch (error) {
    return {
      ...place,
      principal: "",
      server: "",
      tool: "",
      effect: "",
      tainted: false,
      decision: "unknown",
      reason: "",
      action: "unknown",
      would: [],
      withheld: [],
      problem: messageOf(error),
    };
  }
  const { args, call: _, would, inputResponses, withheld, ...rest } = read;
  const outcomeSeq = source.projection.outcomeOf(seq);
  return {
    ...place,
    ...rest,
    would: would ?? [],
    ...(args === undefined
      ? {}
      : { args: cutBlock("arguments", JSON.stringify(args, null, 2)) }),
    ...(inputResponses === undefined
      ? {}
      : {
          answers: cutBlock(
            "answers to what the server asked for",
            JSON.stringify(inputResponses, null, 2),
          ),
        }),
    withheld: Object.entries(withheld ?? {}).map(
      ([name, { bytes, sha256: known }]) =>
        `${name}, ${bytes} bytes, ${known === undefined ? "it holds a secret" : `sha256 ${known}`}`,
    ),
    ...(outcomeSeq === undefined
      ? {}
      : { outcome: await outcomeAt(source, outcomeSeq) }),
  };
}

async function outcomeAt(
  source: Source,
  seq: number,
): Promise<NonNullable<GuardRow["outcome"]>> {
  const record = await recordAt(source, seq);
  return { seq, ...readFields(record, outcome, OUTCOME_FIELDS) };
}

export const NO_GUARD_STATE =
  "this journal is not at <state dir>/slot-N/journal, so there is no way to its gateway from here. Use gauntlet guard with its configuration";

const ENDED =
  "the gateway that held this call has ended, and a part of the call was a secret that it did not write down. Nobody can approve it any more, and the agent has to ask again";
const DEFAULT_RULE = "none, the default";
const GONE = "the gateway does not list this call any more";

// A call as gauntlet guard pending prints it, and gauntlet guard approve.
type Printed = { readonly text: string };

const EXPIRES = /^expires {2}in \d+ s\n/m;
// Only the command itself starts a line like this. Text from outside has no
// line breaks, or it is indented.
const HIDDEN = /^hidden {3}/m;
// The page asks for the number of questions with every load.
export const KEEP_MS = 2000;

type Asked = {
  readonly generation: number;
  readonly seq: number;
  readonly at: number;
  readonly calls: Promise<ReadonlyMap<string, Printed>>;
};

// What waits at the gateways, and who is locked out.
export class GuardDesk {
  readonly #person: Person;
  readonly #asked = new Map<string, Asked>();

  constructor(person: Person) {
    this.#person = person;
  }

  // Calls that a gateway holds until a person decides.
  async questions(source: Source, most: number): Promise<readonly Question[]> {
    const found: Question[] = [];
    const now = this.#person.clock.now();
    for (const { id, expiresAt, seq } of source.projection.guardAsks.values()) {
      if (found.length >= most) break;
      if (expiresAt <= now) continue;
      found.push(await this.#question(source, id, seq, this.#recent(source)));
    }
    return found;
  }

  async question(source: Source, id: string): Promise<Question | undefined> {
    const ask = source.projection.guardAsks.get(id);
    return ask && ask.expiresAt > this.#person.clock.now()
      ? this.#question(source, id, ask.seq, this.#pending(source))
      : undefined;
  }

  #recent(source: Source): Asked["calls"] {
    const now = this.#person.clock.now();
    const { generation } = source;
    const { seq } = source.journal.head();
    const known = this.#asked.get(source.id);
    if (
      known?.generation === generation &&
      known.seq === seq &&
      now - known.at < KEEP_MS
    ) {
      return known.calls;
    }
    const calls = this.#pending(source);
    this.#asked.set(source.id, { generation, seq, at: now, calls });
    return calls;
  }

  async #pending(source: Source): Promise<ReadonlyMap<string, Printed>> {
    const calls = new Map<string, Printed>();
    const stateDir = source.guardState;
    if (stateDir === undefined) return calls;
    const { out } = await runQuietly(
      guardCommands,
      "guard pending",
      { strings: { "state-dir": stateDir } },
      this.#person,
    );
    // The command prints an empty line between two calls, by itself. No line
    // of a call is empty.
    let text = "";
    const end = (): void => {
      const [, id] = /^id {7}(.*)$/m.exec(text) ?? [];
      if (id !== undefined) calls.set(id, { text });
      text = "";
    };
    for (const chunk of out) {
      if (chunk === "\n") end();
      else text += chunk;
    }
    end();
    return calls;
  }

  async #question(
    source: Source,
    id: string,
    seq: number,
    pending: Asked["calls"],
  ): Promise<Question> {
    // It is awaited further down, and may fail before that.
    pending.catch(() => {});
    const record = await recordAt(source, seq);
    const request = requestedOf(record);
    const held = source.projection.heldCalls.get(id);
    const more =
      held === undefined
        ? undefined
        : readFields(await recordAt(source, held), call, CALL_FIELDS);
    let text = "";
    let blocked = source.guardState === undefined ? NO_GUARD_STATE : undefined;
    if (blocked === undefined) {
      try {
        const printed = (await pending).get(printable(id));
        if (printed) text = printed.text.replace(EXPIRES, "").trimEnd();
        else blocked = request.binding === undefined ? ENDED : GONE;
      } catch (error) {
        blocked = `the gateway cannot be asked: ${messageOf(error)}`;
      }
    }
    const { session } = request;
    const { guardState } = source;
    const tainted =
      more?.tainted === true ||
      (guardState !== undefined && new Standing(guardState).isTainted(session));
    const shown = scrubSecrets(text);
    return {
      kind: "guard",
      source: source.id,
      approval: id,
      // Of the record and of everything that the page shows from the gateway.
      digest: sha256(`${record.hash}\n${text}`),
      until: request.expiresAt,
      askedAt: record.ts,
      session,
      principal: request.principal,
      server: request.server,
      tool: request.tool,
      reason: request.reason,
      args: shown,
      redacted: shown !== text,
      withheld: HIDDEN.test(text),
      ...(more === undefined && guardState === undefined ? {} : { tainted }),
      ...(more === undefined
        ? {}
        : { effect: more.effect, rule: more.rule ?? DEFAULT_RULE }),
      ...(blocked === undefined ? {} : { blocked }),
    };
  }

  // Of every gateway whose journal is here. A gateway has a journal for each
  // slot, and one list of lockouts.
  async lockouts(sources: Sources): Promise<{
    readonly rows: readonly LockoutRow[];
    readonly absent: readonly string[];
  }> {
    const dirs = new Set(
      sources.all.flatMap((source) => source.guardState ?? []),
    );
    const rows: LockoutRow[] = [];
    const absent: string[] = [];
    for (const stateDir of dirs) {
      try {
        const found = await new Standing(stateDir).lockouts();
        rows.push(...found.map((lockout) => ({ stateDir, ...lockout })));
      } catch (error) {
        absent.push(`who is locked out at ${stateDir}: ${messageOf(error)}`);
      }
    }
    return { rows: rows.sort((a, b) => b.at - a.at), absent };
  }
}
