import type { Prng } from "../../src/base/index.ts";

const STRINGS = [
  '""',
  '"a"',
  '"path"',
  '"\\u00e9"',
  '"\\ud83d\\ude42"',
  '"é漢🙂"',
  '"\\"\\\\\\/\\n"',
  '"{\\"a\\":1}"',
];
const NUMBERS = ["0", "-0", "1.0", "1e3", "1E-2", "-12.50", "9007199254740993"];
const SPACE = ["", "", "", " ", "\n  ", "\t"];

type Shape = { readonly duplicates: boolean };

// JSON text with the forms a parser and a printer do not keep.
export function randomJson(prng: Prng, shape: Shape, depth = 0): string {
  const kind = prng.int(depth > 3 ? 3 : 5);
  if (kind === 0) return prng.pick(STRINGS);
  if (kind === 1) return prng.pick(NUMBERS);
  if (kind === 2) return prng.pick(["true", "false", "null"]);
  if (kind === 3) return randomObject(prng, shape, depth);
  const items = Array.from({ length: prng.int(4) }, () =>
    spaced(prng, randomJson(prng, shape, depth + 1)),
  );
  return `[${items.join(",")}${items.length > 0 ? "" : prng.pick(SPACE)}]`;
}

export function randomObject(prng: Prng, shape: Shape, depth = 0): string {
  const used = new Set<string>();
  const pairs: string[] = [];
  for (let n = prng.int(4); n > 0; n -= 1) {
    const key = prng.pick(STRINGS);
    const name = JSON.parse(key) as string;
    if (!shape.duplicates && used.has(name)) continue;
    used.add(name);
    const value = randomJson(prng, shape, depth + 1);
    pairs.push(`${spaced(prng, key)}:${spaced(prng, value)}`);
  }
  return `{${pairs.join(",")}${pairs.length > 0 ? "" : prng.pick(SPACE)}}`;
}

function spaced(prng: Prng, text: string): string {
  return prng.pick(SPACE) + text + prng.pick(SPACE);
}
