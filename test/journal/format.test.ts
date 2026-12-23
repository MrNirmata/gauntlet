import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { crc32c } from "../../src/journal/crc32c.ts";
import { encodeFrame, parseFrame, TAG } from "../../src/journal/frame.ts";
import {
  leafHash,
  merkleProofs,
  rootFromPath,
} from "../../src/journal/merkle.ts";

test("CRC-32C gives the values of RFC 3720, appendix B.4", () => {
  const ascending = Uint8Array.from({ length: 32 }, (_, index) => index);
  expect(crc32c(new Uint8Array(32))).toBe(0x8a9136aa);
  expect(crc32c(new Uint8Array(32).fill(0xff))).toBe(0x62a8ab43);
  expect(crc32c(ascending)).toBe(0x46dd794e);
  expect(crc32c(ascending.slice().reverse())).toBe(0x113fdb5c);
  expect(crc32c(Buffer.from("123456789"))).toBe(0xe3069283);
});

test("CRC-32C over pieces is CRC-32C over the whole", () => {
  const prng = new Prng("crc");
  const bytes = Uint8Array.from({ length: 300 }, () => prng.int(256));
  for (let cut = 0; cut <= bytes.length; cut += 1) {
    const seed = crc32c(bytes, 0, cut);
    expect(crc32c(bytes, cut, bytes.length, seed)).toBe(crc32c(bytes));
  }
});

test("a frame reads back, and no shorter piece of it does", () => {
  const bytes = encodeFrame(TAG.record, 77, '{"é":1}');
  const frame = parseFrame(bytes, 0, bytes.length);
  expect(frame).toMatchObject({ tag: ".", synced: 77, end: bytes.length });
  for (let limit = 0; limit < bytes.length; limit += 1) {
    expect(parseFrame(bytes, 0, limit)).toBe("short");
  }
});

// The definition of RFC 9162, section 2.1.1, word for word.
function treeHash(leaves: readonly Buffer[]): Buffer {
  if (leaves.length === 0) return createHash("sha256").digest();
  if (leaves.length === 1) return leafHash(leaves[0] as Buffer);
  let split = 1;
  while (split * 2 < leaves.length) split *= 2;
  return createHash("sha256")
    .update(Buffer.from([1]))
    .update(treeHash(leaves.slice(0, split)))
    .update(treeHash(leaves.slice(split)))
    .digest();
}

test("the tree gives the roots of the certificate transparency test vectors", () => {
  const leaves = [
    "",
    "00",
    "10",
    "2021",
    "3031",
    "40414243",
    "5051525354555657",
    "606162636465666768696a6b6c6d6e6f",
  ].map((hex) => Buffer.from(hex, "hex"));
  const rootOf = (count: number): string =>
    merkleProofs(
      Buffer.concat(leaves.slice(0, count).map(leafHash)),
      [],
    ).root.toString("hex");
  expect(rootOf(1)).toBe(
    "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
  );
  expect(rootOf(8)).toBe(
    "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328",
  );
});

test("a path leads to the root for its own leaf, index, and size only", () => {
  for (let size = 1; size <= 33; size += 1) {
    const leaves = Array.from({ length: size }, (_, index) =>
      createHash("sha256").update(`${index}`).digest(),
    );
    const indexes = leaves.map((_, index) => index);
    const { root, paths } = merkleProofs(
      Buffer.concat(leaves.map(leafHash)),
      indexes,
    );
    expect(root).toEqual(treeHash(leaves));
    for (const index of indexes) {
      const path = paths[index] as readonly Buffer[];
      const leaf = leaves[index] as Buffer;
      expect(rootFromPath(leaf, index, size, path)).toEqual(root);
      for (const other of indexes) {
        if (other === index) continue;
        expect(rootFromPath(leaf, other, size, path)).not.toEqual(root);
      }
      expect(rootFromPath(leaf, index, size, [...path, leaf])).not.toEqual(
        root,
      );
      if (path.length > 0) {
        const short = path.slice(1);
        expect(rootFromPath(leaf, index, size, short)).not.toEqual(root);
      }
    }
  }
});
