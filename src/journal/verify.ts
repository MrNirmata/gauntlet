import { isGauntletError } from "../base/errors.ts";
import { canonicalJson } from "../base/json.ts";
import { ANCHOR_FILE, anchorProblem } from "./anchor.ts";
import {
  CHECKPOINT_FILE,
  type Checkpoint,
  readCheckpoints,
  verifyCheckpoint,
} from "./checkpoint.ts";
import type { JournalFs } from "./fs.ts";
import type { Verifier } from "./keys.ts";
import type { Ledger } from "./ledger.ts";
import { lockHolder } from "./lock.ts";
import { type Listing, listJournal, notThere } from "./recover.ts";
import {
  Chain,
  goneOr,
  type Segment,
  type SegmentScan,
  scanSegment,
} from "./segment.ts";
import type { Head, VerifyProblem, VerifyReport } from "./types.ts";

// A journal with more wrong with it than this has the rest counted in one
// line.
const MAX_PROBLEMS = 100;

export type FileVerifyReport = VerifyReport & {
  readonly journal: string | undefined;
  // The records start after this one. Seq 0, or the last archived record.
  readonly after: Head;
  readonly segments: number;
  readonly checkpoints: {
    readonly count: number;
    // False when no public key was given. Then the checkpoints were held
    // against the chain, and nothing says who wrote them.
    readonly signaturesChecked: boolean;
    readonly last: Checkpoint | undefined;
  };
};

export type VerifyOptions = {
  readonly verifiers: readonly Verifier[];
  // Checkpoints that were kept somewhere else.
  readonly kept?: readonly Checkpoint[];
  // For a journal that is open here: what it holds, so that what comes in
  // meanwhile is left alone and the memory is checked against the disk.
  readonly open?: {
    readonly segments: readonly Segment[];
    readonly head: Head;
    readonly versions: ReadonlyMap<string, number>;
  };
};

// Reads every byte of every segment. It uses no index and trusts nothing that
// an open journal has in memory.
export async function verifyDirectory(
  fs: JournalFs,
  dir: string,
  options: VerifyOptions,
): Promise<FileVerifyReport> {
  const problems: VerifyProblem[] = [];
  let count = 0;
  const report = (seq: number, problem: string): void => {
    count += 1;
    if (problems.length < MAX_PROBLEMS) problems.push({ seq, problem });
  };

  // Before the segments: see recover().
  const stored = await readCheckpoints(fs, dir, report);
  const checkpoints = [...(stored?.items ?? []), ...(options.kept ?? [])];
  let listing: Listing | undefined;
  try {
    listing = await listJournal(fs, dir);
  } catch (error) {
    if (!isGauntletError(error, "corrupt")) throw error;
    report(Number(error.details.seq ?? 0), error.message);
  }
  if (!listing && count === 0) {
    if (checkpoints.length === 0) throw notThere(dir);
    report(0, `there is a ${CHECKPOINT_FILE} and there are no segments`);
  }

  let records = 0;
  let segments = 0;
  let after: Head = { seq: 0, hash: "" };
  let head = after;
  if (listing) {
    const { start, journal, anchor } = listing;
    after = start.head;
    const { verifiers, open } = options;
    const distrust = anchor && anchorProblem(anchor, verifiers);
    if (distrust !== undefined && verifiers.length > 0) {
      report(start.base, `${ANCHOR_FILE}: ${distrust}`);
    }
    // One in checkpoints.log can stay behind when its record is archived. One
    // that was kept was given to be checked, and must not pass unchecked.
    for (const { seq } of options.kept ?? []) {
      if (seq < start.base && distrust !== undefined) {
        report(
          seq,
          `the checkpoint at ${seq} covers records that were archived, and no key given here signed the anchor in their place. Check it against the archive with record ${seq}`,
        );
      }
    }
    const chain = new Chain(after, (stream) => start.version(stream));
    const held = holdCheckpoints(checkpoints, journal, verifiers, report);
    held(after);
    const names = open
      ? open.segments.map((segment) => segment.name)
      : listing.segments;
    let last: SegmentScan | undefined;
    for (const [index, name] of names.entries()) {
      segments += 1;
      const until = open?.segments[index]?.end;
      try {
        last = await scanSegment({
          fs,
          dir,
          name,
          journal,
          from: 0,
          ...(until === undefined ? {} : { until }),
          last: index === names.length - 1,
          chain,
          onProblem: report,
          onRecord: (record, _offset, payload) => {
            records += 1;
            const { hash: _, ...body } = record;
            if (canonicalJson(body) !== payload) {
              report(record.seq, `record ${record.seq} is not canonical JSON`);
            }
            held({ seq: record.seq, hash: record.hash });
          },
        });
      } catch (error) {
        throw goneOr(error);
      }
    }
    head = chain.head;
    // A write in progress looks the same as a torn one.
    if (last?.torn && (open !== undefined || !lockHolder(dir))) {
      const { segment, offset, bytes, reason } = last.torn;
      report(
        head.seq + 1,
        `${segment}: ${reason} in the last ${bytes} bytes, from ${offset}`,
      );
    }
    for (const { seq } of checkpoints) {
      if (seq > head.seq) {
        report(
          head.seq + 1,
          `the journal ends at record ${head.seq}, and a checkpoint covers record ${seq}: the end was cut off`,
        );
      }
    }
    if (open) compareWithMemory(open, chain, start, report);
  }
  if (stored && stored.tornBytes > 0 && !lockHolder(dir)) {
    report(
      head.seq,
      `${CHECKPOINT_FILE}: incomplete checkpoint in the last ${stored.tornBytes} bytes`,
    );
  }
  if (count > problems.length) {
    problems.push({
      seq: head.seq,
      problem: `and ${count - problems.length} more problems`,
    });
  }
  return {
    ok: count === 0,
    records,
    head,
    problems,
    journal: listing?.journal,
    after,
    segments,
    checkpoints: {
      count: stored?.items.length ?? 0,
      signaturesChecked: options.verifiers.length > 0,
      last: stored?.items.at(-1),
    },
  };
}

// Checks the signatures now, and each record against the checkpoints for it
// as it comes by.
function holdCheckpoints(
  checkpoints: readonly Checkpoint[],
  journal: string,
  verifiers: readonly Verifier[],
  report: (seq: number, problem: string) => void,
): (head: Head) => void {
  const bySeq = new Map<number, Checkpoint[]>();
  for (const checkpoint of checkpoints) {
    const { seq, keyId } = checkpoint;
    if (checkpoint.journal !== journal) {
      report(seq, `the checkpoint at ${seq} belongs to another journal`);
      continue;
    }
    if (verifiers.length > 0) {
      const verifier = verifiers.find((item) => item.keyId === keyId);
      if (!verifier) {
        report(
          seq,
          `the checkpoint at ${seq} is signed by another key, ${keyId}`,
        );
      } else if (!verifyCheckpoint(verifier, checkpoint)) {
        report(seq, `the signature of the checkpoint at ${seq} is wrong`);
      }
    }
    const same = bySeq.get(seq);
    if (same) same.push(checkpoint);
    else bySeq.set(seq, [checkpoint]);
  }
  return ({ seq, hash }) => {
    for (const checkpoint of bySeq.get(seq) ?? []) {
      if (checkpoint.hash !== hash) {
        report(
          seq,
          `record ${seq} does not have the hash a checkpoint gives it`,
        );
      }
    }
  };
}

function compareWithMemory(
  open: NonNullable<VerifyOptions["open"]>,
  chain: Chain,
  start: Ledger,
  report: (seq: number, problem: string) => void,
): void {
  if (chain.head.seq !== open.head.seq || chain.head.hash !== open.head.hash) {
    report(
      open.head.seq,
      `the open journal is at record ${open.head.seq}, and the disk at ${chain.head.seq}`,
    );
  }
  const names = new Set([
    ...open.versions.keys(),
    ...start.names(),
    ...chain.streams(),
  ]);
  for (const name of names) {
    const inMemory = open.versions.get(name) ?? 0;
    const onDisk = chain.versionOf(name);
    if (inMemory !== onDisk) {
      report(
        open.head.seq,
        `${name} is at version ${inMemory} in the open journal and ${onDisk} on disk`,
      );
    }
  }
}
