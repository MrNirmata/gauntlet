import { sha256 } from "../../base/json.ts";
import { Pattern } from "../../base/schema-pattern.ts";
import { printable } from "../../text.ts";
import { clip } from "../text.ts";
import type { Tool, ToolContext, ToolResult } from "../types.ts";
import { Refused, type Workspace } from "./workspace.ts";

// The most a read hands out, and the most of a file that is opened for it.
const MAX_RESULT_BYTES = 256 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_WRITE_BYTES = 8 * 1024 * 1024;
const MAX_PATH = 4096;
const MAX_LISTED = 2000;
// Of a search.
const MAX_SEARCHED_FILES = 5000;
const MAX_SEARCHED_BYTES = 1024 * 1024;
const MAX_MATCHES = 200;
const MAX_LINE = 300;
const MAX_QUERY = 1000;
const PATTERN_STATES = 10_000;
const PATTERN_STEPS = 100_000_000;
// A file with a NUL near its start is not text.
const SNIFFED_BYTES = 8192;

export type FileToolOptions = {
  // Without it the agent can only look.
  readonly write?: boolean;
  // Set when nobody but trusted people can write to the workspace. What is
  // read taints the run otherwise.
  readonly trusted?: boolean;
};

const pathSchema = {
  type: "string",
  minLength: 1,
  maxLength: MAX_PATH,
  description: "Relative to the workspace.",
} as const;

export function fileTools(
  workspace: Workspace,
  options: FileToolOptions = {},
): readonly Tool[] {
  const untrusted = !options.trusted;
  const look = [
    readFile(workspace, untrusted),
    list(workspace, untrusted),
    search(workspace, untrusted),
  ];
  return options.write
    ? [...look, writeFile(workspace), editFile(workspace)]
    : look;
}

function readFile(workspace: Workspace, untrusted: boolean): Tool {
  return {
    spec: {
      name: "read_file",
      description:
        "Reads a text file. Long files are read in parts: say from which line, and how many.",
      inputSchema: {
        type: "object",
        properties: {
          path: pathSchema,
          line: { type: "integer", minimum: 1 },
          lines: { type: "integer", minimum: 1 },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
    effect: "read",
    inDoubt: "retry",
    execute: (args) =>
      refusals(async () => {
        const given = args.path as string;
        const { bytes, shown } = await workspace.read(given, MAX_FILE_BYTES);
        const whole = textOf(bytes, shown);
        const text = linesOf(
          whole,
          (args.line as number | undefined) ?? 1,
          args.lines as number | undefined,
        );
        const size = Buffer.byteLength(text);
        if (size > MAX_RESULT_BYTES) {
          throw new Refused(
            `that is ${size} bytes, and a read gives at most ${MAX_RESULT_BYTES}. Read fewer lines`,
          );
        }
        return { text, isError: false, untrusted };
      }),
  };
}

function writeFile(workspace: Workspace): Tool {
  const wrote = (path: string, bytes: Uint8Array): ToolResult => ({
    text: `Wrote ${bytes.length} bytes to ${path}.`,
    isError: false,
  });
  return {
    spec: {
      name: "write_file",
      description:
        "Creates a file or replaces all of it. Makes the directories it needs.",
      inputSchema: {
        type: "object",
        properties: { path: pathSchema, content: { type: "string" } },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
    effect: "write",
    inDoubt: "reconcile",
    execute: (args, context) =>
      refusals(async () => {
        const bytes = bytesOf(args.content as string);
        const token = tokenOf(context);
        const given = args.path as string;
        return wrote(await workspace.write(given, bytes, { token }), bytes);
      }),
    // The file has these bytes or it does not. Who wrote them does not
    // matter.
    async reconcile(args) {
      const bytes = bytesOf(args.content as string);
      try {
        const now = await workspace.read(args.path as string, MAX_WRITE_BYTES);
        return now.bytes.equals(bytes) ? wrote(now.shown, bytes) : undefined;
      } catch (error) {
        // Not there, or not a file that this tool writes.
        if (error instanceof Refused) return undefined;
        throw error;
      }
    },
  };
}

function editFile(workspace: Workspace): Tool {
  const edited = (path: string): ToolResult => ({
    text: `${path} has the new text in place of the old.`,
    isError: false,
  });
  return {
    spec: {
      name: "edit_file",
      description:
        "Replaces one piece of text in a file. The old text has to be in the file exactly once.",
      inputSchema: {
        type: "object",
        properties: {
          path: pathSchema,
          old: { type: "string", minLength: 1 },
          new: { type: "string" },
        },
        required: ["path", "old", "new"],
        additionalProperties: false,
      },
    },
    effect: "write",
    inDoubt: "reconcile",
    execute: (args, context) =>
      refusals(async () => {
        const [given, before, after] = [args.path, args.old, args.new].map(
          String,
        ) as [string, string, string];
        const { bytes, shown, stats } = await workspace.read(
          given,
          MAX_WRITE_BYTES,
        );
        const text = textOf(bytes, shown);
        const at = text.indexOf(before);
        if (at === -1) throw new Refused(`${shown} does not have the old text`);
        if (text.indexOf(before, at + 1) !== -1) {
          throw new Refused(
            `${shown} has the old text more than once. Give more of the text around it`,
          );
        }
        // Not replace(): a $ in the new text means something there.
        const next = text.slice(0, at) + after + text.slice(at + before.length);
        await workspace.write(given, bytesOf(next), {
          token: tokenOf(context),
          unchangedSince: stats,
        });
        return edited(shown);
      }),
    // The file tells what happened when only one story fits it. When both or
    // neither do, a person has to look.
    async reconcile(args) {
      const [given, before, after] = [args.path, args.old, args.new].map(
        String,
      ) as [string, string, string];
      const { bytes, shown } = await workspace.read(given, MAX_WRITE_BYTES);
      const text = textOf(bytes, shown);
      const stillToDo = text.includes(before);
      const done = after !== "" && text.includes(after);
      if (stillToDo && !done) return undefined;
      if (done && !stillToDo) return edited(shown);
      throw new Error(
        `${shown} ${done ? "has both the old text and the new" : "has neither the old text nor the new"}`,
      );
    },
  };
}

function list(workspace: Workspace, untrusted: boolean): Tool {
  return {
    spec: {
      name: "list",
      description:
        "Lists a directory. A directory ends in a slash, and a link in an @.",
      inputSchema: {
        type: "object",
        properties: { path: pathSchema },
        additionalProperties: false,
      },
    },
    effect: "read",
    inDoubt: "retry",
    execute: (args) =>
      refusals(async () => {
        const given = (args.path as string | undefined) ?? ".";
        const { entries, whole } = await workspace.list(given, MAX_LISTED);
        const marks = { directory: "/", link: "@", other: "?", file: "" };
        const names = entries.map(
          ({ name, kind }) => printable(name) + marks[kind],
        );
        if (!whole) names.push(`[There are more than ${MAX_LISTED} entries.]`);
        return {
          text: names.join("\n") || "[The directory is empty.]",
          isError: false,
          untrusted,
        };
      }),
  };
}

function search(workspace: Workspace, untrusted: boolean): Tool {
  return {
    spec: {
      name: "search",
      description:
        "Finds lines in the text files below a directory. The query is plain text, or a regular expression when regex is true.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: MAX_QUERY },
          regex: { type: "boolean" },
          path: pathSchema,
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    effect: "read",
    inDoubt: "retry",
    execute: (args, { signal }) =>
      refusals(async () => {
        const matches = matcherOf(args.query as string, args.regex === true);
        const found: string[] = [];
        const notes: string[] = [];
        const waiting = [(args.path as string | undefined) ?? "."];
        let files = 0;
        const searchFile = async (file: string): Promise<void> => {
          let text: string;
          try {
            const { bytes } = await workspace.read(file, MAX_SEARCHED_BYTES);
            text = textOf(bytes, file);
          } catch (error) {
            // Too long, or not text.
            if (error instanceof Refused) return;
            throw error;
          }
          for (const [index, line] of text.split("\n").entries()) {
            if (found.length === MAX_MATCHES) return;
            if (!matches(line)) continue;
            const start = `${printable(file)}:${index + 1}: `;
            found.push(start + printable(clip(line, MAX_LINE)));
          }
        };
        while (waiting.length > 0) {
          const at = waiting.shift() as string;
          const { entries, whole } = await workspace.list(at, MAX_LISTED);
          if (!whole) {
            notes.push(`[Only ${MAX_LISTED} entries of ${printable(at)}.]`);
          }
          for (const { name, kind } of entries) {
            signal.throwIfAborted();
            const below = at === "." ? name : `${at}/${name}`;
            if (kind === "directory" && name !== ".git") waiting.push(below);
            if (kind !== "file") continue;
            files += 1;
            if (files <= MAX_SEARCHED_FILES) await searchFile(below);
            if (files > MAX_SEARCHED_FILES || found.length === MAX_MATCHES) {
              waiting.length = 0;
              notes.push("[The search stopped here. There may be more.]");
              break;
            }
          }
        }
        return {
          text: [...found, ...notes].join("\n") || "[No line matches.]",
          isError: false,
          untrusted,
        };
      }),
  };
}

function matcherOf(query: string, regex: boolean): (line: string) => boolean {
  if (!regex) return (line) => line.includes(query);
  let pattern: Pattern;
  try {
    // Not RegExp: the query comes from a model, and some patterns take RegExp
    // longer than the run has.
    pattern = new Pattern(query, { left: PATTERN_STATES });
  } catch (error) {
    throw new Refused(error instanceof Error ? error.message : "bad query");
  }
  let left = PATTERN_STEPS;
  return (line) =>
    pattern.test(line, (steps) => {
      left -= steps;
      if (left < 0) throw new Refused("the search takes too many steps");
    });
}

// A refusal is an answer: the model reads why and does something else.
// Anything else that is thrown leaves it open whether the call took effect.
async function refusals(work: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return { text: `Refused: ${error.message}.`, isError: true };
  }
}

function bytesOf(text: string): Buffer {
  // UTF-8 has no lone surrogates. Node would write a replacement character
  // and say nothing.
  if (!text.isWellFormed()) throw new Refused("the text is not valid Unicode");
  const bytes = Buffer.from(text);
  if (bytes.length > MAX_WRITE_BYTES) {
    throw new Refused(`a file has at most ${MAX_WRITE_BYTES} bytes`);
  }
  return bytes;
}

function textOf(bytes: Buffer, shown: string): string {
  if (!bytes.subarray(0, SNIFFED_BYTES).includes(0)) {
    try {
      return new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
    } catch {
      // Falls through: some other encoding.
    }
  }
  throw new Refused(`${shown} is not UTF-8 text`);
}

function linesOf(
  text: string,
  first: number,
  count: number | undefined,
): string {
  if (first === 1 && count === undefined) return text;
  const lines = text.split("\n");
  if (first > lines.length) {
    throw new Refused(`the file has ${lines.length} lines`);
  }
  const end = count === undefined ? undefined : first - 1 + count;
  return lines.slice(first - 1, end).join("\n");
}

function tokenOf({ idempotencyKey }: ToolContext): string {
  return sha256(idempotencyKey).slice(0, 24);
}
