import type { Clock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import { type JournalRecord, payloadOf } from "../journal/index.ts";
import { recordAt } from "./guard-view.ts";
import { PAGE_ROWS } from "./paging.ts";
import { redacted } from "./redact.ts";
import type { Source } from "./sources.ts";
import type {
  JournalView,
  Page,
  RecordRow,
  RecordView,
  VerifyView,
} from "./types.ts";

// The records as they are, and whether the chain holds.

const MAX_PROBLEMS = 100;

function rowOf(source: Source, record: JournalRecord): RecordRow {
  const { seq, ts, stream, type, version } = record;
  return {
    source: source.id,
    seq,
    ts,
    stream,
    type,
    version,
    bytes: Buffer.byteLength(payloadOf(record)),
  };
}

export async function recordView(
  source: Source,
  seq: number,
): Promise<RecordView> {
  const record = await recordAt(source, seq);
  return {
    ...rowOf(source, record),
    ...(record.key === undefined ? {} : { key: record.key }),
    prev: record.prev,
    hash: record.hash,
    // Cleaned as an object, where a name still belongs to its value.
    data: JSON.stringify(redacted(record.data), null, 2),
  };
}

// Of the whole journal the newest first, by their seq, which has no gaps. Of
// one stream the oldest first, since a journal reads a stream forward.
async function recordRows(
  source: Source,
  stream: string | undefined,
  cursor: number | undefined,
): Promise<Page<RecordRow>> {
  const { journal } = source;
  const rows: RecordRow[] = [];
  if (stream !== undefined) {
    const from = cursor ?? 1;
    const limit = PAGE_ROWS + 1;
    for await (const record of journal.read({ stream, from, limit })) {
      rows.push(rowOf(source, record));
    }
    const next = rows[PAGE_ROWS];
    return next === undefined
      ? { rows }
      : { rows: rows.slice(0, PAGE_ROWS), older: String(next.seq) };
  }
  const end = Math.min(
    cursor ?? Number.POSITIVE_INFINITY,
    journal.head().seq + 1,
  );
  const start = Math.max(journal.firstSeq(), end - PAGE_ROWS);
  if (end > start) {
    const limit = end - start;
    for await (const record of journal.read({ from: start, limit })) {
      rows.push(rowOf(source, record));
    }
  }
  rows.reverse();
  return start > journal.firstSeq() ? { rows, older: String(start) } : { rows };
}

// Reads the journal from its first byte and holds every hash against the one
// before. One at a time: it takes as long as the disk does.
export class Verifier {
  readonly #clock: Clock;
  readonly #last = new Map<string, VerifyView>();
  #busy = false;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  last(source: Source): VerifyView | undefined {
    return this.#last.get(source.id);
  }

  async verify(source: Source): Promise<VerifyView> {
    const { journal } = source;
    if (this.#busy) {
      throw new GauntletError(
        "conflict",
        "a journal is being verified. Try again when it is done",
      );
    }
    this.#busy = true;
    const at = this.#clock.now();
    const begun = this.#clock.monotonic();
    try {
      const report = await journal.verify();
      const { checkpoints, problems } = report;
      const view: VerifyView = {
        at,
        ms: Math.round(this.#clock.monotonic() - begun),
        ok: report.ok,
        records: report.records,
        after: report.after.seq,
        segments: report.segments,
        head: report.head,
        problems: problems.slice(0, MAX_PROBLEMS),
        checkpoints: {
          count: checkpoints.count,
          signaturesChecked: checkpoints.signaturesChecked,
          ...(checkpoints.last ? { lastSeq: checkpoints.last.seq } : {}),
        },
      };
      // As many as there are sources, and that is bounded.
      this.#last.set(source.id, view);
      return view;
    } finally {
      this.#busy = false;
    }
  }
}

export async function journalView(
  source: Source,
  stream: string | undefined,
  cursor: number | undefined,
  verified: VerifyView | undefined,
): Promise<JournalView> {
  const { journal, projection } = source;
  return {
    source: source.info,
    journal: journal.id,
    head: journal.head(),
    firstSeq: journal.firstSeq(),
    streams: projection.streams,
    records: await recordRows(source, stream, cursor),
    ...(verified ? { verified } : {}),
  };
}
