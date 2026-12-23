import { randomBytes } from "node:crypto";
import { type Clock, systemClock } from "./clock.ts";
import type { Prng } from "./prng.ts";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

export type IdSource = (prefix: string) => string;

// prefix_ + 10 characters of time + 12 of randomness, Crockford base 32. Ids
// made later sort later, to the millisecond.
export function idSource(clock: Clock = systemClock, prng?: Prng): IdSource {
  return (prefix) => {
    let time = Math.max(0, Math.floor(clock.now()));
    let head = "";
    for (let index = 0; index < 10; index += 1) {
      head = (ALPHABET[time % 32] as string) + head;
      time = Math.floor(time / 32);
    }
    let tail = "";
    if (prng) {
      for (let index = 0; index < 12; index += 1) {
        tail += ALPHABET[prng.int(32)] as string;
      }
    } else {
      for (const byte of randomBytes(12)) tail += ALPHABET[byte % 32] as string;
    }
    return `${prefix}_${head}${tail}`;
  };
}
