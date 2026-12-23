import { GauntletError, messageOf } from "../base/errors.ts";
import { canonicalJson, isRecord } from "../base/json.ts";
import { sha256Hex } from "./frame.ts";
import type { Signer, Verifier } from "./keys.ts";
import { HASH_BYTES, leafHash, merkleProofs, rootFromPath } from "./merkle.ts";
import { isCount, isHash, payloadOf, toRecord } from "./record.ts";
import { Chain, corrupt } from "./segment.ts";
import type { Head, JournalRecord } from "./types.ts";

const FORMAT = "gauntlet-journal-bundle";
const VERSION = 1;
const DOMAIN = "gauntlet-journal-bundle-v1";
// A bundle is one JSON document, held in memory by whoever makes or reads it.
const MAX_BUNDLE_RECORDS = 100_000;

// What the holder of the key signs. The tree is over the hashes of records
// after.seq + 1 to head.seq, in order.
export type BundleStatement = {
  readonly journal: string;
  // Where the journal starts: seq 0, or the last archived record.
  readonly after: Head;
  readonly head: Head;
  readonly root: string;
  readonly stream: string;
  // The versions of the stream between after and head, all of which are in
  // the bundle. An empty range has first = last + 1.
  readonly first: number;
  readonly last: number;
  readonly ts: number;
};

export type BundleRecord = {
  readonly record: JournalRecord;
  // Hashes that lead from the record to the root.
  readonly path: readonly string[];
};

export type Bundle = {
  readonly format: typeof FORMAT;
  readonly version: typeof VERSION;
  readonly statement: BundleStatement;
  readonly keyId: string;
  readonly signature: string;
  readonly records: readonly BundleRecord[];
};

export type BundleSource = {
  readonly journal: string;
  readonly after: Head;
  readonly head: Head;
  // Every record after `after`, up to head.
  readonly records: AsyncIterable<JournalRecord>;
  startOf(stream: string): number;
};

// Reads the whole journal, and not only the stream: the tree needs every
// hash, and what is signed here has been checked here.
export async function buildBundle(
  source: BundleSource,
  stream: string,
  signer: Signer,
  ts: number,
): Promise<Bundle> {
  const { journal, after, head } = source;
  const level = Buffer.allocUnsafe((head.seq - after.seq) * HASH_BYTES);
  const chain = new Chain(after, source.startOf);
  const chosen: JournalRecord[] = [];
  for await (const record of source.records) {
    const problem = chain.accept(record);
    if (problem !== undefined) corrupt(record.seq, problem);
    const leaf = leafHash(Buffer.from(record.hash, "hex"));
    leaf.copy(level, (record.seq - after.seq - 1) * HASH_BYTES);
    if (record.stream !== stream) continue;
    if (chosen.length === MAX_BUNDLE_RECORDS) {
      throw new GauntletError(
        "limit-exceeded",
        `a bundle holds at most ${MAX_BUNDLE_RECORDS} records`,
      );
    }
    chosen.push(record);
  }
  if (chain.head.seq !== head.seq || chain.head.hash !== head.hash) {
    corrupt(chain.head.seq, "the records do not lead to the head");
  }
  const last = chain.versionOf(stream);
  if (last === 0) {
    throw new GauntletError("not-found", `there is no stream ${stream}`);
  }
  const { root, paths } = merkleProofs(
    level,
    chosen.map((record) => record.seq - after.seq - 1),
  );
  const statement: BundleStatement = {
    journal,
    after,
    head,
    root: root.toString("hex"),
    stream,
    first: last - chosen.length + 1,
    last,
    ts,
  };
  return {
    format: FORMAT,
    version: VERSION,
    statement,
    keyId: signer.keyId,
    signature: signer.sign(DOMAIN, canonicalJson(statement)),
    records: chosen.map((record, index) => ({
      record,
      path: (paths[index] ?? []).map((hash) => hash.toString("hex")),
    })),
  };
}

export type BundleReport = {
  readonly ok: boolean;
  // Set when the signature is good, whatever else is wrong.
  readonly statement: BundleStatement | undefined;
  readonly problems: readonly string[];
};

// Takes a bundle from anyone. Needs nothing but the public key.
export function verifyBundle(
  bundle: unknown,
  verifier: Verifier,
): BundleReport {
  let parsed: Bundle;
  try {
    parsed = toBundle(bundle);
  } catch (error) {
    return { ok: false, statement: undefined, problems: [messageOf(error)] };
  }
  const { statement, records, keyId, signature } = parsed;
  if (keyId !== verifier.keyId) {
    return refusal(`the bundle is signed by another key, ${keyId}`);
  }
  if (!verifier.verify(DOMAIN, canonicalJson(statement), signature)) {
    return refusal("the signature is wrong");
  }
  const problems = recordProblems(statement, records);
  return { ok: problems.length === 0, statement, problems };
}

function refusal(problem: string): BundleReport {
  return { ok: false, statement: undefined, problems: [problem] };
}

function recordProblems(
  statement: BundleStatement,
  records: readonly BundleRecord[],
): string[] {
  const { after, head, root, stream, first, last } = statement;
  const problems: string[] = [];
  const size = head.seq - after.seq;
  if (records.length !== last - first + 1) {
    problems.push(
      `versions ${first} to ${last} are signed for, and there are ${records.length} records`,
    );
  }
  let before = after.seq;
  for (const [index, { record, path }] of records.entries()) {
    const { seq, version, hash } = record;
    const say = (text: string): void => {
      problems.push(`record ${seq}: ${text}`);
    };
    if (sha256Hex(payloadOf(record)) !== hash) {
      say("its content does not have its hash");
    }
    if (record.stream !== stream) say(`it is from ${record.stream}`);
    if (version !== first + index) {
      say(`it is version ${version}, where ${first + index} belongs`);
    }
    if (seq <= before) say("it is out of order");
    before = seq;
    const reached = rootFromPath(
      Buffer.from(hash, "hex"),
      seq - after.seq - 1,
      size,
      path.map((item) => Buffer.from(item, "hex")),
    );
    if (reached?.toString("hex") !== root) {
      say("its path does not lead to the signed root");
    }
  }
  return problems;
}

function toBundle(value: unknown): Bundle {
  const bundle = shape(value, "the bundle", [
    "format",
    "version",
    "statement",
    "keyId",
    "signature",
    "records",
  ]);
  if (bundle.format !== FORMAT || bundle.version !== VERSION) {
    throw invalid(`this is not a bundle of version ${VERSION}`);
  }
  const { keyId, signature, records } = bundle;
  if (!isHash(keyId) || typeof signature !== "string") {
    throw invalid("the bundle is not signed");
  }
  if (!Array.isArray(records) || records.length > MAX_BUNDLE_RECORDS) {
    throw invalid(
      `records is not a list of at most ${MAX_BUNDLE_RECORDS} records`,
    );
  }
  return {
    format: FORMAT,
    version: VERSION,
    statement: toStatement(bundle.statement),
    keyId,
    signature,
    records: (records as readonly unknown[]).map(toBundleRecord),
  };
}

function toStatement(value: unknown): BundleStatement {
  const statement = shape(value, "the statement", [
    "journal",
    "after",
    "head",
    "root",
    "stream",
    "first",
    "last",
    "ts",
  ]);
  const { journal, root, stream, first, last, ts } = statement;
  const after = headIn(statement.after);
  const head = headIn(statement.head);
  if (
    typeof journal !== "string" ||
    !isHash(root) ||
    typeof stream !== "string" ||
    !isCount(first, 1) ||
    !isCount(last, first - 1) ||
    typeof ts !== "number" ||
    head.seq < after.seq
  ) {
    throw invalid("the statement is malformed");
  }
  return { journal, after, head, root, stream, first, last, ts };
}

function headIn(value: unknown): Head {
  const { seq, hash } = shape(value, "a head", ["seq", "hash"]);
  if (!isCount(seq) || !isHash(hash)) throw invalid("a head is malformed");
  return { seq, hash };
}

function toBundleRecord(value: unknown): BundleRecord {
  const { record, path } = shape(value, "a record", ["record", "path"]);
  if (!Array.isArray(path) || !(path as readonly unknown[]).every(isHash)) {
    throw invalid("a path is not a list of hashes");
  }
  return { record: toRecord(record), path: path as readonly string[] };
}

// A field nobody checks is a place to write something that looks signed.
function shape(
  value: unknown,
  what: string,
  fields: readonly string[],
): Record<string, unknown> {
  if (!isRecord(value)) throw invalid(`${what} is not an object`);
  for (const field of Object.keys(value)) {
    if (!fields.includes(field)) throw invalid(`${what} has a field ${field}`);
  }
  return value;
}

function invalid(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}
