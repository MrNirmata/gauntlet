import { GauntletError } from "../base/errors.ts";

// One matcher for globs and regular expressions. A pattern becomes a
// nondeterministic automaton, and the text is read once with every live state
// followed side by side, so the time is the length of the text times the size
// of the pattern whatever either of them is. A backtracking matcher given
// (a+)+$ and a long line of a's does not come back.

export type Range = readonly [low: number, high: number];

export type CharSet = {
  // Sorted and apart from each other.
  readonly ranges: readonly Range[];
  readonly negated: boolean;
};

export type Pattern =
  | { readonly kind: "set"; readonly set: CharSet }
  | { readonly kind: "sequence"; readonly items: readonly Pattern[] }
  | { readonly kind: "either"; readonly items: readonly Pattern[] }
  | {
      readonly kind: "repeat";
      readonly item: Pattern;
      readonly min: number;
      readonly max: number;
      readonly greedy: boolean;
    }
  | {
      readonly kind: "assert";
      readonly what: "start" | "end" | "word" | "not-word";
    };

// Told how much work was done, and throws to stop it.
export type Meter = (steps: number) => void;

export type Match = { readonly start: number; readonly end: number };

export type Matcher = {
  // In instructions.
  readonly size: number;
  // Anywhere in the text, unless the pattern says otherwise.
  test(text: string, meter?: Meter): boolean;
  // The leftmost match at or after from. Among those that start there, the
  // one that earlier alternatives and greedy repeats prefer. Where a repeated
  // group can match nothing, how far the match reaches may differ from what a
  // backtracking engine picks.
  find(text: string, from: number, meter?: Meter): Match | undefined;
};

export const MAX_INSTRUCTIONS = 4096;
// How many parts building may go through. Parts that match nothing give no
// instructions, so the count of those does not bound the work. The deepest
// groups around the largest pattern come to a quarter of this.
const MAX_VISITS = 1_048_576;
// Starting on a text costs this much, also when the text is empty.
const TEST_STEPS = 16;

const OP = { char: 0, split: 1, jump: 2, assert: 3, match: 4 } as const;

type Instruction =
  | { readonly op: typeof OP.char; readonly set: CharSet }
  // The first target is preferred.
  | { readonly op: typeof OP.split; first: number; second: number }
  | { readonly op: typeof OP.jump; to: number }
  | {
      readonly op: typeof OP.assert;
      readonly what: "start" | "end" | "word" | "not-word";
    }
  | { readonly op: typeof OP.match };

export function charSet(ranges: readonly Range[], negated = false): CharSet {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [low, high] of sorted) {
    const last = merged.at(-1);
    if (last && low <= last[1] + 1) last[1] = Math.max(last[1], high);
    else merged.push([low, high]);
  }
  return { ranges: merged, negated };
}

export function complement(ranges: readonly Range[]): Range[] {
  const gaps: Range[] = [];
  let next = 0;
  for (const [low, high] of charSet(ranges).ranges) {
    if (low > next) gaps.push([next, low - 1]);
    next = high + 1;
  }
  if (next <= 0x10ffff) gaps.push([next, 0x10ffff]);
  return gaps;
}

function inRanges(ranges: readonly Range[], point: number): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = ranges[middle] as Range;
    if (point < range[0]) high = middle - 1;
    else if (point > range[1]) low = middle + 1;
    else return true;
  }
  return false;
}

export function buildMatcher(pattern: Pattern, ignoreCase: boolean): Matcher {
  const code: Instruction[] = [];
  let visits = 0;
  const tooLarge = (): never => {
    throw new GauntletError(
      "limit-exceeded",
      `the pattern is too large: its repeats spell out to more than ${MAX_INSTRUCTIONS} steps`,
    );
  };
  const emit = (instruction: Instruction): number => {
    if (code.length >= MAX_INSTRUCTIONS) tooLarge();
    code.push(instruction);
    return code.length - 1;
  };
  const split = (greedy: boolean): { at: number; leave(to: number): void } => {
    const instruction = { op: OP.split, first: 0, second: 0 };
    const at = emit(instruction);
    if (greedy) instruction.first = at + 1;
    else instruction.second = at + 1;
    return {
      at,
      leave(to) {
        if (greedy) instruction.second = to;
        else instruction.first = to;
      },
    };
  };
  const build = (node: Pattern): void => {
    visits += 1;
    if (visits > MAX_VISITS) tooLarge();
    switch (node.kind) {
      case "set":
        emit({ op: OP.char, set: node.set });
        return;
      case "assert":
        emit({ op: OP.assert, what: node.what });
        return;
      case "sequence":
        for (const item of node.items) build(item);
        return;
      case "either": {
        const exits: { to: number }[] = [];
        node.items.forEach((item, index) => {
          if (index === node.items.length - 1) {
            build(item);
            return;
          }
          const fork = split(true);
          build(item);
          const exit = { op: OP.jump, to: 0 };
          emit(exit);
          exits.push(exit);
          fork.leave(code.length);
        });
        for (const exit of exits) exit.to = code.length;
        return;
      }
      case "repeat": {
        for (let count = 0; count < node.min; count += 1) {
          const before = code.length;
          build(node.item);
          // Nothing once is nothing a thousand times.
          if (code.length === before) break;
        }
        if (node.max === Number.POSITIVE_INFINITY) {
          const loop = split(node.greedy);
          build(node.item);
          emit({ op: OP.jump, to: loop.at });
          loop.leave(code.length);
          return;
        }
        const forks = [];
        for (let count = node.min; count < node.max; count += 1) {
          forks.push(split(node.greedy));
          build(node.item);
        }
        for (const fork of forks) fork.leave(code.length);
      }
    }
  };
  build(pattern);
  emit({ op: OP.match });
  // Made once and used again: for a short text, making them is most of the
  // work, and no step would count it.
  let state: State | undefined;
  const start = (): State => {
    if (
      state === undefined ||
      Math.max(state.current.round, state.next.round) > LAST_ROUND
    ) {
      state = {
        current: threads(code.length),
        next: threads(code.length),
        stack: [],
      };
    }
    return state;
  };
  return {
    size: code.length,
    test(text, meter) {
      meter?.(TEST_STEPS);
      return run(code, start(), ignoreCase, text, 0, true, meter) !== undefined;
    },
    find: (text, from, meter) =>
      run(code, start(), ignoreCase, text, from, false, meter),
  };
}

type Threads = {
  readonly at: Int32Array;
  readonly started: Int32Array;
  readonly seen: Int32Array;
  round: number;
  count: number;
};

type State = {
  readonly current: Threads;
  readonly next: Threads;
  readonly stack: number[];
};

// A run takes one round for each character, and no text is this long.
const LAST_ROUND = 2 ** 30;

function threads(size: number): Threads {
  return {
    at: new Int32Array(size),
    started: new Int32Array(size),
    seen: new Int32Array(size),
    round: 0,
    count: 0,
  };
}

function run(
  code: readonly Instruction[],
  state: State,
  ignoreCase: boolean,
  text: string,
  from: number,
  anyMatch: boolean,
  meter: Meter | undefined,
): Match | undefined {
  let { current, next } = state;
  const { stack } = state;
  // The run before may have been stopped anywhere.
  const round = Math.max(current.round, next.round) + 1;
  current.round = round;
  next.round = round;
  current.count = 0;
  stack.length = 0;
  let work = 0;

  // Follows every step that reads nothing, preferred ones first.
  const enter = (
    list: Threads,
    start: number,
    began: number,
    before: number,
    after: number,
  ): void => {
    stack.push(start);
    for (;;) {
      const at = stack.pop();
      if (at === undefined) return;
      if (list.seen[at] === list.round) continue;
      list.seen[at] = list.round;
      work += 1;
      const step = code[at] as Instruction;
      if (step.op === OP.jump) {
        stack.push(step.to);
      } else if (step.op === OP.split) {
        stack.push(step.second, step.first);
      } else if (step.op === OP.assert) {
        if (holds(step.what, before, after, ignoreCase)) stack.push(at + 1);
      } else {
        list.at[list.count] = at;
        list.started[list.count] = began;
        list.count += 1;
      }
    }
  };

  let found: Match | undefined;
  let position = from;
  let before = from === 0 ? -1 : pointBefore(text, from);
  let point = pointAt(text, position);
  for (;;) {
    if (found === undefined) enter(current, 0, position, before, point);
    if (current.count === 0 && found !== undefined) break;
    const width = point > 0xffff ? 2 : 1;
    const after = point === -1 ? -1 : pointAt(text, position + width);
    next.round += 1;
    next.count = 0;
    work += 1 + current.count;
    for (let index = 0; index < current.count; index += 1) {
      const at = current.at[index] as number;
      const began = current.started[index] as number;
      const step = code[at] as Instruction;
      if (step.op === OP.match) {
        found = { start: began, end: position };
        // What is left in the list is less preferred.
        break;
      }
      if (step.op !== OP.char || point === -1) continue;
      if (accepts(step.set, point, ignoreCase)) {
        enter(next, at + 1, began, point, after);
      }
    }
    meter?.(work);
    work = 0;
    if ((found !== undefined && anyMatch) || point === -1) break;
    position += width;
    before = point;
    point = after;
    const done = current;
    current = next;
    next = done;
  }
  return found;
}

function pointAt(text: string, index: number): number {
  return text.codePointAt(index) ?? -1;
}

function pointBefore(text: string, index: number): number {
  const low = text.charCodeAt(index - 1);
  const pair = index > 1 ? (text.codePointAt(index - 2) as number) : 0;
  return low >= 0xdc00 && low <= 0xdfff && pair > 0xffff ? pair : low;
}

function holds(
  what: "start" | "end" | "word" | "not-word",
  before: number,
  after: number,
  ignoreCase: boolean,
): boolean {
  if (what === "start") return before === -1;
  if (what === "end") return after === -1;
  const edge = isWord(before, ignoreCase) !== isWord(after, ignoreCase);
  return what === "word" ? edge : !edge;
}

function isWord(point: number, ignoreCase: boolean): boolean {
  return (
    (point >= 0x61 && point <= 0x7a) ||
    (point >= 0x41 && point <= 0x5a) ||
    (point >= 0x30 && point <= 0x39) ||
    point === 0x5f ||
    (ignoreCase && (point === 0x17f || point === 0x212a))
  );
}

function accepts(set: CharSet, point: number, ignoreCase: boolean): boolean {
  let member = inRanges(set.ranges, point);
  if (!member && ignoreCase) {
    member = caseVariants(point).some((other) => inRanges(set.ranges, other));
  }
  return member !== set.negated;
}

// Simple case folding: one character to one character. İ and ı fold to
// themselves, as Unicode has it outside Turkish.
export function foldPoint(point: number): number {
  if (point < 0x80) return point >= 0x41 && point <= 0x5a ? point + 32 : point;
  if (point === 0x130 || point === 0x131) return point;
  const char = String.fromCodePoint(point);
  const upper = single(char.toUpperCase()) ?? char;
  return (single(upper.toLowerCase()) ?? char).codePointAt(0) as number;
}

function single(text: string): string | undefined {
  const point = text.codePointAt(0) as number;
  return text.length === (point > 0xffff ? 2 : 1) ? text : undefined;
}

export function foldCase(text: string): string {
  let out = "";
  for (const char of text) {
    out += String.fromCodePoint(foldPoint(char.codePointAt(0) as number));
  }
  return out;
}

const LAST_CASED = 0x1e943;
const NONE: readonly number[] = [];
let variants: ReadonlyMap<number, readonly number[]> | undefined;

// The other characters that fold to the same one. Three of them for k,
// because of the Kelvin sign.
function caseVariants(point: number): readonly number[] {
  if (variants === undefined) {
    const groups = new Map<number, number[]>();
    for (let index = 0; index <= LAST_CASED; index += 1) {
      if (index === 0xd800) index = 0xe000;
      const folded = foldPoint(index);
      if (folded === index) continue;
      const group = groups.get(folded);
      if (group) group.push(index);
      else groups.set(folded, [folded, index]);
    }
    const all = new Map<number, readonly number[]>();
    for (const group of groups.values()) {
      for (const member of group) all.set(member, group);
    }
    variants = all;
  }
  return variants.get(point) ?? NONE;
}
