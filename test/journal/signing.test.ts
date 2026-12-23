import { readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { canonicalJson } from "../../src/base/json.ts";
import { type Bundle, verifyBundle } from "../../src/journal/bundle.ts";
import type { Checkpoint } from "../../src/journal/checkpoint.ts";
import { sha256Hex } from "../../src/journal/frame.ts";
import { nodeFs } from "../../src/journal/fs.ts";
import {
  createSigner,
  createVerifier,
  generateKeys,
} from "../../src/journal/keys.ts";
import { memoryJournal } from "../../src/journal/memory.ts";
import { payloadOf } from "../../src/journal/record.ts";
import { verifyDirectory } from "../../src/journal/verify.ts";
import { codeOf, input, open, silent, tempDir } from "./support.ts";

const FIRST = "segment-0000000000000001.log";
const keys = generateKeys();
const verifier = createVerifier(keys.publicKey);

function lineEnds(file: string): number[] {
  const ends: number[] = [];
  for (const [at, byte] of readFileSync(file).entries()) {
    if (byte === 10) ends.push(at + 1);
  }
  return ends;
}

async function signedJournal(count: number, every: number): Promise<string> {
  const dir = tempDir();
  const journal = await open(dir, {
    signingKey: keys.privateKey,
    checkpointEvery: every,
  });
  for (let index = 1; index <= count; index += 1) {
    await journal.append([input("a", index)]);
  }
  await journal.close();
  return dir;
}

const problemsOf = async (
  dir: string,
  kept: readonly Checkpoint[] = [],
  verifiers = [verifier],
): Promise<string> => {
  const report = await verifyDirectory(nodeFs, dir, { verifiers, kept });
  expect(report.ok).toBe(report.problems.length === 0);
  return report.problems.map((item) => item.problem).join("\n");
};

test("a tail cut off past a checkpoint is found, and one cut off after it is not", async () => {
  const dir = await signedJournal(5, 3);
  const file = path.join(dir, FIRST);
  rmSync(path.join(dir, "index.cache"));
  const ends = lineEnds(file);
  expect(await problemsOf(dir)).toBe("");
  // Records 4 and 5 are after the checkpoint at 3. Nothing says they existed.
  truncateSync(file, ends[3] as number);
  expect(await problemsOf(dir)).toBe("");
  truncateSync(file, ends[2] as number);
  expect(await problemsOf(dir)).toContain("cut off");
  expect(await codeOf(open(dir))).toBe("corrupt");
  // And the refusal did not repair anything.
  expect(readFileSync(file)).toHaveLength(ends[2] as number);
});

test("a checkpoint kept elsewhere finds what the ones in the directory cannot", async () => {
  const dir = await signedJournal(6, 3);
  const { checkpoints } = await verifyDirectory(nodeFs, dir, {
    verifiers: [verifier],
  });
  const kept = checkpoints.last as Checkpoint;
  expect(kept.seq).toBe(6);
  rmSync(path.join(dir, "checkpoints.log"));
  rmSync(path.join(dir, "index.cache"));
  truncateSync(
    path.join(dir, FIRST),
    lineEnds(path.join(dir, FIRST))[2] as number,
  );
  expect(await problemsOf(dir)).toBe("");
  expect(await problemsOf(dir, [kept])).toContain("cut off");
});

test("a history written anew does not fit the checkpoints of the old one", async () => {
  const dir = await signedJournal(4, 4);
  const forged = tempDir();
  const journal = await open(forged);
  for (let index = 1; index <= 4; index += 1) {
    await journal.append([input("a", index === 2 ? "forged" : index)]);
  }
  await journal.close();
  expect(await problemsOf(forged)).toBe("");
  const checkpoints = path.join(dir, "checkpoints.log");
  writeFileSync(
    path.join(forged, "checkpoints.log"),
    readFileSync(checkpoints),
  );
  expect(await problemsOf(forged)).toContain("does not have the hash");
  expect(await codeOf(open(forged))).toBe("corrupt");
});

test("checkpoints by another key are refused when the right key is given", async () => {
  const dir = await signedJournal(2, 1);
  const stranger = createVerifier(generateKeys().publicKey);
  expect(await problemsOf(dir, [], [stranger])).toContain("another key");
  const report = await verifyDirectory(nodeFs, dir, { verifiers: [] });
  expect(report).toMatchObject({
    ok: true,
    checkpoints: { count: 2, signaturesChecked: false },
  });
  const last = report.checkpoints.last as Checkpoint;
  const later = { ...last, ts: last.ts + 1 };
  expect(await problemsOf(dir, [later])).toContain("signature");
});

test("a signature is good for one purpose and in one spelling", () => {
  const signer = createSigner(keys.privateKey);
  const signature = signer.sign("one", "text");
  expect(verifier.verify("one", "text", signature)).toBe(true);
  expect(verifier.verify("two", "text", signature)).toBe(false);
  expect(verifier.verify("one", "text ", signature)).toBe(false);
  expect(verifier.verify("one", "text", signature.replace("==", ""))).toBe(
    false,
  );
  expect(() => createSigner("nonsense")).toThrow("PEM");
});

async function bundleOf(stream: string): Promise<Bundle> {
  const journal = memoryJournal({
    id: "test",
    logger: silent,
    signingKey: keys.privateKey,
  });
  for (let index = 0; index < 23; index += 1) {
    await journal.append([input(`s${index % 3}`, { index }, `k${index}`)]);
  }
  return journal.exportStream(stream);
}

const reread = (bundle: Bundle) => JSON.parse(JSON.stringify(bundle));

test("a bundle verifies after a trip through JSON, with the key and nothing else", async () => {
  const report = verifyBundle(reread(await bundleOf("s1")), verifier);
  expect(report.problems).toEqual([]);
  expect(report).toMatchObject({
    ok: true,
    statement: { stream: "s1", first: 1, last: 8, head: { seq: 23 } },
  });
  const stranger = createVerifier(generateKeys().publicKey);
  expect(verifyBundle(await bundleOf("s1"), stranger).ok).toBe(false);
});

test("a file journal and a memory journal export the same bundle", async () => {
  const dir = tempDir();
  const options = { signingKey: keys.privateKey, id: "test" };
  const file = await open(dir, options);
  const memory = memoryJournal({
    ...options,
    logger: silent,
    clock: { now: () => 1000, monotonic: () => 0, sleep: async () => {} },
  });
  for (const journal of [file, memory]) {
    await journal.append([input("a", 1), input("b", 2), input("a", 3)]);
  }
  expect(await file.exportStream("a")).toEqual(await memory.exportStream("a"));
  expect(await codeOf(file.exportStream("nobody"))).toBe("not-found");
  await file.close();
});

test("every change to a value of a bundle is found", async () => {
  const bundle = await bundleOf("s1");
  const paths: (string | number)[][] = [];
  const walk = (value: unknown, at: (string | number)[]): void => {
    if (typeof value !== "object" || value === null) paths.push(at);
    else {
      for (const [key, item] of Object.entries(value)) walk(item, [...at, key]);
    }
  };
  walk(bundle, []);
  expect(paths.length).toBeGreaterThan(100);
  for (const at of paths) {
    const changed = reread(bundle);
    let parent = changed;
    for (const key of at.slice(0, -1)) parent = parent[key];
    const key = at.at(-1) as string;
    const old = parent[key];
    parent[key] =
      typeof old === "number"
        ? old + 1
        : `${old.startsWith("0") ? "1" : "0"}${old.slice(1)}`;
    expect(verifyBundle(changed, verifier).ok, at.join(".")).toBe(false);
  }
});

test("a bundle with a record left out, added, swapped, or made up is refused", async () => {
  const bundle = await bundleOf("s1");
  const { records } = bundle;
  const [first, second, ...rest] = records as [
    Bundle["records"][number],
    Bundle["records"][number],
    ...Bundle["records"],
  ];
  const other = (await bundleOf("s2")).records[0] as typeof first;
  const record = { ...first.record, data: "made up" };
  const forged = { ...record, hash: sha256Hex(payloadOf(record)) };
  const extra = { ...first.record, note: "looks signed" };
  const attempts: unknown[] = [
    records.slice(0, -1),
    [first, ...rest],
    [second, first, ...rest],
    [first, first, ...rest],
    [other, second, ...rest],
    [...records, other],
    [{ record: forged, path: first.path }, second, ...rest],
    [{ record: extra, path: first.path }, second, ...rest],
    [],
  ];
  for (const [index, attempt] of attempts.entries()) {
    const changed = reread({ ...bundle, records: attempt } as Bundle);
    expect(verifyBundle(changed, verifier).ok, `attempt ${index}`).toBe(false);
  }
  for (const junk of [null, 1, [], {}, { ...bundle, note: "x" }]) {
    expect(verifyBundle(junk, verifier).ok).toBe(false);
  }
  expect(canonicalJson(reread(bundle))).toBe(canonicalJson(bundle));
});
