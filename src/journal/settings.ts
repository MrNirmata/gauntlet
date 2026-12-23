import path from "node:path";
import { type Clock, systemClock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import { createLogger, type Logger } from "../base/log.ts";
import type { ArchiveReport } from "./archive.ts";
import type { Bundle } from "./bundle.ts";
import type { Checkpoint } from "./checkpoint.ts";
import { type JournalFs, nodeFs } from "./fs.ts";
import {
  createSigner,
  createVerifier,
  type Signer,
  type Verifier,
} from "./keys.ts";
import type { LockOwner } from "./lock.ts";
import { isCount } from "./record.ts";
import type { Recovery } from "./recover.ts";
import type { Journal } from "./types.ts";
import type { FileVerifyReport } from "./verify.ts";

const DEFAULT_SEGMENT_BYTES = 64 * 1024 * 1024;
const MIN_SEGMENT_BYTES = 1024;
// Offsets are written as 32 bits, and the last group of a segment can go
// past the limit.
const MAX_SEGMENT_BYTES = 1024 * 1024 * 1024;
export const MAX_GROUP_BYTES = 8 * 1024 * 1024;
const DEFAULT_SYNC_INTERVAL_MS = 1000;

// When an append resolves.
// always: after its group was synced. A crash takes nothing that resolved.
// interval: after the write. A crash of the process takes nothing, a crash of
//   the machine up to the last interval.
// never: after the write. A crash of the machine takes what the kernel had
//   not written yet, which can be all of the last segment.
export type SyncPolicy = "always" | "interval" | "never";

export type FileJournalOptions = {
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly fs?: JournalFs;
  // Takes no lock, writes nothing, and can be used next to a writer.
  readonly readOnly?: boolean;
  // For a journal that is not there yet. Random when it is left out.
  readonly id?: string;
  readonly sync?: SyncPolicy;
  readonly syncIntervalMs?: number;
  // A segment past this size is sealed.
  readonly segmentBytes?: number;
  // An ed25519 private key in PEM form.
  readonly signingKey?: string;
  // Public keys whose checkpoints count in verify(). The one of signingKey
  // always does.
  readonly publicKeys?: readonly string[];
  // Sign on top of an anchor that none of these keys signed. For a journal
  // that was archived before it had a key.
  readonly trustAnchor?: boolean;
  // Sign a checkpoint when this many records came after the last one.
  readonly checkpointEvery?: number;
};

export type ArchiveOptions = {
  // A directory that is new, or that an archive() that failed left behind.
  readonly to: string;
  // Archive the segments that end at this seq or before. All sealed ones when
  // it is left out.
  readonly through?: number;
};

export type FileJournal = Omit<Journal, "verify"> & {
  readonly id: string;
  readonly recovery: Recovery & {
    // The dead process whose lock was taken over.
    readonly replacedLock: LockOwner | undefined;
  };
  // The first record that is here and not in the archive.
  firstSeq(): number;
  // Signs the head. Everything it covers is synced first.
  checkpoint(): Promise<Checkpoint>;
  exportStream(stream: string): Promise<Bundle>;
  // Ends the last segment now. False when it holds nothing.
  seal(): Promise<boolean>;
  archive(options: ArchiveOptions): Promise<ArchiveReport>;
  // For a read-only journal: takes in what a writer added since, tells the
  // subscribers, and returns how many records it was.
  refresh(): Promise<number>;
  verify(): Promise<FileVerifyReport>;
};

export type Settings = {
  readonly fs: JournalFs;
  readonly dir: string;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly sync: SyncPolicy;
  readonly syncIntervalMs: number;
  readonly segmentBytes: number;
  readonly signer: Signer | undefined;
  readonly verifiers: readonly Verifier[];
  readonly trustAnchor: boolean;
  readonly checkpointEvery: number | undefined;
};

export function readSettings(
  dir: string,
  options: FileJournalOptions,
): Settings {
  const {
    sync = "always",
    syncIntervalMs = DEFAULT_SYNC_INTERVAL_MS,
    segmentBytes = DEFAULT_SEGMENT_BYTES,
    checkpointEvery,
  } = options;
  if (!["always", "interval", "never"].includes(sync)) {
    throw invalid("sync is always, interval, or never");
  }
  if (!(syncIntervalMs > 0) || !Number.isFinite(syncIntervalMs)) {
    throw invalid("syncIntervalMs is above 0");
  }
  if (
    !isCount(segmentBytes, MIN_SEGMENT_BYTES) ||
    segmentBytes > MAX_SEGMENT_BYTES
  ) {
    throw invalid(
      `segmentBytes is from ${MIN_SEGMENT_BYTES} to ${MAX_SEGMENT_BYTES}`,
    );
  }
  const signer =
    options.signingKey === undefined
      ? undefined
      : createSigner(options.signingKey);
  if (checkpointEvery !== undefined) {
    if (!isCount(checkpointEvery, 1)) {
      throw invalid("checkpointEvery is a count, from 1");
    }
    if (!signer) throw invalid("checkpointEvery needs a signingKey");
  }
  const clock = options.clock ?? systemClock;
  return {
    fs: options.fs ?? nodeFs,
    dir: path.resolve(dir),
    clock,
    logger: options.logger ?? createLogger({ clock }),
    sync,
    syncIntervalMs,
    segmentBytes,
    signer,
    verifiers: [
      ...(signer ? [signer] : []),
      ...(options.publicKeys ?? []).map(createVerifier),
    ],
    trustAnchor: options.trustAnchor ?? false,
    checkpointEvery,
  };
}

function invalid(message: string): GauntletError {
  return new GauntletError("invalid-config", message);
}
