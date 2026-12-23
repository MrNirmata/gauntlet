import path from "node:path";
import { GauntletError } from "../base/errors.ts";
import { canonicalJson, isRecord } from "../base/json.ts";
import { encodeFrame, parseFrame, sha256Hex, TAG } from "./frame.ts";
import { type JournalFs, readWhole, writeAtomic } from "./fs.ts";
import { toKeys, toStreams } from "./index-file.ts";
import type { Signer, Verifier } from "./keys.ts";
import type { Ledger, LedgerSnapshot } from "./ledger.ts";
import { parseJsonOrNothing, toHead } from "./segment.ts";

export const ANCHOR_FILE = "anchor";
const DOMAIN = "gauntlet-journal-anchor-v1";

// Stands in for the segments that went to the archive: where the chain goes
// on from, how far each stream was, and which keys were used.
export type Anchor = {
  readonly journal: string;
  readonly ledger: LedgerSnapshot;
  readonly signature: AnchorSignature | undefined;
  // What the signature covers.
  readonly text: string;
};

type AnchorSignature = { readonly keyId: string; readonly signature: string };

export function encodeAnchor(
  journal: string,
  ledger: Ledger,
  signer: Signer | undefined,
): Buffer {
  const { base, head, streams, keys } = ledger.snapshot();
  if (base !== head.seq) {
    throw new GauntletError("internal", "an anchor covers archived records");
  }
  const text = canonicalJson({ journal, head, streams, keys });
  const signature = signer && {
    keyId: signer.keyId,
    signature: signer.sign(DOMAIN, text),
  };
  return encodeFrame(
    TAG.anchor,
    0,
    canonicalJson({ statement: text, ...signature }),
  );
}

export async function writeAnchor(
  fs: JournalFs,
  dir: string,
  bytes: Uint8Array,
): Promise<void> {
  await writeAtomic(fs, path.join(dir, ANCHOR_FILE), bytes);
}

export async function readAnchor(
  fs: JournalFs,
  dir: string,
): Promise<Anchor | undefined> {
  const bytes = await readWhole(fs, path.join(dir, ANCHOR_FILE));
  if (bytes === undefined) return undefined;
  const anchor = decode(bytes);
  if (!anchor) {
    throw new GauntletError(
      "corrupt",
      "the anchor of the archived records is damaged",
      { details: { seq: 0 } },
    );
  }
  return anchor;
}

function decode(bytes: Buffer): Anchor | undefined {
  const frame = parseFrame(bytes, 0, bytes.length);
  if (
    typeof frame === "string" ||
    frame.tag !== TAG.anchor ||
    frame.end !== bytes.length ||
    sha256Hex(frame.payload) !== frame.hash
  ) {
    return undefined;
  }
  const outer = parseJsonOrNothing(frame.payload);
  if (!isRecord(outer) || typeof outer.statement !== "string") return undefined;
  const { statement: text, keyId, signature } = outer;
  const value = parseJsonOrNothing(Buffer.from(text));
  if (!isRecord(value) || typeof value.journal !== "string") return undefined;
  const head = toHead(value.head);
  const streams = toStreams(value.streams);
  const keys = toKeys(value.keys);
  if (!head || !streams || !keys) return undefined;
  // At 0 nothing was archived. An anchor there would only stand in for the
  // genesis, and no archive() writes one.
  if (head.seq === 0) return undefined;
  if (keys.some(([id]) => id >= streams.length)) return undefined;
  return {
    journal: value.journal,
    ledger: { base: head.seq, head, streams, keys, streamOf: [] },
    signature:
      typeof keyId === "string" && typeof signature === "string"
        ? { keyId, signature }
        : undefined,
    text,
  };
}

// What gets signed here covers the archived records too, and the anchor is all
// that is left of them. So a signature on top of an anchor that none of these
// keys signed would vouch for whatever someone wrote there.
export function checkAnchor(
  anchor: Anchor | undefined,
  settings: {
    readonly signer: Signer | undefined;
    readonly verifiers: readonly Verifier[];
    readonly trustAnchor: boolean;
  },
): void {
  if (!anchor || !settings.signer || settings.trustAnchor) return;
  const problem = anchorProblem(anchor, settings.verifiers);
  if (problem === undefined) return;
  throw new GauntletError(
    "corrupt",
    `${problem}, so nothing is signed on top of it. Give the public key it was signed with, or trustAnchor if you know that it is right`,
    { details: { seq: anchor.ledger.head.seq } },
  );
}

// What is wrong with the signature, for someone who holds these keys.
export function anchorProblem(
  anchor: Anchor,
  verifiers: readonly Verifier[],
): string | undefined {
  const { signature } = anchor;
  if (!signature) return "the anchor of the archived records is not signed";
  const verifier = verifiers.find((item) => item.keyId === signature.keyId);
  if (!verifier) {
    return `the anchor of the archived records is signed by another key, ${signature.keyId}`;
  }
  return verifier.verify(DOMAIN, anchor.text, signature.signature)
    ? undefined
    : "the signature of the anchor of the archived records is wrong";
}
