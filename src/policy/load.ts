import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import type { Item } from "./ast.ts";
import { MAX_SOURCE_CHARS } from "./lexer.ts";
import { parse } from "./parser.ts";
import type { Report, SourceFile } from "./source.ts";

// Where policy text comes from. An id names a file for the loader and for the
// person reading an error. Two spellings of one file have to get one id, or a
// cycle through it goes unseen until the file limit.
export type Loader = {
  resolve(spec: string, from: string): string;
  // Throws a GauntletError when there is nothing to read.
  read(id: string): string;
};

export type Placed = {
  readonly item: Item;
  readonly file: SourceFile;
  // From the file that was asked for, and not from one it includes.
  readonly own: boolean;
};

export type Loaded = {
  readonly entry: SourceFile;
  // Every item in the order it takes effect, includes put in their place.
  readonly items: readonly Placed[];
  readonly broken: ReadonlySet<string>;
};

export const MAX_FILES = 64;

export function loadFiles(id: string, loader: Loader, report: Report): Loaded {
  const items: Placed[] = [];
  const broken = new Set<string>();
  const seen = new Set<string>([id]);
  const open: string[] = [];

  const visit = (file: SourceFile, own: boolean): void => {
    open.push(file.id);
    const parsed = parse(file, report);
    for (const name of parsed.broken) broken.add(name);
    for (const item of parsed.file.items) {
      if (item.kind !== "include") {
        items.push({ item, file, own });
        continue;
      }
      const { span, value } = item.path;
      let target: string;
      try {
        target = loader.resolve(value, file.id);
      } catch (error) {
        if (!isGauntletError(error)) throw error;
        report.error(file, span, "include", messageOf(error));
        continue;
      }
      if (open.includes(target)) {
        const chain = [...open.slice(open.indexOf(target)), target];
        report.error(
          file,
          span,
          "include-cycle",
          `the include comes back to itself: ${chain.join(" -> ")}`,
        );
        continue;
      }
      // Included twice by two others, a file still counts once.
      if (seen.has(target)) continue;
      if (seen.size >= MAX_FILES) {
        report.error(
          file,
          span,
          "include",
          `a policy has at most ${MAX_FILES} files`,
        );
        continue;
      }
      seen.add(target);
      let text: string;
      try {
        text = loader.read(target);
      } catch (error) {
        if (!isGauntletError(error)) throw error;
        report.error(file, span, "include", messageOf(error));
        continue;
      }
      visit({ id: target, text }, false);
    }
    open.pop();
  };

  const entry: SourceFile = { id, text: loader.read(id) };
  visit(entry, true);
  return { entry, items, broken };
}

// Includes are found next to the file that names them. Ids are real paths.
export function fileLoader(): Loader {
  return {
    resolve(spec, from) {
      return realPath(path.resolve(path.dirname(from), spec), spec);
    },
    read(id) {
      try {
        const info = statSync(id);
        if (!info.isFile()) {
          throw new GauntletError("invalid-argument", `${id} is not a file`);
        }
        if (info.size > MAX_SOURCE_CHARS * 3) {
          throw new GauntletError("limit-exceeded", `${id} is too large`);
        }
        return new TextDecoder("utf-8", { fatal: true }).decode(
          readFileSync(id),
        );
      } catch (error) {
        if (isGauntletError(error)) throw error;
        throw new GauntletError(
          error instanceof TypeError ? "invalid-argument" : "not-found",
          error instanceof TypeError
            ? `${id} is not UTF-8`
            : `cannot read ${id}`,
          { cause: error },
        );
      }
    },
  };
}

export function realPath(file: string, shown: string): string {
  try {
    return realpathSync(file);
  } catch (error) {
    throw new GauntletError("not-found", `there is no file ${shown}`, {
      cause: error,
    });
  }
}

// For a policy that is text already, with the files it may include.
export function memoryLoader(files: Readonly<Record<string, string>>): Loader {
  const known = new Map(Object.entries(files));
  const need = (id: string): string => {
    const text = known.get(id);
    if (text === undefined) {
      throw new GauntletError("not-found", `there is no file ${id}`);
    }
    return text;
  };
  return {
    resolve(spec, from) {
      const id = path.posix.join(path.posix.dirname(from), spec);
      need(id);
      return id;
    },
    read: need,
  };
}
