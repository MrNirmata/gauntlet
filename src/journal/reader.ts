import { GauntletError, isGauntletError } from "../base/errors.ts";
import { checkAnchor, readAnchor } from "./anchor.ts";
import { buildBundle } from "./bundle.ts";
import type { Catalog } from "./catalog.ts";
import { JournalCore } from "./core.ts";
import { noSigningKey } from "./keys.ts";
import { Ledger } from "./ledger.ts";
import { lockHolder } from "./lock.ts";
import { genesisHash } from "./record.ts";
import {
  hashAt,
  listJournal,
  notThere,
  type Recovered,
  recover,
  replay,
} from "./recover.ts";
import { goneOr } from "./segment.ts";
import {
  type FileJournal,
  MAX_GROUP_BYTES,
  type Settings,
} from "./settings.ts";
import { SegmentStore } from "./store.ts";
import { verifyDirectory } from "./verify.ts";

// What reading a journal looks like, whoever writes it.
export function readingSide(
  settings: Settings,
  catalog: Catalog,
  core: JournalCore,
): Omit<
  FileJournal,
  "recovery" | "checkpoint" | "seal" | "archive" | "refresh" | "verify"
> {
  return {
    id: catalog.journal,
    append: (records, options) => core.append(records, options),
    read: (options) => core.read(options),
    version: (stream) => core.version(stream),
    streams: (prefix) => core.streams(prefix),
    head: () => core.head(),
    subscribe: (listener) => core.subscribe(listener),
    close: () => core.close(),
    firstSeq: () => catalog.ledger.base + 1,
    exportStream: async (stream) => {
      const { signer, clock } = settings;
      if (!signer) throw noSigningKey();
      const { base } = catalog.ledger;
      const start = await startOf(settings, catalog);
      return buildBundle(
        {
          journal: catalog.journal,
          after: start.head,
          head: core.head(),
          records: core.read({ from: base + 1 }),
          startOf: (name) => start.version(name),
        },
        stream,
        signer,
        clock.now(),
      );
    },
  };
}

// The ledger as it was before the first record that is here.
export async function startOf(
  settings: Settings,
  catalog: Catalog,
): Promise<Ledger> {
  const { base } = catalog.ledger;
  if (base === 0) {
    return new Ledger({ seq: 0, hash: genesisHash(catalog.journal) });
  }
  const anchor = await readAnchor(settings.fs, settings.dir);
  if (anchor?.ledger.base !== base) {
    throw new GauntletError(
      "unavailable",
      "the journal was archived in the meantime. Try again",
    );
  }
  checkAnchor(anchor, settings);
  return Ledger.restore(anchor.ledger);
}

export async function openReader(settings: Settings): Promise<FileJournal> {
  const { fs, dir } = settings;
  const recovered = await recoverBesideWriter(settings);
  const { catalog } = recovered;
  const store = new SegmentStore({
    fs,
    dir,
    catalog,
    segmentBytes: settings.segmentBytes,
  });
  const denied = new GauntletError("denied", "the journal is open read-only");
  const refuse = async (): Promise<never> => {
    throw denied;
  };
  const core = new JournalCore({
    ledger: catalog.ledger,
    backend: {
      failure: undefined,
      groupBytes: MAX_GROUP_BYTES,
      write: refuse,
      written: async () => {},
      load: (seqs) => store.load(seqs),
      close: async () => {},
    },
    clock: settings.clock,
    logger: settings.logger,
  });
  return {
    ...readingSide(settings, catalog, core),
    recovery: { ...recovered.recovery, replacedLock: undefined },
    append: refuse,
    checkpoint: refuse,
    seal: refuse,
    archive: refuse,
    refresh: () => core.exclusive(() => refresh(settings, catalog, core)),
    verify: () => verifyDirectory(fs, dir, { verifiers: settings.verifiers }),
  };
}

const OPEN_ATTEMPTS = 5;

// An archiver can take a segment between the moment it was listed and the
// moment it is opened. Then the list is read again.
async function recoverBesideWriter(settings: Settings): Promise<Recovered> {
  const { fs, dir } = settings;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const recovered = await recover(fs, dir);
      if (!recovered) throw notThere(dir);
      return recovered;
    } catch (caught) {
      const error = goneOr(caught);
      // A writer that takes back a group it could not finish can do so under
      // a scan. Damage that is really there is there the next time too.
      const isPassing =
        error !== caught ||
        (isGauntletError(error, "corrupt") && lockHolder(dir) !== undefined);
      if (!isPassing || attempt === OPEN_ATTEMPTS) throw error;
    }
  }
}

async function refresh(
  settings: Settings,
  catalog: Catalog,
  core: JournalCore,
): Promise<number> {
  const { fs, dir } = settings;
  const { head, base } = catalog.ledger;
  try {
    const listing = await listJournal(fs, dir);
    // The last group a reader saw may not have been synced. If the writer
    // took it back, what was read here is not the journal any more.
    if (
      !listing ||
      listing.start.base > head.seq ||
      (head.seq > base &&
        (await hashAt(fs, dir, catalog, head.seq)) !== head.hash)
    ) {
      throw moved();
    }
    const { scanned } = await replay(
      fs,
      dir,
      catalog,
      listing.segments,
      (record) => core.notify(record),
    );
    return scanned;
  } catch (error) {
    throw goneOr(error);
  }
}

function moved(): GauntletError {
  return new GauntletError(
    "unavailable",
    "the journal is not the one that was read. Open it again",
  );
}
