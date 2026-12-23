import { GauntletError } from "./errors.ts";

// xoshiro128** seeded through splitmix32. Math.random cannot be seeded, and a
// study that cannot be run again with the same draws is an anecdote.
export class Prng {
  #a: number;
  #b: number;
  #c: number;
  #d: number;
  #spare: number | undefined;
  readonly #seed: number;

  // A numeric seed counts modulo 2^32.
  constructor(seed: number | string) {
    if (typeof seed === "number" && !Number.isInteger(seed)) {
      throw invalid(`seed ${seed} is not an integer`);
    }
    this.#seed = typeof seed === "string" ? hashSeed(seed) : seed >>> 0;
    let state = this.#seed;
    const next = (): number => {
      state = (state + 0x9e3779b9) >>> 0;
      let mixed = state;
      mixed = Math.imul(mixed ^ (mixed >>> 16), 0x21f0aaad);
      mixed = Math.imul(mixed ^ (mixed >>> 15), 0x735a2d97);
      return (mixed ^ (mixed >>> 15)) >>> 0;
    };
    this.#a = next();
    this.#b = next();
    this.#c = next();
    this.#d = next();
  }

  uint32(): number {
    const result = Math.imul(rotl(Math.imul(this.#b, 5), 7), 9) >>> 0;
    const shifted = this.#b << 9;
    this.#c ^= this.#a;
    this.#d ^= this.#b;
    this.#b ^= this.#c;
    this.#a ^= this.#d;
    this.#c ^= shifted;
    this.#d = rotl(this.#d, 11);
    return result;
  }

  // Uniform in [0, 1) with 53 bits.
  next(): number {
    const high = this.uint32() >>> 5;
    const low = this.uint32() >>> 6;
    return (high * 67108864 + low) / 9007199254740992;
  }

  // Uniform integer in [0, bound). Rejection, not modulo: modulo favours the
  // low values.
  int(bound: number): number {
    if (!Number.isInteger(bound) || bound <= 0 || bound > 0x100000000) {
      throw invalid(`bound ${bound} is not in [1, 2^32]`);
    }
    const limit = 0x100000000 - (0x100000000 % bound);
    for (;;) {
      const draw = this.uint32();
      if (draw < limit) return draw % bound;
    }
  }

  between(low: number, high: number): number {
    return low + (high - low) * this.next();
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  // Standard normal, by the polar method.
  normal(mean = 0, deviation = 1): number {
    const spare = this.#spare;
    if (spare !== undefined) {
      this.#spare = undefined;
      return mean + deviation * spare;
    }
    for (;;) {
      const u = 2 * this.next() - 1;
      const v = 2 * this.next() - 1;
      const s = u * u + v * v;
      if (s === 0 || s >= 1) continue;
      const scale = Math.sqrt((-2 * Math.log(s)) / s);
      this.#spare = v * scale;
      return mean + deviation * u * scale;
    }
  }

  exponential(rate = 1): number {
    return -Math.log(1 - this.next()) / rate;
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw invalid("pick from an empty list");
    return items[this.int(items.length)] as T;
  }

  // In place, Fisher and Yates.
  shuffle<T>(items: T[]): T[] {
    for (let index = items.length - 1; index > 0; index -= 1) {
      const other = this.int(index + 1);
      const held = items[index] as T;
      items[index] = items[other] as T;
      items[other] = held;
    }
    return items;
  }

  // A stream that depends on the seed and the label and not on how many
  // draws were made before. Adding a draw in one part of a simulation then
  // leaves every other part as it was. The new seed has 32 bits, so among
  // 100,000 labels about one pair shares a stream.
  fork(label: string): Prng {
    return new Prng(`${this.#seed}/${label}`);
  }
}

function invalid(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}

function rotl(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits));
}

// FNV-1a over UTF-16 units, then a finalizer, because FNV leaves the low bits
// of similar labels similar.
function hashSeed(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}
