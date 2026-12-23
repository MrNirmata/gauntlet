import { createHash } from "node:crypto";

// The Merkle tree of RFC 9162, section 2.1, over a list of 32-byte leaves.
// Leaves and inner nodes are hashed under different first bytes, so an inner
// node cannot be shown as a leaf.
export const HASH_BYTES = 32;
const LEAF = Buffer.from([0]);
const NODE = Buffer.from([1]);

export function leafHash(leaf: Uint8Array): Buffer {
  return createHash("sha256").update(LEAF).update(leaf).digest();
}

function nodeHash(left: Uint8Array, right: Uint8Array): Buffer {
  return createHash("sha256").update(NODE).update(left).update(right).digest();
}

export type MerkleProofs = {
  readonly root: Buffer;
  // For each index asked for, the siblings on the way up, lowest first.
  readonly paths: readonly (readonly Buffer[])[];
};

// Works in place, one level after another, so a tree over n leaves takes no
// more memory than the leaves. `level` holds the leaf hashes end to end and
// is destroyed.
export function merkleProofs(
  level: Buffer,
  indexes: readonly number[],
): MerkleProofs {
  let count = level.length / HASH_BYTES;
  if (count === 0) {
    return { root: createHash("sha256").digest(), paths: [] };
  }
  const at = (index: number): Buffer =>
    level.subarray(index * HASH_BYTES, (index + 1) * HASH_BYTES);
  const paths: Buffer[][] = indexes.map(() => []);
  const positions = [...indexes];
  while (count > 1) {
    for (const [which, position] of positions.entries()) {
      const sibling = position ^ 1;
      if (sibling < count) paths[which]?.push(Buffer.from(at(sibling)));
      positions[which] = position >>> 1;
    }
    const pairs = count >>> 1;
    for (let pair = 0; pair < pairs; pair += 1) {
      nodeHash(at(pair * 2), at(pair * 2 + 1)).copy(at(pair));
    }
    // A last node with no sibling goes up as it is.
    if (count % 2 === 1) at(count - 1).copy(at(pairs));
    count = pairs + (count % 2);
  }
  return { root: Buffer.from(at(0)), paths };
}

// The root that the path leads to, or undefined when a path of this length
// cannot belong to this index in a tree of this size.
export function rootFromPath(
  leaf: Uint8Array,
  index: number,
  size: number,
  path: readonly Uint8Array[],
): Buffer | undefined {
  if (index < 0 || index >= size) return undefined;
  let hash = leafHash(leaf);
  let position = index;
  let last = size - 1;
  for (const sibling of path) {
    if (last === 0) return undefined;
    if (position % 2 === 1 || position === last) {
      hash = nodeHash(sibling, hash);
      // Levels on which this node had no sibling put nothing in the path.
      while (position % 2 === 0 && position !== 0) {
        position = Math.floor(position / 2);
        last = Math.floor(last / 2);
      }
    } else {
      hash = nodeHash(hash, sibling);
    }
    position = Math.floor(position / 2);
    last = Math.floor(last / 2);
  }
  return last === 0 ? hash : undefined;
}
