import { GauntletError } from "../base/errors.ts";

// A list over several journals, newest first. A journal only grows at its end,
// so a place in it stays where it is, and a page that was cut off at one is
// the same page however much was added since.

export const PAGE_ROWS = 50;
const MAX_CURSOR = 3000;
const CURSOR = /^[0-9a-f]{10}\.\d{1,15}(?:_[0-9a-f]{10}\.\d{1,15})*$/;

export type Ordered = {
  readonly length: number;
  seq(index: number): number;
  ts(index: number): number;
};

export function orderedBy<T>(
  items: readonly T[],
  seq: (item: T) => number,
  ts: (item: T) => number,
): Ordered {
  return {
    length: items.length,
    seq: (index) => seq(items[index] as T),
    ts: (index) => ts(items[index] as T),
  };
}

// How many come before a seq.
function countBefore(list: Ordered, seq: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (list.seq(middle) < seq) low = middle + 1;
    else high = middle;
  }
  return low;
}

export type Pick = { readonly source: string; readonly index: number };

// The cursor holds, for each journal, the seq that everything on this page
// comes before.
export function newestFirst(
  lists: readonly { readonly source: string; readonly list: Ordered }[],
  cursor: string | undefined,
  limit = PAGE_ROWS,
): { readonly picks: readonly Pick[]; readonly older?: string } {
  const starts = readCursor(cursor);
  const open = lists.map(({ source, list }) => {
    const start = starts.get(source);
    return {
      source,
      list,
      left: start === undefined ? list.length : countBefore(list, start),
    };
  });
  const picks: Pick[] = [];
  while (picks.length < limit) {
    let best: (typeof open)[number] | undefined;
    for (const item of open) {
      if (item.left === 0) continue;
      if (
        best === undefined ||
        item.list.ts(item.left - 1) > best.list.ts(best.left - 1)
      ) {
        best = item;
      }
    }
    if (!best) break;
    best.left -= 1;
    picks.push({ source: best.source, index: best.left });
  }
  if (open.every((item) => item.left === 0)) return { picks };
  const older = open
    .map(({ source, list, left }) => {
      if (left < list.length) return `${source}.${list.seq(left)}`;
      // Nothing of it was on a page yet. Its end is a place too, or what it
      // gets from now on would come up among the older ones.
      return `${source}.${left === 0 ? 0 : list.seq(left - 1) + 1}`;
    })
    .join("_");
  return { picks, older };
}

function readCursor(cursor: string | undefined): ReadonlyMap<string, number> {
  const starts = new Map<string, number>();
  if (cursor === undefined) return starts;
  if (cursor.length > MAX_CURSOR || !CURSOR.test(cursor)) {
    throw new GauntletError("invalid-argument", "the cursor is not one");
  }
  for (const part of cursor.split("_")) {
    const [source = "", seq] = part.split(".");
    starts.set(source, Number(seq));
  }
  return starts;
}

// The values that were used last.
export class Recent<V> {
  readonly #most: number;
  readonly #items = new Map<string, V>();

  constructor(most: number) {
    this.#most = most;
  }

  get(key: string): V | undefined {
    const value = this.#items.get(key);
    if (value === undefined) return undefined;
    this.#items.delete(key);
    this.#items.set(key, value);
    return value;
  }

  set(key: string, value: V): void {
    this.#items.delete(key);
    this.#items.set(key, value);
    if (this.#items.size <= this.#most) return;
    const [oldest] = this.#items.keys();
    if (oldest !== undefined) this.#items.delete(oldest);
  }
}
