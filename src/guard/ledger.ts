import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import type { Clock } from "../base/clock.ts";
import { type Decoded, decoders as d, tryDecode } from "../base/decode.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import type { Json, JsonObject } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import {
  type AppendInput,
  type FileJournal,
  type Journal,
  type JournalRecord,
  openFileJournal,
  STREAMS,
  type SyncPolicy,
} from "../journal/index.ts";
import type { Charges, GuardRecords, SentParts } from "./types.ts";

// One gateway writes one journal, and a client starts a gateway for every
// window it has open. So the state directory has numbered slots, and each
// gateway takes the first that nobody holds.
const MAX_SLOTS = 32;

export type ApprovalRecords = {
  readonly requested: Omit<SentParts, "requestState"> & {
    readonly id: string;
    // What the approval is for. Absent when the call holds a secret:
    // nothing that depends on it is written, and the approval ends with the
    // process.
    readonly binding?: string;
    readonly session: string;
    readonly principal: string;
    readonly server: string;
    readonly tool: string;
    readonly definition: string;
    readonly policy: string;
    readonly reason: string;
    readonly expiresAt: number;
  };
  readonly granted: { readonly id: string; readonly by: string };
  readonly denied: { readonly id: string; readonly by: string };
  readonly used: { readonly id: string; readonly call: string };
};

export type LedgerOptions = {
  readonly stateDir: string;
  // For a policy that counts over all sessions. Two gateways would each count
  // for themselves, so only one may run.
  readonly alone: boolean;
  readonly sync: SyncPolicy;
  readonly clock: Clock;
  readonly logger: Logger;
};

type RecordOf<T> = {
  [K in keyof T & string]: { readonly type: K; readonly data: T[K] };
}[keyof T & string];

const MAX_UNWRITTEN = 10_000;

export class Ledger {
  readonly slot: string;
  // Of the first record that is here. Over 1 when the start is archived.
  readonly firstSeq: number;
  readonly #journal: Journal;
  readonly #logger: Logger;
  #broken: string | undefined;
  readonly #writing = new Set<Promise<unknown>>();

  constructor(slot: string, journal: Journal, logger: Logger, firstSeq = 1) {
    this.slot = slot;
    this.firstSeq = firstSeq;
    this.#journal = journal;
    this.#logger = logger;
  }

  static async open(options: LedgerOptions): Promise<Ledger> {
    const { stateDir, alone } = options;
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const slots = alone ? 1 : MAX_SLOTS;
    for (let index = 1; index <= slots; index += 1) {
      try {
        return await Ledger.at(path.join(stateDir, `slot-${index}`), options);
      } catch (error) {
        if (!isGauntletError(error, "conflict")) throw error;
      }
    }
    throw new GauntletError(
      "conflict",
      alone
        ? `another gateway uses ${stateDir}, and the policy has a budget or a limit that counts over all sessions. Run one gateway with gauntlet guard http and connect every client to it, or give each its own stateDir`
        : `${MAX_SLOTS} gateways use ${stateDir} already`,
    );
  }

  // The journal of one slot. Throws "conflict" when a gateway writes it,
  // unless it is only read.
  static async at(
    slot: string,
    options: {
      readonly clock: Clock;
      readonly logger: Logger;
      readonly sync?: SyncPolicy;
      readonly readOnly?: boolean;
    },
  ): Promise<Ledger> {
    const { clock, logger, sync = "always", readOnly = false } = options;
    const journal = await openFileJournal(path.join(slot, "journal"), {
      clock,
      logger,
      ...(readOnly ? { readOnly } : { sync }),
    });
    return new Ledger(slot, withoutReport(journal), logger, journal.firstSeq());
  }

  // Why nothing can be written any more.
  get broken(): string | undefined {
    return this.#broken;
  }

  // Resolves when the records are on the disk.
  async write(
    records: readonly (
      | ({ readonly session: string } & RecordOf<GuardRecords>)
      | ({ readonly approval: string } & RecordOf<ApprovalRecords>)
    )[],
  ): Promise<void> {
    const inputs = records.map((record): AppendInput => {
      const stream =
        "session" in record
          ? STREAMS.guard + record.session
          : STREAMS.approval + record.approval;
      return { stream, type: record.type, data: record.data as Json };
    });
    try {
      await this.#journal.append(inputs);
    } catch (error) {
      if (this.#broken === undefined) {
        this.#broken = error instanceof Error ? error.message : "unknown";
        this.#logger.error("the journal cannot be written", {
          reason: this.#broken,
        });
      }
      throw new GauntletError(
        "unavailable",
        "the journal cannot be written, so the call does not run",
        { cause: error },
      );
    }
  }

  // For what does not hold up an answer. A failure shows in the next write.
  writeLater(session: string, record: RecordOf<GuardRecords>): void {
    if (this.#writing.size >= MAX_UNWRITTEN) {
      this.#logger.warn("an outcome was not recorded, the disk is too slow");
      return;
    }
    const writing = this.write([{ session, ...record }])
      .catch(() => {})
      .finally(() => this.#writing.delete(writing));
    this.#writing.add(writing);
  }

  read(
    from: number,
    stream?: string,
    types?: readonly string[],
  ): AsyncIterable<JournalRecord> {
    return this.#journal.read({
      from,
      ...(stream === undefined ? {} : { stream }),
      ...(types === undefined ? {} : { types }),
    });
  }

  since(at: number): Promise<number> {
    return firstSince(this.#journal, this.firstSeq, at);
  }

  // When everything that was put off is written.
  async settled(): Promise<void> {
    while (this.#writing.size > 0) await Promise.all(this.#writing);
  }

  async close(): Promise<void> {
    await this.settled();
    await this.#journal.close();
  }
}

// The two journals differ in what verify returns, and nothing here calls it.
function withoutReport(journal: FileJournal): Journal {
  return {
    append: (records, options) => journal.append(records, options),
    read: (options) => journal.read(options),
    version: (stream) => journal.version(stream),
    streams: (prefix) => journal.streams(prefix),
    head: () => journal.head(),
    subscribe: (listener) => journal.subscribe(listener),
    verify: async () => {
      const { ok, records, head, problems } = await journal.verify();
      return { ok, records, head, problems };
    },
    close: () => journal.close(),
  };
}

// The seq of the first record at or after a time. The clock of a machine can
// be set back, so the search is on an order that is nearly always there, and
// the margin takes in what a small step moved.
const MARGIN_MS = 60_000;

async function firstSince(
  journal: Journal,
  first: number,
  at: number,
): Promise<number> {
  const edge = at - MARGIN_MS;
  let low = first;
  let high = journal.head().seq + 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    let found: JournalRecord | undefined;
    for await (const record of journal.read({ from: middle, limit: 1 })) {
      found = record;
    }
    if (found && found.ts < edge) low = Math.max(middle, found.seq) + 1;
    else high = middle;
  }
  return low;
}

// The slots of a state directory, for a reader.
export async function slotsOf(stateDir: string): Promise<readonly string[]> {
  let names: string[];
  try {
    names = await readdir(stateDir);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  return names
    .filter((name) => /^slot-\d{1,2}$/.test(name))
    .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
    .map((name) => path.join(stateDir, name));
}

// Every record of every slot, beside whoever writes them.
export async function* readState(
  stateDir: string,
  options: {
    readonly clock: Clock;
    readonly logger: Logger;
    readonly since?: number;
    readonly stream?: string;
    readonly types?: readonly string[];
    // For a reader that has to see everything there ever was. It throws when
    // the start is archived.
    readonly whole?: boolean;
  },
): AsyncGenerator<JournalRecord & { readonly slot: string }> {
  for (const slot of await slotsOf(stateDir)) {
    const ledger = await Ledger.at(slot, { ...options, readOnly: true }).catch(
      (error: unknown) => {
        // A gateway that made the directory and nothing else.
        if (isGauntletError(error, "not-found")) return undefined;
        throw error;
      },
    );
    if (!ledger) continue;
    try {
      const { since, stream, types, whole = false } = options;
      const start = whole ? 1 : ledger.firstSeq;
      const from = since === undefined ? start : await ledger.since(since);
      for await (const record of ledger.read(from, stream, types))
        yield { ...record, slot };
    } finally {
      await ledger.close();
    }
  }
}

const charges = d.object({
  limits: d.array(
    d.object({
      rule: d.string(),
      per: d.string(),
      scope: d.string(),
      windowMs: d.number({ min: 0 }),
    }),
  ),
  budgets: d.array(
    d.object({
      name: d.string(),
      principal: d.string(),
      amount: d.number({ min: 0 }),
    }),
  ),
});

// The charges of a call record. The journal is hash-chained, so a record that
// does not read was written by another version, and it is not guessed at.
export function chargesOf(record: JournalRecord): Charges {
  const { data } = record;
  const found = (data as JsonObject).charges;
  const result = tryDecode(charges, found);
  if (result.ok) return result.value;
  throw new GauntletError(
    "corrupt",
    `record ${record.seq} of the journal has charges that cannot be read`,
  );
}

const object = d.record({
  expects: "JSON",
  read: (value: unknown) => value as Json,
});
const withheld = d.object({
  bytes: d.number(),
  sha256: d.optional(d.string()),
});

// What was sent, as a record or another process tells it.
export const sentParts = {
  args: d.optional(object),
  inputResponses: d.optional(object),
  requestState: d.optional(d.string()),
  withheld: d.optional(
    d.object({
      arguments: d.optional(withheld),
      inputResponses: d.optional(withheld),
      requestState: d.optional(withheld),
    }),
  ),
} as const;

const requested = d.object({
  id: d.string(),
  binding: d.optional(d.string()),
  session: d.string(),
  principal: d.string(),
  server: d.string(),
  tool: d.string(),
  ...sentParts,
  definition: d.optional(d.string()),
  policy: d.string(),
  reason: d.string(),
  expiresAt: d.number(),
});

export type RequestedApproval = Decoded<typeof requested>;

export function requestedOf(record: JournalRecord): RequestedApproval {
  const result = tryDecode(requested, record.data);
  if (result.ok) return result.value;
  throw new GauntletError(
    "corrupt",
    `record ${record.seq} of the journal is an approval that cannot be read`,
  );
}
