import path from "node:path";
import { canonicalJson, isRecord } from "../base/json.ts";
import { encodeFrame, FrameReader, sha256Hex, TAG } from "./frame.ts";
import { hasCode, type JournalFs, withFile } from "./fs.ts";
import type { Signer, Verifier } from "./keys.ts";
import { isCount, isHash } from "./record.ts";
import { parseJsonOrNothing } from "./segment.ts";
import type { Head } from "./types.ts";

export const CHECKPOINT_FILE = "checkpoints.log";
const DOMAIN = "gauntlet-journal-checkpoint-v1";

// The holder of the key says: at ts, record seq of this journal had this
// hash. The hash covers every record before it.
export type Checkpoint = {
  readonly journal: string;
  readonly seq: number;
  readonly hash: string;
  readonly ts: number;
  readonly keyId: string;
  readonly signature: string;
};

function statement(item: Omit<Checkpoint, "keyId" | "signature">): string {
  const { journal, seq, hash, ts } = item;
  return canonicalJson({ journal, seq, hash, ts });
}

export function signCheckpoint(
  signer: Signer,
  journal: string,
  head: Head,
  ts: number,
): Checkpoint {
  const item = { journal, seq: head.seq, hash: head.hash, ts };
  return {
    ...item,
    keyId: signer.keyId,
    signature: signer.sign(DOMAIN, statement(item)),
  };
}

export function verifyCheckpoint(
  verifier: Verifier,
  checkpoint: Checkpoint,
): boolean {
  return (
    checkpoint.keyId === verifier.keyId &&
    verifier.verify(DOMAIN, statement(checkpoint), checkpoint.signature)
  );
}

export function encodeCheckpoint(checkpoint: Checkpoint, at: number): Buffer {
  return encodeFrame(TAG.checkpoint, at, canonicalJson(checkpoint));
}

export type CheckpointFile = {
  readonly items: readonly Checkpoint[];
  // Just past the last intact checkpoint. What follows is a torn write.
  readonly end: number;
  // Bytes known to have been synced when the last one was written.
  readonly synced: number;
  readonly tornBytes: number;
};

// Each checkpoint is synced before the next is written, so the rule for
// segments holds here too, and bad bytes in front of an intact checkpoint
// are damage.
export async function readCheckpoints(
  fs: JournalFs,
  dir: string,
  onProblem: (seq: number, problem: string) => void,
): Promise<CheckpointFile | undefined> {
  const read = async (
    file: Parameters<Parameters<typeof withFile>[3]>[0],
  ): Promise<CheckpointFile> => {
    const size = await file.size();
    const reader = new FrameReader(file, 0, size);
    const items: Checkpoint[] = [];
    let end = 0;
    let synced = 0;
    let damagedAt: number | undefined;
    for (;;) {
      const frame = await reader.next();
      if (frame === undefined) break;
      if (frame === "damaged") {
        damagedAt ??= reader.offset;
        await reader.skip();
        continue;
      }
      const last = items.at(-1)?.seq ?? 0;
      if (damagedAt !== undefined) {
        onProblem(
          last,
          `${CHECKPOINT_FILE}: the bytes at ${damagedAt} are damaged`,
        );
        damagedAt = undefined;
      }
      const item =
        frame.tag === TAG.checkpoint && sha256Hex(frame.payload) === frame.hash
          ? toCheckpoint(parseJsonOrNothing(frame.payload))
          : undefined;
      if (!item || item.seq < last) {
        onProblem(
          last,
          `${CHECKPOINT_FILE}: the frame at ${frame.offset} is not a checkpoint that can follow the one before it`,
        );
      } else {
        items.push(item);
      }
      end = frame.end;
      synced = Math.min(frame.synced, frame.offset);
    }
    return { items, end, synced, tornBytes: size - end };
  };
  try {
    return await withFile(fs, path.join(dir, CHECKPOINT_FILE), "read", read);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

export function toCheckpoint(value: unknown): Checkpoint | undefined {
  if (!isRecord(value)) return undefined;
  const { journal, seq, hash, ts, keyId, signature } = value;
  if (
    typeof journal !== "string" ||
    !isCount(seq) ||
    !isHash(hash) ||
    typeof ts !== "number" ||
    !isHash(keyId) ||
    typeof signature !== "string"
  ) {
    return undefined;
  }
  return { journal, seq, hash, ts, keyId, signature };
}
