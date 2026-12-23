import { GauntletError } from "./errors.ts";

// A `pattern` in a tool's schema is written by a third party and run on text
// a model wrote, so neither side can be trusted to keep a backtracking engine
// out of exponential time. No rule on the look of a pattern settles that:
// refusing nested quantifiers refuses the harmless ^[a-z]+(-[a-z]+)*$ and
// accepts (a|a)*$ and a*a*a*a*$. So the pattern runs on a machine that follows
// every way to match at once. The time is at most the length of the text times
// the size of the pattern, squared in the text when a lookahead runs at every
// position, and it is charged to the budget of the validation.
//
// What such a machine cannot do is refused when the schema is compiled:
// backreferences and lookbehind, and inline flags with them. Native RegExp
// still decides the syntax, and which characters a class or an escape matches.

const MAX_SOURCE = 4096;
const MAX_GROUP_DEPTH = 100;
// Counted repeats are written out, so {1,1000} is a thousand copies. This is
// the total over all patterns of one schema.
export const MAX_PATTERN_STATES = 100_000;

export type Spend = (steps: number) => void;
export type StateBudget = { left: number };

type Matcher = (codePoint: number) => boolean;

type Tree =
  | { readonly kind: "char"; readonly matches: Matcher }
  | { readonly kind: "sequence"; readonly items: readonly Tree[] }
  | { readonly kind: "choice"; readonly items: readonly Tree[] }
  | {
      readonly kind: "repeat";
      readonly item: Tree;
      readonly min: number;
      readonly max: number;
    }
  | { readonly kind: "edge"; readonly at: "start" | "end" | "word" | "inside" }
  | { readonly kind: "ahead"; readonly item: Tree; readonly wanted: boolean };

type State =
  | { readonly op: "char"; readonly matches: Matcher }
  // Goes on at both places.
  | { readonly op: "fork"; first: number; second: number }
  | { readonly op: "edge"; readonly at: "start" | "end" | "word" | "inside" }
  | {
      readonly op: "ahead";
      readonly machine: Machine;
      readonly wanted: boolean;
    }
  | { readonly op: "accept" };

function refuse(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}

export class Pattern {
  readonly #machine: Machine;

  constructor(source: string, budget: StateBudget) {
    if (source.length > MAX_SOURCE) {
      throw refuse(`pattern is longer than ${MAX_SOURCE} characters`);
    }
    this.#machine = new Machine(new Parser(checked(source)).parse(), budget);
  }

  // Whether the pattern matches anywhere in the text, like RegExp.test.
  test(text: string, spend: Spend): boolean {
    return this.#machine.run(text, 0, false, spend);
  }
}

// The specification reads a pattern with the u flag, which refuses \- and \_
// outside a class. Schemas in the wild have them, and without the flag they
// mean the character itself, so that is how they are written here.
function checked(source: string): string {
  if (compiles(source)) return source;
  const plain = source.replace(/\\([\s\S])/g, (whole, char: string) =>
    /[-_ !"#%&',:;<=>@`~]/.test(char)
      ? `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`
      : whole,
  );
  if (compiles(plain)) return plain;
  throw refuse("pattern is not a valid regular expression");
}

function compiles(source: string): boolean {
  try {
    new RegExp(source, "u");
    return true;
  } catch {
    return false;
  }
}

// Reads a source that RegExp accepted, so it only has to find where the parts
// end.
class Parser {
  readonly #source: string;
  #index = 0;
  readonly #matchers = new Map<string, Matcher>();

  constructor(source: string) {
    this.#source = source;
  }

  parse(): Tree {
    return this.#choice(0);
  }

  #choice(depth: number): Tree {
    if (depth > MAX_GROUP_DEPTH) throw refuse("pattern nests too deep");
    const items: Tree[] = [];
    for (;;) {
      items.push(this.#sequence(depth));
      if (this.#source[this.#index] !== "|") break;
      this.#index += 1;
    }
    return items.length === 1 ? (items[0] as Tree) : { kind: "choice", items };
  }

  #sequence(depth: number): Tree {
    const items: Tree[] = [];
    while (this.#index < this.#source.length) {
      const char = this.#source[this.#index];
      if (char === "|" || char === ")") break;
      items.push(this.#quantified(this.#atom(depth)));
    }
    return { kind: "sequence", items };
  }

  #atom(depth: number): Tree {
    const source = this.#source;
    const start = this.#index;
    const char = source[start];
    if (char === "(") return this.#group(depth);
    if (char === "^" || char === "$") {
      this.#index += 1;
      return { kind: "edge", at: char === "^" ? "start" : "end" };
    }
    if (char === ".") {
      this.#index += 1;
      return this.#native(".");
    }
    if (char === "[") {
      let end = start + 1;
      while (source[end] !== "]") end += source[end] === "\\" ? 2 : 1;
      this.#index = end + 1;
      return this.#native(source.slice(start, end + 1));
    }
    if (char === "\\") return this.#escape();
    const wanted = source.codePointAt(start) as number;
    this.#index += wanted > 0xffff ? 2 : 1;
    return { kind: "char", matches: (codePoint) => codePoint === wanted };
  }

  #group(depth: number): Tree {
    const rest = this.#source.slice(this.#index, this.#index + 4);
    const ahead = rest.startsWith("(?=") || rest.startsWith("(?!");
    if (ahead || rest.startsWith("(?:")) {
      this.#index += 3;
    } else if (rest.startsWith("(?<=") || rest.startsWith("(?<!")) {
      throw refuse("pattern uses lookbehind, which is not supported");
    } else if (rest.startsWith("(?<")) {
      this.#index = this.#source.indexOf(">", this.#index) + 1;
    } else if (rest.startsWith("(?")) {
      throw refuse("pattern uses inline flags, which are not supported");
    } else {
      this.#index += 1;
    }
    const item = this.#choice(depth + 1);
    this.#index += 1;
    return ahead ? { kind: "ahead", item, wanted: rest[2] === "=" } : item;
  }

  #escape(): Tree {
    const start = this.#index;
    const rest = this.#source.slice(start);
    const letter = rest[1] as string;
    if (letter === "b" || letter === "B") {
      this.#index += 2;
      return { kind: "edge", at: letter === "b" ? "word" : "inside" };
    }
    if (letter === "k" || (letter >= "1" && letter <= "9")) {
      throw refuse("pattern uses a backreference, which is not supported");
    }
    const match =
      /^\\(?:[pP]\{[^}]*\}|u\{[^}]*\}|u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|c[a-zA-Z]|[\s\S])/.exec(
        rest,
      );
    const text = match?.[0] ?? rest;
    this.#index += text.length;
    return this.#native(text);
  }

  // Asks RegExp about one character at a time, which takes no backtracking,
  // and remembers the answers for ASCII.
  #native(source: string): Tree {
    let matches = this.#matchers.get(source);
    if (matches === undefined) {
      const regex = new RegExp(`^${source}$`, "u");
      const known = new Int8Array(128);
      matches = (codePoint) => {
        const seen = known[codePoint];
        if (seen) return seen === 1;
        const answer = regex.test(String.fromCodePoint(codePoint));
        if (codePoint < known.length) known[codePoint] = answer ? 1 : -1;
        return answer;
      };
      this.#matchers.set(source, matches);
    }
    return { kind: "char", matches };
  }

  #quantified(item: Tree): Tree {
    const match = /^(?:[*+?]|\{(\d+)(,?)(\d*)\})\??/.exec(
      this.#source.slice(this.#index, this.#index + 64),
    );
    if (!match) {
      if (this.#source[this.#index] === "{") {
        throw refuse("pattern has a repeat count that is too long");
      }
      return item;
    }
    this.#index += match[0].length;
    const [whole, low, comma, high] = match;
    if (low === undefined) {
      const min = whole.startsWith("+") ? 1 : 0;
      const max = whole.startsWith("?") ? 1 : Number.POSITIVE_INFINITY;
      return { kind: "repeat", item, min, max };
    }
    const min = Number(low);
    const max = high ? Number(high) : comma ? Number.POSITIVE_INFINITY : min;
    return { kind: "repeat", item, min, max };
  }
}

// Thompson's construction, run in lock step. State n goes on to state n + 1
// unless it is a fork.
class Machine {
  readonly #states: State[] = [];
  readonly #budget: StateBudget;
  // Scratch space. A run never enters the machine it is running.
  #current: Int32Array;
  #next: Int32Array;
  readonly #stack: Int32Array;
  // The run and position at which a state was last reached.
  readonly #seen: Float64Array;
  #round = 0;

  constructor(tree: Tree, budget: StateBudget) {
    this.#budget = budget;
    this.#emit(tree);
    this.#push({ op: "accept" });
    const size = this.#states.length;
    this.#current = new Int32Array(size);
    this.#next = new Int32Array(size);
    this.#stack = new Int32Array(size);
    this.#seen = new Float64Array(size);
  }

  run(text: string, from: number, here: boolean, spend: Spend): boolean {
    const first = this.#states[0];
    const once = here || (first?.op === "edge" && first.at === "start");
    let live = 0;
    let index = from;
    this.#round += 1;
    for (;;) {
      if (index === from || !once) {
        live = this.#reach(0, text, index, this.#current, live, spend);
        if (live === -1) return true;
      }
      spend(live + 1);
      if (index >= text.length || (once && live === 0)) return false;
      const codePoint = text.codePointAt(index) as number;
      index += codePoint > 0xffff ? 2 : 1;
      this.#round += 1;
      let coming = 0;
      for (let slot = 0; slot < live; slot += 1) {
        const at = this.#current[slot] as number;
        const state = this.#states[at];
        if (state?.op !== "char" || !state.matches(codePoint)) continue;
        coming = this.#reach(at + 1, text, index, this.#next, coming, spend);
        if (coming === -1) return true;
      }
      [this.#current, this.#next] = [this.#next, this.#current];
      live = coming;
    }
  }

  // Adds to the list every character state that can be reached from a state
  // without reading. Gives the new length, or -1 when the machine accepts.
  #reach(
    from: number,
    text: string,
    index: number,
    list: Int32Array,
    length: number,
    spend: Spend,
  ): number {
    let count = length;
    let depth = 0;
    let visited = 0;
    const visit = (at: number): void => {
      if (this.#seen[at] === this.#round) return;
      this.#seen[at] = this.#round;
      this.#stack[depth] = at;
      depth += 1;
    };
    visit(from);
    while (depth > 0) {
      depth -= 1;
      visited += 1;
      const at = this.#stack[depth] as number;
      const state = this.#states[at] as State;
      switch (state.op) {
        case "accept":
          return -1;
        case "char":
          list[count] = at;
          count += 1;
          break;
        case "fork":
          visit(state.second);
          visit(state.first);
          break;
        case "edge":
          if (atEdge(state.at, text, index)) visit(at + 1);
          break;
        case "ahead":
          if (state.machine.run(text, index, true, spend) === state.wanted) {
            visit(at + 1);
          }
          break;
      }
    }
    spend(visited);
    return count;
  }

  #push(state: State): void {
    this.#budget.left -= 1;
    if (this.#budget.left < 0) {
      throw new GauntletError(
        "limit-exceeded",
        `patterns take more than ${MAX_PATTERN_STATES} states`,
      );
    }
    this.#states.push(state);
  }

  #fork(): { op: "fork"; first: number; second: number } {
    const fork = { op: "fork" as const, first: 0, second: 0 };
    this.#push(fork);
    fork.first = this.#states.length;
    return fork;
  }

  #emit(tree: Tree): void {
    switch (tree.kind) {
      case "char":
        this.#push({ op: "char", matches: tree.matches });
        break;
      case "edge":
        this.#push({ op: "edge", at: tree.at });
        break;
      case "ahead": {
        const machine = new Machine(tree.item, this.#budget);
        this.#push({ op: "ahead", machine, wanted: tree.wanted });
        break;
      }
      case "sequence":
        for (const item of tree.items) this.#emit(item);
        break;
      case "choice": {
        const exits: { first: number; second: number }[] = [];
        tree.items.forEach((item, index) => {
          if (index === tree.items.length - 1) {
            this.#emit(item);
            return;
          }
          const fork = this.#fork();
          this.#emit(item);
          exits.push(this.#fork());
          fork.second = this.#states.length;
        });
        for (const exit of exits) {
          exit.first = this.#states.length;
          exit.second = this.#states.length;
        }
        break;
      }
      case "repeat":
        this.#repeat(tree.item, tree.min, tree.max);
        break;
    }
  }

  #repeat(item: Tree, min: number, max: number): void {
    for (let count = 0; count < min; count += 1) {
      const before = this.#states.length;
      this.#emit(item);
      // Nothing repeated any number of times is nothing.
      if (this.#states.length === before) return;
    }
    if (max === Number.POSITIVE_INFINITY) {
      const start = this.#states.length;
      const fork = this.#fork();
      this.#emit(item);
      const back = this.#fork();
      back.first = start;
      back.second = start;
      fork.second = this.#states.length;
      return;
    }
    const forks: { second: number }[] = [];
    for (let count = min; count < max; count += 1) {
      forks.push(this.#fork());
      this.#emit(item);
    }
    for (const fork of forks) fork.second = this.#states.length;
  }
}

function atEdge(
  at: "start" | "end" | "word" | "inside",
  text: string,
  index: number,
): boolean {
  if (at === "start") return index === 0;
  if (at === "end") return index === text.length;
  const edge = isWord(text, index - 1) !== isWord(text, index);
  return at === "word" ? edge : !edge;
}

function isWord(text: string, index: number): boolean {
  return /^\w$/.test(text[index] ?? "");
}
