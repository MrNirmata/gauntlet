import { foldCase } from "./automaton.ts";
import { hiddenCharacter, readCost, type Unclear, unclear } from "./unsafe.ts";

// Paths are read as text. Nothing here touches the file system, so a symlink
// inside a root that points out of it is for the tool to refuse.

export type CleanPath = {
  readonly ok: true;
  readonly absolute: boolean;
  // Without empty parts, ".", and "..".
  readonly parts: readonly string[];
  // Steps to compare it with another path.
  readonly cost: number;
};

const MAX_PATH_CHARS = 32_768;

export function readPath(text: string): CleanPath | Unclear {
  if (text === "") return unclear("is empty");
  if (text.length > MAX_PATH_CHARS) return unclear("is too long for a path");
  const hidden = hiddenCharacter(text);
  if (hidden) return unclear(`holds ${hidden}`);
  if (text.includes("\\")) {
    return unclear("holds a backslash, which some systems read as a slash");
  }
  if (/%[0-9a-fA-F]{2}/.test(text)) {
    return unclear("holds a percent escape, which some tools decode");
  }
  if (text.startsWith("~")) {
    return unclear("starts with ~, which some tools expand");
  }
  if (text !== text.trim()) {
    return unclear("starts or ends with a space, which some tools trim");
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(text)) {
    return unclear("starts like a URL or a drive");
  }
  if (text.startsWith("//")) {
    return unclear("starts with two slashes, which names a host on Windows");
  }
  if (standsForSyntax(text)) {
    return unclear("holds a character that normalises to path syntax");
  }
  const absolute = text.startsWith("/");
  const parts: string[] = [];
  for (const part of text.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) {
        return unclear("climbs above where it starts");
      }
      parts.pop();
      continue;
    }
    // Windows drops trailing dots and spaces, which makes ".. " climb.
    if (/^[. ]+$/.test(part)) {
      return unclear("has a part made of dots and spaces");
    }
    parts.push(part);
  }
  return { ok: true, absolute, parts, cost: readCost(text) };
}

// Full-width dots and slashes and their relatives, which turn into the plain
// ones in a tool that normalises Unicode after the check.
function standsForSyntax(text: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: this is the ASCII range.
  if (/^[\x00-\x7f]*$/.test(text)) return false;
  for (const char of text) {
    if (char > "\x7f" && /[/\\.~%:]/.test(char.normalize("NFKC"))) return true;
  }
  return false;
}

export function pathText(path: CleanPath): string {
  const joined = path.parts.join("/");
  if (path.absolute) return `/${joined}`;
  return joined === "" ? "." : joined;
}

export function pathWithin(
  path: CleanPath,
  root: CleanPath,
  ignoreCase: boolean,
): boolean | Unclear {
  if (path.absolute !== root.absolute) {
    return unclear(
      path.absolute
        ? "is absolute and the root is not"
        : "is relative, and where it starts from is not known",
    );
  }
  if (path.parts.length < root.parts.length) return false;
  const same = (form: (text: string) => string): boolean =>
    root.parts.every((part, index) => {
      return form(part) === form(path.parts[index] as string);
    });
  const composed = (text: string): string => {
    const normal = text.normalize("NFC");
    return ignoreCase ? foldCase(normal).normalize("NFC") : normal;
  };
  const loose = same(composed);
  const exact = same((text) => (ignoreCase ? foldCase(text) : text));
  // One directory on macOS, two on Linux.
  if (loose !== exact) {
    return unclear("spells the root with different Unicode characters");
  }
  return exact;
}
