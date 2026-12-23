import { GauntletError, messageOf } from "../base/errors.ts";
import { canonicalJson, isRecord, type Json } from "../base/json.ts";
import { sha256Hex } from "./frame.ts";
import type { AppendInput, JournalRecord } from "./types.ts";

// Longest stream name, type, or key, in UTF-16 units.
const MAX_NAME_LENGTH = 1024;
export const MAX_RECORD_BYTES = 16 * 1024 * 1024;
export const MAX_BATCH_BYTES = 64 * 1024 * 1024;
export const MAX_BATCH_RECORDS = 10_000;

const GENESIS_DOMAIN = "gauntlet-journal-genesis-v1\n";
const HASH = /^[0-9a-f]{64}$/;

// The prev of the first record. It depends on the journal id, so the records
// of one journal do not chain up in another.
export function genesisHash(journalId: string): string {
  return sha256Hex(GENESIS_DOMAIN + journalId);
}

export function isHash(value: unknown): value is string {
  return typeof value === "string" && HASH.test(value);
}

export function isCount(value: unknown, least = 0): value is number {
  return Number.isSafeInteger(value) && (value as number) >= least;
}

// An input as it was at the time of the call. What the caller does to its
// object afterwards changes nothing.
export type PreparedInput = {
  readonly stream: string;
  readonly type: string;
  readonly key: string | undefined;
  readonly dataText: string;
  readonly data: Json;
  // Identifies type and data. Set when there is a key to compare under.
  readonly digest: string | undefined;
  readonly bytes: number;
};

export function prepareInput(input: AppendInput): PreparedInput {
  checkName("stream", input.stream);
  checkName("type", input.type);
  if (input.key !== undefined) checkName("key", input.key);
  const dataText = canonicalJson(input.data);
  const bytes = Buffer.byteLength(dataText);
  if (bytes > MAX_RECORD_BYTES) {
    throw new GauntletError(
      "limit-exceeded",
      `a record holds at most ${MAX_RECORD_BYTES} bytes of data, not ${bytes}`,
    );
  }
  let data: Json;
  try {
    // A copy, and a check: canonicalJson writes a hole in an array as nothing
    // at all, and what is stored has to be JSON.
    data = JSON.parse(dataText) as Json;
  } catch (error) {
    throw new GauntletError(
      "invalid-argument",
      `data has no JSON representation: ${messageOf(error)}`,
    );
  }
  return {
    stream: input.stream,
    type: input.type,
    key: input.key,
    dataText,
    data,
    digest:
      input.key === undefined ? undefined : contentDigest(input.type, dataText),
    bytes,
  };
}

function checkName(what: string, value: unknown): void {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_NAME_LENGTH ||
    !value.isWellFormed()
  ) {
    throw new GauntletError(
      "invalid-argument",
      `${what} is a string of 1 to ${MAX_NAME_LENGTH} characters`,
    );
  }
}

function contentDigest(type: string, dataText: string): string {
  return sha256Hex(`${JSON.stringify(type)}\n${dataText}`);
}

export function digestOf(record: JournalRecord): string {
  return contentDigest(record.type, canonicalJson(record.data));
}

export type Position = {
  readonly seq: number;
  readonly version: number;
  readonly ts: number;
  readonly prev: string;
};

// The canonical JSON of the record without its hash. The hash is the SHA-256
// of this text. The data is text already, so the object is put together by
// hand, with its keys in order.
export function encodePayload(input: PreparedInput, at: Position): string {
  const key = input.key === undefined ? "" : `"key":${quote(input.key)},`;
  return `{"data":${input.dataText},${key}"prev":"${at.prev}","seq":${at.seq},"stream":${quote(input.stream)},"ts":${JSON.stringify(at.ts)},"type":${quote(input.type)},"version":${at.version}}`;
}

function quote(text: string): string {
  return JSON.stringify(text);
}

// The payload a record must have had. For a record that did not come from a
// frame.
export function payloadOf(record: JournalRecord): string {
  const { hash: _, ...body } = record;
  return canonicalJson(body);
}

// Reads a payload whose hash was checked. The shape is checked all the same:
// anyone can hash a payload that is not a record.
export function decodePayload(text: string, hash: string): JournalRecord {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw notRecord("it is not JSON");
  }
  if (!isRecord(body)) throw notRecord("it is not an object");
  return toRecord({ ...body, hash });
}

const FIELDS: ReadonlySet<string> = new Set([
  "seq",
  "version",
  "ts",
  "stream",
  "type",
  "data",
  "key",
  "prev",
  "hash",
]);

export function toRecord(value: unknown): JournalRecord {
  if (!isRecord(value)) throw notRecord("it is not an object");
  for (const field of Object.keys(value)) {
    if (!FIELDS.has(field)) throw notRecord(`it has a field ${field}`);
  }
  const { seq, version, ts, stream, type, data, key, prev, hash } = value;
  if (!isCount(seq, 1)) throw notRecord("seq is not a position");
  if (!isCount(version, 1)) throw notRecord("version is not a position");
  if (typeof ts !== "number") throw notRecord("ts is not a number");
  if (typeof stream !== "string") throw notRecord("stream is not a string");
  if (typeof type !== "string") throw notRecord("type is not a string");
  if (data === undefined) throw notRecord("it has no data");
  if (key !== undefined && typeof key !== "string") {
    throw notRecord("key is not a string");
  }
  if (!isHash(prev)) throw notRecord("prev is not a hash");
  if (!isHash(hash)) throw notRecord("hash is not a hash");
  return {
    seq,
    version,
    ts,
    stream,
    type,
    data: data as Json,
    ...(key === undefined ? {} : { key }),
    prev,
    hash,
  };
}

function notRecord(why: string): GauntletError {
  return new GauntletError("corrupt", `this is not a journal record: ${why}`);
}
