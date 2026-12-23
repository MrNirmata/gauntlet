import { hiddenCharacter, type Unclear, unclear } from "./unsafe.ts";

export type Command = { readonly ok: true; readonly words: readonly string[] };

const MAX_COMMAND_CHARS = 65_536;

const OPERATORS: ReadonlyMap<string, string> = new Map([
  [";", "ends one command and starts another"],
  ["&", "runs a command in the background or chains one"],
  ["|", "pipes into another command"],
  ["<", "redirects input"],
  [">", "redirects output"],
  ["(", "starts a subshell"],
  [")", "ends a subshell"],
  ["$", "expands a variable or a command"],
  ["`", "runs a command"],
  ["*", "expands to file names"],
  ["?", "expands to file names"],
  ["[", "expands to file names"],
  ["{", "expands to several words"],
]);

const RESERVED_WORDS: ReadonlySet<string> = new Set([
  "!",
  "[[",
  "}",
  "case",
  "coproc",
  "do",
  "done",
  "elif",
  "else",
  "esac",
  "fi",
  "for",
  "function",
  "if",
  "in",
  "select",
  "then",
  "time",
  "until",
  "while",
]);

// Splits a line into the words a POSIX shell passes to one program. When the
// shell would do anything more than split and unquote, the line has no words
// here, and why says what the shell would do.
export function readCommand(line: string): Command | Unclear {
  if (line.length > MAX_COMMAND_CHARS) return unclear("is too long");
  const words: string[] = [];
  let word: string | undefined;
  // The word so far has no quote in it. Quotes switch off keywords,
  // assignments, and comments.
  let bare = true;
  // Only the first = of a word can set a variable. Looking back at the word
  // for each one would take the square of its length.
  let equals = false;
  // The last character of the word, for the same reason.
  let last = "";
  let index = 0;

  const append = (text: string): void => {
    word = (word ?? "") + text;
    last = text.at(-1) ?? last;
  };

  const finish = (): Unclear | undefined => {
    if (word === undefined) return undefined;
    if (words.length === 0) {
      if (bare && RESERVED_WORDS.has(word)) {
        return unclear(`starts with the shell keyword ${word}`);
      }
    }
    words.push(word);
    word = undefined;
    bare = true;
    equals = false;
    last = "";
    return undefined;
  };

  while (index < line.length) {
    const char = line[index] as string;
    if (char === "\n" || char === "\r") {
      return unclear("has a line break, which ends a command");
    }
    if (char === " " || char === "\t") {
      const stop = finish();
      if (stop) return stop;
      index += 1;
      continue;
    }
    const does = OPERATORS.get(char);
    if (does !== undefined) return unclear(`has ${char}, which ${does}`);
    if (word === undefined) {
      if (char === "#") return unclear("has #, which starts a comment");
      if (char === "~") return unclear("has ~, which expands to a directory");
    }
    if (char === "=" && word !== undefined && words.length === 0 && !equals) {
      equals = true;
      if (bare && /^[A-Za-z_][A-Za-z0-9_]*\+?$/.test(word)) {
        return unclear("starts by setting a variable");
      }
    }
    // bash expands a tilde after = and : too, in some words.
    if (char === "~" && (last === "=" || last === ":")) {
      return unclear("has ~, which expands to a directory");
    }
    word ??= "";
    if (char === "\\") {
      const next = line[index + 1];
      if (next === undefined) return unclear("ends in a backslash");
      if (next === "\n" || next === "\r") {
        return unclear("has a line break, which ends a command");
      }
      append(next);
      bare = false;
      index += 2;
      continue;
    }
    if (char === "'") {
      const close = line.indexOf("'", index + 1);
      if (close === -1) return unclear("has a quote that never closes");
      append(line.slice(index + 1, close));
      bare = false;
      index = close + 1;
      continue;
    }
    if (char === '"') {
      bare = false;
      index += 1;
      for (;;) {
        const inner = line[index];
        if (inner === undefined)
          return unclear("has a quote that never closes");
        if (inner === '"') break;
        if (inner === "$" || inner === "`") {
          return unclear(`has ${inner} in double quotes, which still expands`);
        }
        const next = line[index + 1];
        if (inner === "\\" && next !== undefined && '$`"\\'.includes(next)) {
          append(next);
          index += 2;
          continue;
        }
        if (inner === "\\" && next === "\n") {
          return unclear("has a line break, which ends a command");
        }
        append(inner);
        index += 1;
      }
      index += 1;
      continue;
    }
    append(char);
    index += 1;
  }
  const stop = finish();
  if (stop) return stop;
  const hidden = hiddenCharacter(line.replaceAll(/[\t\n\r]/g, " "));
  if (hidden) return unclear(`holds ${hidden}`);
  if (words.length === 0) return unclear("has no command in it");
  return { ok: true, words };
}
