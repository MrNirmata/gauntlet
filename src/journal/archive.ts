import { createHash } from "node:crypto";
import path from "node:path";
import { GauntletError } from "../base/errors.ts";
import { ANCHOR_FILE, checkAnchor, encodeAnchor } from "./anchor.ts";
import {
  CHECKPOINT_FILE,
  encodeCheckpoint,
  readCheckpoints,
} from "./checkpoint.ts";
import {
  type JournalFs,
  readAt,
  readWhole,
  removeIfThere,
  TEMPORARY,
  withFile,
  writeAll,
  writeAtomic,
} from "./fs.ts";
import type { Signer, Verifier } from "./keys.ts";
import type { Ledger } from "./ledger.ts";
import { listJournal } from "./recover.ts";
import {
  Chain,
  corrupt,
  firstSeqOf,
  readHeader,
  type Segment,
  scanSegment,
} from "./segment.ts";
import type { Head } from "./types.ts";

// In a directory that holds this file nobody appends. The live journal goes
// on from the same record, and two journals would have one id and two
// histories.
export const ARCHIVE_MARKER = "ARCHIVE";
const COPY_CHUNK_BYTES = 1024 * 1024;

export type ArchiveReport = {
  readonly to: string;
  readonly segments: readonly string[];
  readonly bytes: number;
  // The journal goes on after this record.
  readonly after: Head;
};

export type CopyOptions = {
  readonly fs: JournalFs;
  readonly dir: string;
  readonly to: string;
  // Sealed, and the oldest ones the journal has.
  readonly segments: readonly Segment[];
  // What the segment after them says it follows, or the head of the journal
  // when there is none.
  readonly next: Segment | undefined;
  readonly head: Head;
  readonly signer: Signer | undefined;
  readonly verifiers: readonly Verifier[];
  readonly trustAnchor: boolean;
};

export type Copied = {
  readonly anchor: Buffer;
  readonly after: Head;
  readonly bytes: number;
};

// Puts copies of the segments in `to` and reads them back. The journal is not
// touched. What is in `to` afterwards is a journal of its own: it starts at
// the genesis or at the anchor of the archive before it, and verify and
// openFileJournal with readOnly take it as it is.
export async function copyToArchive(options: CopyOptions): Promise<Copied> {
  const { fs, dir, to, segments } = options;
  const listing = await listJournal(fs, dir);
  if (!listing) throw new GauntletError("not-found", `no journal in ${dir}`);
  const { journal, start } = listing;
  const from = start.base;
  checkAnchor(listing.anchor, options);

  const ledger = await checkSegments(options, journal, start);
  const after = ledger.head;
  const expected = options.next
    ? await withFile(
        fs,
        path.join(dir, options.next.name),
        "read",
        async (file) => (await readHeader(file))?.after,
      )
    : options.head;
  if (expected?.seq !== after.seq || expected.hash !== after.hash) {
    corrupt(
      after.seq + 1,
      `the journal does not go on from record ${after.seq}`,
    );
  }

  await prepareTarget(options, journal);
  let bytes = 0;
  for (const segment of segments) {
    await copyFile(
      fs,
      path.join(dir, segment.name),
      path.join(to, segment.name),
    );
    bytes += segment.end;
  }
  const checkpoints = await readCheckpoints(fs, dir, corrupt);
  const covered = (checkpoints?.items ?? []).filter(
    (item) => item.seq >= from && item.seq <= after.seq,
  );
  if (covered.length > 0) {
    const frames: Buffer[] = [];
    let at = 0;
    for (const item of covered) {
      const frame = encodeCheckpoint(item, at);
      frames.push(frame);
      at += frame.length;
    }
    await writeAtomic(
      fs,
      path.join(to, CHECKPOINT_FILE),
      Buffer.concat(frames),
    );
  }
  return {
    anchor: encodeAnchor(journal, ledger, options.signer),
    after,
    bytes,
  };
}

// An anchor vouches for what it replaces, so all of it is read again first.
async function checkSegments(
  options: CopyOptions,
  journal: string,
  ledger: Ledger,
): Promise<Ledger> {
  const chain = new Chain(ledger.head, (stream) => ledger.version(stream));
  for (const { name } of options.segments) {
    await scanSegment({
      fs: options.fs,
      dir: options.dir,
      name,
      journal,
      from: 0,
      last: false,
      chain,
      onProblem: corrupt,
      onRecord: (record) => ledger.add(record),
    });
  }
  ledger.archiveTo(ledger.head.seq);
  return ledger;
}

// The target is new, or it holds part of this same archive from a try that
// did not finish.
async function prepareTarget(
  options: CopyOptions,
  journal: string,
): Promise<void> {
  const { fs, dir, to } = options;
  await fs.mkdir(to);
  await fs.syncDir(path.dirname(to));
  const names = new Set(options.segments.map((segment) => segment.name));
  const marker = Buffer.from(`${journal}\n`);
  const found = await fs.list(to);
  const strange = found.find(
    (name) =>
      (firstSeqOf(name) !== undefined || name === ANCHOR_FILE) &&
      !found.includes(ARCHIVE_MARKER),
  );
  const other = found.find(
    (name) => firstSeqOf(name) !== undefined && !names.has(name),
  );
  if (strange !== undefined || other !== undefined) {
    throw new GauntletError(
      "conflict",
      `${to} holds another journal or another archive. Every archive gets a directory of its own`,
    );
  }
  // First, so that half an archive is an archive too.
  await writeAtomic(fs, path.join(to, ARCHIVE_MARKER), marker);
  const before = await readWhole(fs, path.join(dir, ANCHOR_FILE));
  if (before) await writeAtomic(fs, path.join(to, ANCHOR_FILE), before);
}

async function copyFile(
  fs: JournalFs,
  from: string,
  to: string,
): Promise<void> {
  const digest = await digestOfFile(fs, from);
  let present = await digestOfFile(fs, to);
  if (present === undefined) {
    const temporary = to + TEMPORARY;
    await removeIfThere(fs, temporary);
    await withFile(fs, from, "read", (source) =>
      withFile(fs, temporary, "create", async (target) => {
        const size = await source.size();
        for (let at = 0; at < size; at += COPY_CHUNK_BYTES) {
          const end = Math.min(size, at + COPY_CHUNK_BYTES);
          await writeAll(target, await readAt(source, at, end), at);
        }
        await target.sync();
      }),
    );
    present = await digestOfFile(fs, temporary);
    if (present === digest) {
      await fs.rename(temporary, to);
      await fs.syncDir(path.dirname(to));
    }
  }
  if (digest === undefined || present !== digest) {
    throw new GauntletError(
      "conflict",
      `${to} is not a copy of ${from}. The journal is unchanged`,
    );
  }
}

async function digestOfFile(
  fs: JournalFs,
  file: string,
): Promise<string | undefined> {
  if (!(await exists(fs, file))) return undefined;
  return withFile(fs, file, "read", async (opened) => {
    const hash = createHash("sha256");
    const size = await opened.size();
    for (let at = 0; at < size; at += COPY_CHUNK_BYTES) {
      const end = Math.min(size, at + COPY_CHUNK_BYTES);
      hash.update(await readAt(opened, at, end));
    }
    return hash.digest("hex");
  });
}

async function exists(fs: JournalFs, file: string): Promise<boolean> {
  return (await fs.list(path.dirname(file))).includes(path.basename(file));
}
