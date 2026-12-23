import { randomUUID } from "node:crypto";
import { type Clock, systemClock } from "../base/clock.ts";
import { createLogger, type Logger } from "../base/log.ts";
import { type Bundle, buildBundle } from "./bundle.ts";
import { type Backend, JournalCore } from "./core.ts";
import { sha256Hex } from "./frame.ts";
import { createSigner, noSigningKey } from "./keys.ts";
import { type Entry, Ledger } from "./ledger.ts";
import { decodePayload, genesisHash } from "./record.ts";
import { Chain } from "./segment.ts";
import type {
  Head,
  Journal,
  JournalRecord,
  VerifyProblem,
  VerifyReport,
} from "./types.ts";

export type MemoryJournalOptions = {
  readonly clock?: Clock;
  readonly logger?: Logger;
  // Random when it is left out.
  readonly id?: string;
  // An ed25519 private key in PEM form, for exportStream.
  readonly signingKey?: string;
};

export type MemoryJournal = Journal & {
  readonly id: string;
  exportStream(stream: string): Promise<Bundle>;
};

const GROUP_BYTES = 8 * 1024 * 1024;

type Stored = { readonly payload: Buffer; readonly hash: string };

// The records as the file journal would write them, in an array. Keeping the
// bytes and not the objects means that nobody can change a record from
// outside, here as little as there.
class MemoryBackend implements Backend {
  readonly failure = undefined;
  readonly groupBytes = GROUP_BYTES;
  readonly stored: Stored[] = [];

  async write(entries: readonly Entry[]): Promise<void> {
    for (const { payload, record } of entries) {
      this.stored.push({ payload, hash: record.hash });
    }
  }

  async written(): Promise<void> {}

  async *load(seqs: Iterable<number>): AsyncGenerator<JournalRecord> {
    for (const seq of seqs) {
      const { payload, hash } = this.stored[seq - 1] as Stored;
      yield decodePayload(payload.toString(), hash);
    }
  }

  async close(): Promise<void> {}
}

// For tests and simulations. Appends are ordered, checked, and grouped by the
// same code as in the file journal. Nothing of it outlives the process.
export function memoryJournal(
  options: MemoryJournalOptions = {},
): MemoryJournal {
  const clock = options.clock ?? systemClock;
  const id = options.id ?? randomUUID();
  const start: Head = { seq: 0, hash: genesisHash(id) };
  const signer =
    options.signingKey === undefined
      ? undefined
      : createSigner(options.signingKey);
  const backend = new MemoryBackend();
  const core = new JournalCore({
    ledger: new Ledger(start),
    backend,
    clock,
    logger: options.logger ?? createLogger({ clock }),
  });

  const verify = async (): Promise<VerifyReport> => {
    const problems: VerifyProblem[] = [];
    const chain = new Chain(start, () => 0);
    const count = core.head().seq;
    for (const { payload, hash } of backend.stored.slice(0, count)) {
      const record = decodePayload(payload.toString(), hash);
      const problem =
        sha256Hex(payload) === hash
          ? chain.accept(record)
          : `record ${record.seq} does not have its hash`;
      if (problem !== undefined) problems.push({ seq: record.seq, problem });
    }
    return {
      ok: problems.length === 0,
      records: count,
      head: chain.head,
      problems,
    };
  };

  return {
    id,
    append: (records, appendOptions) => core.append(records, appendOptions),
    read: (readOptions) => core.read(readOptions),
    version: (stream) => core.version(stream),
    streams: (prefix) => core.streams(prefix),
    head: () => core.head(),
    subscribe: (listener) => core.subscribe(listener),
    verify,
    close: () => core.close(),
    exportStream: async (stream) => {
      if (!signer) throw noSigningKey();
      return buildBundle(
        {
          journal: id,
          after: start,
          head: core.head(),
          records: core.read(),
          startOf: () => 0,
        },
        stream,
        signer,
        clock.now(),
      );
    },
  };
}
