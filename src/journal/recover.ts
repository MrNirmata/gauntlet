import path from "node:path";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import { ANCHOR_FILE, type Anchor, readAnchor } from "./anchor.ts";
import { Catalog } from "./catalog.ts";
import {
  CHECKPOINT_FILE,
  type CheckpointFile,
  readCheckpoints,
} from "./checkpoint.ts";
import { FrameReader } from "./frame.ts";
import {
  hasCode,
  type JournalFs,
  readAt,
  removeIfThere,
  TEMPORARY,
  withFile,
  writeAll,
} from "./fs.ts";
import { INDEX_FILE, readIndex } from "./index-file.ts";
import { Ledger } from "./ledger.ts";
import { genesisHash } from "./record.ts";
import {
  Chain,
  corrupt,
  firstSeqOf,
  readHeader,
  type Segment,
  scanSegment,
  type Torn,
} from "./segment.ts";
import type { Head, JournalRecord } from "./types.ts";

export type Recovery = {
  // Bytes a crash left behind the last complete batch. Opening for writing
  // cuts them off, opening read-only leaves them.
  readonly torn: Torn | undefined;
  readonly tornCheckpointBytes: number;
  // Why the index was not used, when there was one.
  readonly indexRejected: string | undefined;
  // Records read from the segments, and not taken from the index.
  readonly scanned: number;
};

export type Recovered = {
  readonly anchor: Anchor | undefined;
  readonly catalog: Catalog;
  // How the last segment ends. Undefined when it was not read, because the
  // index covers all of it.
  readonly tail: Tail | undefined;
  readonly checkpoints: CheckpointFile | undefined;
  readonly recovery: Recovery;
};

export type Tail = { readonly synced: number; readonly clean: boolean };

export type Listing = {
  readonly journal: string;
  // Where the segments start: the anchor, or the genesis.
  readonly start: Ledger;
  readonly anchor: Anchor | undefined;
  readonly segments: readonly string[];
  // Segments that are in the archive and were not removed here.
  readonly leftovers: readonly string[];
};

// Undefined for a directory with no journal in it.
export async function listJournal(
  fs: JournalFs,
  dir: string,
): Promise<Listing | undefined> {
  let names: readonly string[];
  try {
    names = await fs.list(dir);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
  const found = names.filter((name) => firstSeqOf(name) !== undefined).sort();
  // After the list. Read before it, the anchor could be older than a list
  // from which an archiver has just taken segments.
  const anchor = await readAnchor(fs, dir);
  if (anchor) {
    const start = Ledger.restore(anchor.ledger);
    const isGone = (name: string): boolean =>
      (firstSeqOf(name) as number) <= start.base;
    return {
      journal: anchor.journal,
      start,
      anchor,
      segments: found.filter((name) => !isGone(name)),
      leftovers: found.filter(isGone),
    };
  }
  const first = found[0];
  if (first === undefined) return undefined;
  if (firstSeqOf(first) !== 1) {
    corrupt(
      1,
      `the journal starts at ${first}, and there is no ${ANCHOR_FILE}`,
    );
  }
  const header = await withFile(fs, path.join(dir, first), "read", readHeader);
  if (!header) corrupt(1, `${first}: the header is damaged`);
  const { journal } = header;
  return {
    journal,
    start: new Ledger({ seq: 0, hash: genesisHash(journal) }),
    anchor: undefined,
    segments: found,
    leftovers: [],
  };
}

// Reads a directory and changes nothing in it.
export async function recover(
  fs: JournalFs,
  dir: string,
): Promise<Recovered | undefined> {
  // Before the segments. A writer signs what is on disk already, so every
  // checkpoint read here covers records that the scan below gets to.
  const checkpoints = await readCheckpoints(fs, dir, corrupt);
  const listing = await listJournal(fs, dir);
  if (!listing) {
    if (checkpoints && checkpoints.items.length > 0) {
      corrupt(0, `there is a ${CHECKPOINT_FILE} and there are no segments`);
    }
    return undefined;
  }
  const { journal, start } = listing;
  const index = await readIndex(
    fs,
    dir,
    journal,
    start.base,
    new Set(listing.segments),
  );
  let result: Replay | undefined;
  let indexRejected = index?.ok === false ? index.reason : undefined;
  if (index?.ok) {
    try {
      result = await replay(fs, dir, index.catalog, listing.segments);
    } catch (error) {
      // The chain does not go on from what the index says. Which of the two
      // is wrong, only the chain can tell.
      if (!isGauntletError(error, "corrupt")) throw error;
      indexRejected = "the chain does not continue from it";
    }
  }
  result ??= await replay(
    fs,
    dir,
    new Catalog(journal, start),
    listing.segments,
  );
  const { catalog, tail, torn, scanned } = result;
  const last = checkpoints?.items.at(-1);
  if (last) await holdToCheckpoint(fs, dir, catalog, last, journal);
  return {
    anchor: listing.anchor,
    catalog,
    tail,
    checkpoints,
    recovery: {
      torn,
      tornCheckpointBytes: checkpoints?.tornBytes ?? 0,
      indexRejected,
      scanned,
    },
  };
}

export type Replay = {
  readonly catalog: Catalog;
  readonly tail: Tail | undefined;
  readonly torn: Torn | undefined;
  readonly scanned: number;
};

// Takes the catalog from where it ends to the end of the segments.
export async function replay(
  fs: JournalFs,
  dir: string,
  catalog: Catalog,
  names: readonly string[],
  onRecord?: (record: JournalRecord) => void,
): Promise<Replay> {
  const { ledger, journal } = catalog;
  const chain = new Chain(ledger.head, (stream) => ledger.version(stream));
  let scanned = 0;
  let tail: Tail | undefined;
  let torn: Torn | undefined;
  const current = catalog.last;
  const rest = names.filter(
    (name) => current === undefined || name > current.name,
  );
  const scan = async (segment: Segment, isLast: boolean): Promise<void> => {
    const result = await scanSegment({
      fs,
      dir,
      name: segment.name,
      journal,
      from: segment.end,
      last: isLast,
      chain,
      onProblem: corrupt,
      onRecord: (record, offset) => {
        catalog.addRecord(record, offset);
        scanned += 1;
        onRecord?.(record);
      },
    });
    // An index that covers the whole file leaves nothing to scan, and then
    // nothing is known of how the file ends.
    const moved = result.end > segment.end;
    segment.end = result.end;
    segment.sealed = result.sealed;
    torn = result.torn;
    tail =
      moved || torn
        ? { synced: result.synced, clean: result.clean }
        : undefined;
  };
  if (current && !current.sealed) await scan(current, rest.length === 0);
  for (const [index, name] of rest.entries()) {
    const firstSeq = firstSeqOf(name) as number;
    const expected = ledger.head.seq + 1;
    if (firstSeq !== expected) {
      corrupt(
        expected,
        `record ${expected} is missing: the next segment is ${name}`,
      );
    }
    const segment = { name, firstSeq, end: 0, sealed: false };
    catalog.addSegment(segment);
    await scan(segment, index === rest.length - 1);
  }
  return { catalog, tail, torn, scanned };
}

// A checkpoint is written after what it covers was synced. A journal that
// ends before it lost records that were on disk, and no crash does that.
async function holdToCheckpoint(
  fs: JournalFs,
  dir: string,
  catalog: Catalog,
  checkpoint: Head & { readonly journal: string },
  journal: string,
): Promise<void> {
  const { seq, hash } = checkpoint;
  const { head, base } = catalog.ledger;
  if (checkpoint.journal !== journal) {
    corrupt(seq, `the checkpoints belong to journal ${checkpoint.journal}`);
  }
  if (seq > head.seq) {
    corrupt(
      head.seq + 1,
      `the journal ends at record ${head.seq}, and a checkpoint covers record ${seq}: the end was cut off`,
    );
  }
  let actual: string | undefined;
  if (seq === head.seq) actual = head.hash;
  else if (seq > base) actual = await hashAt(fs, dir, catalog, seq);
  // Up to the base there is nothing left to compare with.
  if (seq > base && actual !== hash) {
    corrupt(seq, `record ${seq} does not have the hash a checkpoint gives it`);
  }
}

export async function hashAt(
  fs: JournalFs,
  dir: string,
  catalog: Catalog,
  seq: number,
): Promise<string | undefined> {
  const { segment, start, end } = catalog.locate(seq);
  return withFile(fs, path.join(dir, segment.name), "read", async (file) => {
    const frame = await new FrameReader(file, start, end).next();
    return typeof frame === "object" ? frame.hash : undefined;
  });
}

// Makes the disk agree with what was recovered, before anything is written.
export async function repair(
  fs: JournalFs,
  dir: string,
  recovered: Recovered,
): Promise<void> {
  const { catalog, tail, checkpoints } = recovered;
  for (const name of await fs.list(dir)) {
    if (name.endsWith(TEMPORARY) && isOurs(name)) {
      await removeIfThere(fs, path.join(dir, name));
    }
  }
  // A crash can come between a rename and the sync of its directory.
  await fs.syncDir(dir);
  const last = catalog.last;
  if (last && tail) {
    await settle(fs, path.join(dir, last.name), tail.synced, last.end);
  }
  if (checkpoints) {
    const file = path.join(dir, CHECKPOINT_FILE);
    await settle(fs, file, checkpoints.synced, checkpoints.end);
  }
}

// Cuts the file at `end`, and writes what follows `synced` once more. Those
// bytes were read back, but perhaps from the cache: the process before this
// one can have died before its sync, and after a failed sync a kernel can hold
// pages that it takes for written and that are not on the disk.
async function settle(
  fs: JournalFs,
  name: string,
  synced: number,
  end: number,
): Promise<void> {
  await withFile(fs, name, "update", async (file) => {
    if ((await file.size()) > end) await file.truncate(end);
    await writeAll(file, await readAt(file, synced, end), synced);
    await file.sync();
  });
}

function isOurs(name: string): boolean {
  const target = name.slice(0, -TEMPORARY.length);
  return (
    firstSeqOf(target) !== undefined ||
    [INDEX_FILE, ANCHOR_FILE, CHECKPOINT_FILE].includes(target)
  );
}

export function notThere(dir: string): GauntletError {
  return new GauntletError("not-found", `there is no journal in ${dir}`);
}
