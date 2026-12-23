import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { encodeAnchor } from "../../src/journal/anchor.ts";
import { copyToArchive } from "../../src/journal/archive.ts";
import { verifyBundle } from "../../src/journal/bundle.ts";
import { nodeFs } from "../../src/journal/fs.ts";
import {
  createSigner,
  createVerifier,
  generateKeys,
} from "../../src/journal/keys.ts";
import { Ledger } from "../../src/journal/ledger.ts";
import { genesisHash } from "../../src/journal/record.ts";
import type { FileJournal } from "../../src/journal/settings.ts";
import { verifyDirectory } from "../../src/journal/verify.ts";
import {
  all,
  codeOf,
  errno,
  type Faults,
  faultyFs,
  flip,
  input,
  open,
  tempDir,
} from "./support.ts";

const keys = generateKeys();
const verifiers = [createVerifier(keys.publicKey)];
const options = { signingKey: keys.privateKey, checkpointEvery: 4 };

// 12 records in 3 sealed segments, 4 in each, and an open one with 2 more.
async function fill(journal: FileJournal): Promise<void> {
  for (let index = 1; index <= 14; index += 1) {
    await journal.append([
      input(index % 2 ? "odd" : "even", index, `k${index}`),
    ]);
    if (index % 4 === 0) await journal.seal();
  }
}

const segmentsIn = (dir: string): string[] =>
  readdirSync(dir).filter((name) => name.startsWith("segment-"));

test("the journal and its archives verify apart and make up the whole", async () => {
  const root = tempDir();
  const dir = path.join(root, "live");
  const [one, two] = [path.join(root, "one"), path.join(root, "two")];
  const journal = await open(dir, options);
  await fill(journal);
  const before = await all(journal);
  const first = await journal.archive({ to: one, through: 7 });
  expect(first.after.seq).toBe(4);
  expect((await journal.archive({ to: two })).after.seq).toBe(12);
  await journal.append([input("odd", 15)]);
  expect((await journal.verify()).problems).toEqual([]);
  const live = await all(journal, { from: journal.firstSeq() });
  await journal.close();

  const parts: unknown[] = [];
  for (const part of [one, two]) {
    expect(await verifyDirectory(nodeFs, part, { verifiers })).toMatchObject({
      ok: true,
      problems: [],
    });
    const reader = await open(part, { readOnly: true });
    parts.push(...(await all(reader, { from: reader.firstSeq() })));
  }
  expect([...parts, ...live].slice(0, 14)).toEqual(before);
  expect(segmentsIn(dir)).toHaveLength(1);
  expect(await verifyDirectory(nodeFs, dir, { verifiers })).toMatchObject({
    ok: true,
    after: { seq: 12 },
  });
});

test("versions and keys go on where the archive ends", async () => {
  const root = tempDir();
  const dir = path.join(root, "live");
  let journal = await open(dir, options);
  await fill(journal);
  await journal.archive({ to: path.join(root, "old") });
  for (let round = 0; round < 2; round += 1) {
    expect(journal.version("odd")).toBe(7);
    await expect(journal.append([input("odd", 1, "k1")])).rejects.toMatchObject(
      { code: "not-found", details: { seq: 1 } },
    );
    expect(await codeOf(journal.append([input("odd", 9, "k1")]))).toBe(
      "conflict",
    );
    expect(journal.head().seq).toBe(14);
    await journal.close();
    journal = await open(dir, options);
  }
  const [next] = await journal.append([input("odd", 15)], {
    expectedVersion: 7,
  });
  expect(next?.version).toBe(8);
  const bundle = await journal.exportStream("odd");
  expect(bundle.statement).toMatchObject({ first: 7, last: 8 });
  expect(verifyBundle(bundle, verifiers[0] as (typeof verifiers)[0]).ok).toBe(
    true,
  );
  await journal.close();
});

test("a read that would leave out archived records fails instead", async () => {
  const root = tempDir();
  const journal = await open(path.join(root, "live"));
  await fill(journal);
  await journal.archive({ to: path.join(root, "old") });
  await journal.append([input("new", 1)]);
  expect(await codeOf(all(journal))).toBe("not-found");
  expect(await codeOf(all(journal, { stream: "odd" }))).toBe("not-found");
  expect(await all(journal, { stream: "new" })).toHaveLength(1);
  expect(await all(journal, { from: journal.firstSeq() })).toHaveLength(3);
  await journal.close();
});

test("nobody appends to an archive, and two archives do not share a directory", async () => {
  const root = tempDir();
  const old = path.join(root, "old");
  const journal = await open(path.join(root, "live"));
  await fill(journal);
  await journal.archive({ to: old, through: 4 });
  expect(await codeOf(open(old))).toBe("denied");
  expect(await codeOf(journal.archive({ to: old }))).toBe("conflict");
  const other = path.join(root, "other");
  await (await open(other)).close();
  expect(await codeOf(journal.archive({ to: other }))).toBe("conflict");
  expect((await journal.verify()).ok).toBe(true);
  await journal.close();
});

test("a damaged segment is not archived", async () => {
  const root = tempDir();
  const dir = path.join(root, "live");
  const journal = await open(dir);
  await fill(journal);
  flip(path.join(dir, segmentsIn(dir)[1] as string), 600, 1);
  const to = path.join(root, "old");
  expect(await codeOf(journal.archive({ to }))).toBe("corrupt");
  expect(existsSync(to)).toBe(false);
  expect(segmentsIn(dir)).toHaveLength(4);
  await journal.close();
});

test("an anchor that was changed or signed by nobody is found", async () => {
  const root = tempDir();
  const dir = path.join(root, "live");
  const journal = await open(dir);
  await fill(journal);
  await journal.archive({ to: path.join(root, "old") });
  await journal.close();
  const unsigned = await verifyDirectory(nodeFs, dir, { verifiers });
  expect(unsigned.problems[0]?.problem).toContain("not signed");
  flip(path.join(dir, "anchor"), 200, 0);
  expect(await codeOf(open(dir))).toBe("corrupt");
  expect((await verifyDirectory(nodeFs, dir, { verifiers })).ok).toBe(false);
});

// Archived without a key, so that anyone could have written the anchor.
async function unsignedArchive(): Promise<string> {
  const root = tempDir();
  const dir = path.join(root, "live");
  const journal = await open(dir);
  await fill(journal);
  await journal.archive({ to: path.join(root, "old"), through: 8 });
  await journal.close();
  return dir;
}

test("nothing is signed on top of an anchor that no key vouches for", async () => {
  const dir = await unsignedArchive();
  const to = path.join(dir, "..", "next");
  const before = readdirSync(dir).sort();
  expect(await codeOf(open(dir, options))).toBe("corrupt");
  const reader = await open(dir, { ...options, readOnly: true });
  expect(await codeOf(reader.exportStream("odd"))).toBe("corrupt");
  await reader.close();
  expect(readdirSync(dir).sort()).toEqual(before);

  const journal = await open(dir, { ...options, trustAnchor: true });
  expect((await journal.exportStream("odd")).statement.last).toBe(7);
  await journal.archive({ to });
  await journal.close();
  await (await open(dir, options)).close();

  // The key changed: the old public key vouches for the anchor.
  const { privateKey } = generateKeys();
  expect(await codeOf(open(dir, { signingKey: privateKey }))).toBe("corrupt");
  const renewed = await open(dir, {
    signingKey: privateKey,
    publicKeys: [keys.publicKey],
  });
  await renewed.checkpoint();
  await renewed.close();
});

test("an anchor that is put in while the journal is open is not signed", async () => {
  const root = tempDir();
  const dir = path.join(root, "live");
  const journal = await open(dir, options);
  await fill(journal);
  await journal.archive({ to: path.join(root, "old"), through: 4 });
  const ledger = new Ledger({ seq: 4, hash: "0".repeat(64) });
  ledger.archiveTo(4);
  writeFileSync(
    path.join(dir, "anchor"),
    encodeAnchor("test", ledger, undefined),
  );
  expect(await codeOf(journal.archive({ to: path.join(root, "x") }))).toBe(
    "corrupt",
  );
  expect(existsSync(path.join(root, "x"))).toBe(false);
  expect(await codeOf(journal.exportStream("odd"))).toBe("corrupt");
  await journal.close();
  // The copy reads the anchor again, and signs what it read.
  const copy = copyToArchive({
    fs: nodeFs,
    dir,
    to: path.join(root, "y"),
    segments: [],
    next: undefined,
    head: ledger.head,
    signer: createSigner(keys.privateKey),
    verifiers,
    trustAnchor: false,
  });
  expect(await codeOf(copy)).toBe("corrupt");
});

test("an anchor in place of the genesis is damage", async () => {
  const root = tempDir();
  const dir = path.join(root, "live");
  await (await open(dir)).close();
  // With the right hash, so that the chain goes on from it.
  const ledger = new Ledger({ seq: 0, hash: genesisHash("test") });
  writeFileSync(
    path.join(dir, "anchor"),
    encodeAnchor("test", ledger, undefined),
  );
  for (const keysGiven of [[], verifiers]) {
    const report = await verifyDirectory(nodeFs, dir, { verifiers: keysGiven });
    expect(report.ok).toBe(false);
  }
  rmSync(path.join(dir, "anchor"));
  expect((await verifyDirectory(nodeFs, dir, { verifiers })).ok).toBe(true);
});

test("a kept checkpoint for archived records does not pass unchecked", async () => {
  const root = tempDir();
  const dir = path.join(root, "live");
  const old = path.join(root, "old");
  const journal = await open(dir, options);
  await fill(journal);
  await journal.archive({ to: old, through: 8 });
  await journal.close();
  const { checkpoints } = await verifyDirectory(nodeFs, old, { verifiers });
  const last = checkpoints.last as NonNullable<typeof checkpoints.last>;
  // Another history up to there. Without the key nobody can tell from here.
  const kept = [{ ...last, seq: 5 }];
  const blind = await verifyDirectory(nodeFs, dir, { verifiers: [], kept });
  expect(blind.problems.map((item) => item.problem).join()).toContain(
    "covers records that were archived",
  );
  const signed = await verifyDirectory(nodeFs, dir, {
    verifiers,
    kept: [last],
  });
  expect(signed.problems).toEqual([]);

  const unsigned = await unsignedArchive();
  for (const keysGiven of [[], verifiers]) {
    const report = await verifyDirectory(nodeFs, unsigned, {
      verifiers: keysGiven,
      kept,
    });
    expect(report.ok).toBe(false);
  }
});

test("an archive that stops at any step loses nothing and can be done again", async () => {
  let finished = false;
  for (let step = 0; !finished; step += 1) {
    const root = tempDir();
    const dir = path.join(root, "live");
    const to = path.join(root, "old");
    const faults: Faults = {};
    const base = faultyFs(faults);
    let left = Number.POSITIVE_INFINITY;
    const count = (): void => {
      left -= 1;
      if (left < 0) throw errno("EIO");
    };
    const fs = {
      ...base,
      rename: async (from: string, name: string) => {
        count();
        await base.rename(from, name);
      },
      remove: async (name: string) => {
        if (name.includes("segment-") && !name.endsWith(".tmp")) count();
        await base.remove(name);
      },
      syncDir: async (name: string) => {
        count();
        await base.syncDir(name);
      },
    };
    faults.sync = () => (left-- > 0 ? undefined : errno("EIO"));
    const journal = await open(dir, { ...options, fs });
    await fill(journal);
    left = step;
    finished = await journal.archive({ to }).then(
      () => true,
      () => false,
    );
    left = Number.POSITIVE_INFINITY;
    expect((await journal.verify()).problems, `step ${step}`).toEqual([]);
    await journal.close();

    const again = await open(dir, options);
    expect(again.head().seq, `step ${step}`).toBe(14);
    await again.archive({ to });
    expect(segmentsIn(dir), `step ${step}`).toHaveLength(1);
    expect(segmentsIn(to), `step ${step}`).toHaveLength(3);
    await again.close();
    for (const part of [dir, to]) {
      const { problems } = await verifyDirectory(nodeFs, part, { verifiers });
      expect(problems, `step ${step}, ${part}`).toEqual([]);
    }
    expect(step).toBeLessThan(100);
  }
}, 60_000);
