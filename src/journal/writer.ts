import { randomUUID } from "node:crypto";
import path from "node:path";
import { Semaphore } from "../base/async.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { checkAnchor, readAnchor, writeAnchor } from "./anchor.ts";
import {
  ARCHIVE_MARKER,
  type ArchiveReport,
  copyToArchive,
} from "./archive.ts";
import { Catalog } from "./catalog.ts";
import { type Checkpoint, signCheckpoint } from "./checkpoint.ts";
import { type Backend, JournalCore } from "./core.ts";
import { removeIfThere } from "./fs.ts";
import { INDEX_FILE, writeIndex } from "./index-file.ts";
import { noSigningKey } from "./keys.ts";
import type { Entry } from "./ledger.ts";
import { acquireLock, type Lock } from "./lock.ts";
import { readingSide, startOf } from "./reader.ts";
import { genesisHash, isCount } from "./record.ts";
import { listJournal, type Recovery, recover, repair } from "./recover.ts";
import {
  type ArchiveOptions,
  type FileJournal,
  MAX_GROUP_BYTES,
  type Settings,
} from "./settings.ts";
import { SegmentStore } from "./store.ts";
import type { JournalRecord } from "./types.ts";
import { type FileVerifyReport, verifyDirectory } from "./verify.ts";

export async function openWriter(
  settings: Settings,
  id: string | undefined,
): Promise<FileJournal> {
  const { fs, dir } = settings;
  await fs.mkdir(dir);
  if ((await fs.list(dir)).includes(ARCHIVE_MARKER)) {
    throw new GauntletError(
      "denied",
      `${dir} is an archive. The journal goes on elsewhere, and this part of it is read-only`,
    );
  }
  const lock = acquireLock(dir);
  let store: SegmentStore | undefined;
  try {
    const recovered = await recover(fs, dir);
    if (recovered && id !== undefined && recovered.catalog.journal !== id) {
      throw new GauntletError(
        "conflict",
        `${dir} holds journal ${recovered.catalog.journal}, not ${id}`,
      );
    }
    checkAnchor(recovered?.anchor, settings);
    if (recovered) await repair(fs, dir, recovered);
    const journal = id ?? randomUUID();
    const catalog =
      recovered?.catalog ??
      Catalog.empty(journal, { seq: 0, hash: genesisHash(journal) });
    store = new SegmentStore({
      fs,
      dir,
      catalog,
      segmentBytes: settings.segmentBytes,
      onSealed: () => saveIndex(settings, catalog),
    });
    if (recovered) {
      const { tail, recovery } = recovered;
      await store.resume(recovery.torn === undefined && tail?.clean !== false);
      await store.resumeCheckpoints(recovered.checkpoints?.end);
    } else {
      // Now, and not at the first append: the id has to be the same when the
      // journal is opened again.
      await store.create();
      await fs.syncDir(path.dirname(dir));
    }
    const backend = new WriterBackend(
      settings,
      catalog,
      store,
      lock,
      recovered?.checkpoints?.items.at(-1)?.seq ?? catalog.ledger.base,
    );
    const core = new JournalCore({
      ledger: catalog.ledger,
      backend,
      clock: settings.clock,
      logger: settings.logger,
    });
    backend.attach(core);
    return {
      ...readingSide(settings, catalog, core),
      recovery: {
        ...(recovered?.recovery ?? NOTHING_RECOVERED),
        replacedLock: lock.replaced,
      },
      checkpoint: () => core.exclusive(() => backend.checkpoint()),
      seal: () => core.exclusive(() => backend.seal()),
      archive: (options) => backend.archive(options),
      refresh: async () => 0,
      verify: () => backend.verify(),
    };
  } catch (error) {
    await store?.close().catch(() => {});
    lock.release();
    throw error;
  }
}

const NOTHING_RECOVERED: Recovery = {
  torn: undefined,
  tornCheckpointBytes: 0,
  indexRejected: undefined,
  scanned: 0,
};

// Only when everything in the catalog is synced. An index that knows of
// records the disk may lose would vouch for them after a crash.
async function saveIndex(settings: Settings, catalog: Catalog): Promise<void> {
  const { fs, dir, logger } = settings;
  try {
    await writeIndex(fs, dir, catalog);
  } catch (error) {
    logger.warn(`cannot write ${INDEX_FILE}`, { error: messageOf(error) });
  }
}

class WriterBackend implements Backend {
  readonly groupBytes: number;
  readonly #settings: Settings;
  readonly #catalog: Catalog;
  readonly #store: SegmentStore;
  readonly #lock: Lock;
  // archive() takes away files that verify() reads.
  readonly #files = new Semaphore(1);
  readonly #timer = new AbortController();
  #core: JournalCore | undefined;
  #timerRuns = false;
  #checkpointed: number;

  constructor(
    settings: Settings,
    catalog: Catalog,
    store: SegmentStore,
    lock: Lock,
    checkpointed: number,
  ) {
    this.#settings = settings;
    this.#catalog = catalog;
    this.#store = store;
    this.#lock = lock;
    this.#checkpointed = checkpointed;
    this.groupBytes = Math.min(MAX_GROUP_BYTES, settings.segmentBytes);
  }

  attach(core: JournalCore): void {
    this.#core = core;
  }

  get failure(): GauntletError | undefined {
    return this.#store.failure;
  }

  async write(entries: readonly Entry[]): Promise<void> {
    await this.#store.write(entries, this.#settings.sync === "always");
  }

  async written(): Promise<void> {
    const { sync, checkpointEvery, logger } = this.#settings;
    const { seq } = this.#catalog.ledger.head;
    if (
      checkpointEvery !== undefined &&
      seq - this.#checkpointed >= checkpointEvery
    ) {
      try {
        await this.checkpoint();
      } catch (error) {
        logger.error("cannot write a checkpoint", { error: messageOf(error) });
      }
    }
    if (sync === "interval" && this.#store.dirty) this.#startTimer();
  }

  load(seqs: Iterable<number>): AsyncIterable<JournalRecord> {
    return this.#store.load(seqs);
  }

  async checkpoint(): Promise<Checkpoint> {
    const { signer, clock } = this.#settings;
    if (!signer) throw noSigningKey();
    const { head } = this.#catalog.ledger;
    const checkpoint = signCheckpoint(
      signer,
      this.#catalog.journal,
      head,
      clock.now(),
    );
    await this.#store.writeCheckpoint(checkpoint);
    this.#checkpointed = head.seq;
    return checkpoint;
  }

  seal(): Promise<boolean> {
    return this.#store.seal();
  }

  archive(options: ArchiveOptions): Promise<ArchiveReport> {
    return this.#files.run(() => this.#archive(options));
  }

  async #archive(options: ArchiveOptions): Promise<ArchiveReport> {
    const { fs, dir, signer, verifiers, trustAnchor } = this.#settings;
    const catalog = this.#catalog;
    const { through } = options;
    if (through !== undefined && !isCount(through, 1)) {
      throw new GauntletError("invalid-argument", "through is a seq, from 1");
    }
    const to = path.resolve(options.to);
    if (to === dir) {
      throw new GauntletError(
        "invalid-argument",
        "the archive needs a directory of its own",
      );
    }
    const last = through ?? catalog.ledger.head.seq;
    const chosen = catalog.segments.filter(
      (segment) => segment.sealed && catalog.lastSeqOf(segment) <= last,
    );
    let report: ArchiveReport = {
      to,
      segments: [],
      bytes: 0,
      after: (await startOf(this.#settings, catalog)).head,
    };
    if (chosen.length > 0) {
      // Appends go on while this copies: it reads sealed segments only.
      const { anchor, after, bytes } = await copyToArchive({
        fs,
        dir,
        to,
        segments: chosen,
        next: catalog.segments[chosen.length],
        head: catalog.ledger.head,
        signer,
        verifiers,
        trustAnchor,
      });
      await this.#running().exclusive(async () => {
        // From here on the segments are out of the journal, whether or not
        // their files are gone.
        try {
          await writeAnchor(fs, dir, anchor);
        } catch (error) {
          // It can have failed after the anchor got its name. The memory has
          // to go by what the disk says.
          const there = await readAnchor(fs, dir);
          if (there?.ledger.base === after.seq) catalog.archiveTo(after.seq);
          throw error;
        }
        catalog.archiveTo(after.seq);
      });
      report = {
        to,
        segments: chosen.map((segment) => segment.name),
        bytes,
        after,
      };
    }
    // Also what an archive() before this one did not get to.
    const leftovers = (await listJournal(fs, dir))?.leftovers ?? [];
    for (const name of leftovers) await removeIfThere(fs, path.join(dir, name));
    if (leftovers.length > 0) await fs.syncDir(dir);
    return report;
  }

  verify(): Promise<FileVerifyReport> {
    return this.#files.run(async () => {
      const { fs, dir, verifiers } = this.#settings;
      const open = await this.#running().exclusive(async () => {
        const { ledger, segments } = this.#catalog;
        const versions = new Map(
          ledger.names().map((name) => [name, ledger.version(name)]),
        );
        return {
          head: ledger.head,
          segments: segments.map((segment) => ({ ...segment })),
          versions,
        };
      });
      return verifyDirectory(fs, dir, { verifiers, open });
    });
  }

  async close(): Promise<void> {
    this.#timer.abort();
    const { sync } = this.#settings;
    try {
      if (!this.#store.failure) {
        await this.#store.mark();
        await saveIndex(this.#settings, this.#catalog);
      } else if (sync !== "always") {
        // Some appends resolved before they were on disk, and now it is known
        // that they may not get there.
        throw this.#store.failure;
      }
    } finally {
      await this.#store.close();
      this.#lock.release();
    }
  }

  #running(): JournalCore {
    if (!this.#core) {
      throw new GauntletError("internal", "the journal is not open yet");
    }
    return this.#core;
  }

  #startTimer(): void {
    if (this.#timerRuns) return;
    this.#timerRuns = true;
    const { clock, syncIntervalMs, logger } = this.#settings;
    const tick = async (): Promise<void> => {
      try {
        await clock.sleep(syncIntervalMs, this.#timer.signal);
      } catch {
        // The journal is closing, and that syncs too.
        return;
      }
      this.#timerRuns = false;
      try {
        await this.#running().exclusive(() => this.#store.sync());
      } catch (error) {
        logger.error("cannot sync the journal", { error: messageOf(error) });
      }
    };
    void tick();
  }
}
