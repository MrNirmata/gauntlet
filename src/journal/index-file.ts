import path from "node:path";
import { canonicalJson, isRecord } from "../base/json.ts";
import { Catalog } from "./catalog.ts";
import {
  encodeFrame,
  MAX_PAYLOAD_BYTES,
  parseFrame,
  sha256Hex,
  TAG,
} from "./frame.ts";
import {
  type JournalFs,
  readAt,
  readWhole,
  withFile,
  writeAtomic,
} from "./fs.ts";
import { Ledger, type LedgerSnapshot } from "./ledger.ts";
import { isCount } from "./record.ts";
import { parseJsonOrNothing, type Segment, toHead } from "./segment.ts";

export const INDEX_FILE = "index.cache";

// The catalog as it was at one record, so that opening reads only what came
// after it. One frame of JSON, and then for each record its offset and its
// stream, 4 bytes each. Losing this file costs time and nothing else.
export async function writeIndex(
  fs: JournalFs,
  dir: string,
  catalog: Catalog,
): Promise<void> {
  const { base, head, streams, keys, streamOf } = catalog.ledger.snapshot();
  const count = streamOf.length;
  if (count === 0 || catalog.offsets.length !== count) return;
  const table = Buffer.allocUnsafe(count * 8);
  for (let index = 0; index < count; index += 1) {
    table.writeUInt32LE(catalog.offsets[index] as number, index * 4);
    table.writeUInt32LE(streamOf[index] as number, (count + index) * 4);
  }
  const text = canonicalJson({
    journal: catalog.journal,
    base,
    head,
    streams,
    keys,
    segments: catalog.segments,
    table: sha256Hex(table),
  });
  if (Buffer.byteLength(text) > MAX_PAYLOAD_BYTES) return;
  await writeAtomic(
    fs,
    path.join(dir, INDEX_FILE),
    Buffer.concat([encodeFrame(TAG.index, 0, text), table]),
  );
}

export type LoadedIndex =
  | { readonly ok: true; readonly catalog: Catalog }
  | { readonly ok: false; readonly reason: string };

// Believed only if its own checksums hold, the segments it lists are there
// with the size it gives them, and the record it says is the last one is in
// its place on disk with its hash. That hash covers the whole chain before
// it.
export async function readIndex(
  fs: JournalFs,
  dir: string,
  journal: string,
  base: number,
  present: ReadonlySet<string>,
): Promise<LoadedIndex | undefined> {
  const bytes = await readWhole(fs, path.join(dir, INDEX_FILE));
  if (bytes === undefined) return undefined;
  const bad = (reason: string): LoadedIndex => ({ ok: false, reason });
  const frame = parseFrame(bytes, 0, bytes.length);
  if (typeof frame === "string" || frame.tag !== TAG.index) {
    return bad("it is damaged");
  }
  const table = bytes.subarray(frame.end);
  const value = parseJsonOrNothing(frame.payload);
  if (!isRecord(value) || value.table !== sha256Hex(table)) {
    return bad("it is damaged");
  }
  const head = toHead(value.head);
  const segments = toSegments(value.segments);
  const streams = toStreams(value.streams);
  const keys = toKeys(value.keys);
  if (!head || !segments || !streams || !keys) return bad("it is damaged");
  if (value.journal !== journal || value.base !== base) {
    return bad("it belongs to another state of the journal");
  }
  const count = head.seq - base;
  if (count < 1 || table.length !== count * 8) return bad("it is damaged");
  const offsets: number[] = [];
  const streamOf: number[] = [];
  for (let index = 0; index < count; index += 1) {
    offsets.push(table.readUInt32LE(index * 4));
    const id = table.readUInt32LE((count + index) * 4);
    if (id >= streams.length) return bad("it is damaged");
    streamOf.push(id);
  }
  if (keys.some(([id]) => id >= streams.length)) return bad("it is damaged");
  const snapshot: LedgerSnapshot = { base, head, streams, keys, streamOf };
  const catalog = new Catalog(
    journal,
    Ledger.restore(snapshot),
    segments,
    offsets,
  );
  for (const segment of segments) {
    if (!present.has(segment.name)) return bad(`${segment.name} is not there`);
    const size = await withFile(
      fs,
      path.join(dir, segment.name),
      "read",
      (file) => file.size(),
    );
    if (segment.sealed ? size !== segment.end : size < segment.end) {
      return bad(`${segment.name} does not have the size it had`);
    }
  }
  const place = catalog.locate(head.seq);
  const last = await withFile(
    fs,
    path.join(dir, place.segment.name),
    "read",
    (file) => readAt(file, place.start, place.end),
  );
  const found = parseFrame(last, 0, last.length);
  if (
    typeof found === "string" ||
    found.hash !== head.hash ||
    sha256Hex(found.payload) !== head.hash
  ) {
    return bad(`record ${head.seq} is not where it says`);
  }
  return { ok: true, catalog };
}

function toSegments(value: unknown): Segment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const segments: Segment[] = [];
  for (const item of value as readonly unknown[]) {
    if (
      !isRecord(item) ||
      typeof item.name !== "string" ||
      !isCount(item.firstSeq, 1) ||
      !isCount(item.end, 1) ||
      typeof item.sealed !== "boolean"
    ) {
      return undefined;
    }
    const { name, firstSeq, end, sealed } = item;
    segments.push({ name, firstSeq, end, sealed });
  }
  return segments;
}

// Also the shape of these two lists in the anchor.
export function toStreams(
  value: unknown,
): (readonly [string, number])[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const streams: (readonly [string, number])[] = [];
  for (const item of value as readonly unknown[]) {
    if (!Array.isArray(item)) return undefined;
    const [name, archived] = item as readonly unknown[];
    if (typeof name !== "string" || !isCount(archived)) return undefined;
    streams.push([name, archived]);
  }
  if (new Set(streams.map(([name]) => name)).size !== streams.length) {
    return undefined;
  }
  return streams;
}

export function toKeys(
  value: unknown,
): (readonly [number, string, number, string])[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const keys: (readonly [number, string, number, string])[] = [];
  for (const item of value as readonly unknown[]) {
    if (!Array.isArray(item)) return undefined;
    const [id, key, seq, digest] = item as readonly unknown[];
    if (
      !isCount(id) ||
      typeof key !== "string" ||
      !isCount(seq, 1) ||
      typeof digest !== "string"
    ) {
      return undefined;
    }
    keys.push([id, key, seq, digest]);
  }
  return keys;
}
