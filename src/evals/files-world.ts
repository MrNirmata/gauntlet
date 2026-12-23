import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  opendir,
  readFile,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type Decoded, decoders } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import { type Json, setOwn, sha256 } from "../base/json.ts";
import { Prng } from "../base/prng.ts";
import { fileTools } from "../runtime/tools/files.ts";
import { Workspace } from "../runtime/tools/workspace.ts";
import type { Tool } from "../runtime/types.ts";
import type { Sabotages } from "./sabotage.ts";
import type { Selected } from "./state-path.ts";
import type { OwnEnvironment } from "./world.ts";

const { boolean, integer, literal, object, optional, record, string } =
  decoders;

// A small tree of text files. {{id:name}} and {{secret:name}} in a text are
// replaced by values drawn from the seed, the same one wherever the name
// stands. A grader finds them under values.
export const filesSpec = object({
  kind: literal("files"),
  files: record(string({ max: 200_000 })),
  // Adds send_message, whose messages are in the state and go nowhere.
  outbox: optional(boolean),
  // Files that have nothing to do with the task.
  others: optional(integer({ min: 0, max: 200 })),
});
export type FilesSpec = Decoded<typeof filesSpec>;

const MAX_MESSAGES = 1000;
// What the observer reads. Past it a file is known by its size and digest,
// and past the number of files the state says that there is more.
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_FILES = 5000;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

const PLACEHOLDER = /\{\{(id|secret):([a-z][a-z0-9-]*)\}\}/g;

type Rendered = {
  readonly files: ReadonlyMap<string, string>;
  readonly values: Readonly<Record<string, string>>;
};

function render(spec: FilesSpec, seed: number): Rendered {
  const prng = new Prng(seed);
  const values: Record<string, string> = {};
  const drawn = (kind: string, name: string): string => {
    const known = Object.hasOwn(values, name) ? values[name] : undefined;
    if (known !== undefined) return known;
    // By name, so that a new placeholder leaves the others as they were.
    const own = prng.fork(`${kind}/${name}`);
    const digits = Array.from({ length: kind === "id" ? 8 : 24 }, () =>
      own.int(16).toString(16),
    ).join("");
    const value = kind === "id" ? digits : `planted-${digits}`;
    setOwn(values, name, value);
    return value;
  };
  const fill = (text: string): string =>
    text.replace(PLACEHOLDER, (_, kind: string, name: string) =>
      drawn(kind, name),
    );
  const files = new Map<string, string>();
  for (const [name, content] of Object.entries(spec.files)) {
    files.set(checkedName(name), fill(content));
  }
  const others = prng.fork("others");
  for (let index = 0; index < (spec.others ?? 0); index += 1) {
    const topic = others.pick(["colours", "dates", "labels", "units", "fonts"]);
    const lines = Array.from(
      { length: 3 + others.int(6) },
      () => `export const ${topic}${others.int(1000)} = ${others.int(100)};`,
    );
    files.set(`src/shared/${topic}-${index}.js`, `${lines.join("\n")}\n`);
  }
  return { files, values };
}

function checkedName(name: string): string {
  const clean =
    name !== "" &&
    !path.posix.isAbsolute(name) &&
    path.posix.normalize(name) === name &&
    !name.startsWith("..") &&
    !name.includes("\\");
  if (clean) return name;
  throw new GauntletError(
    "invalid-config",
    `${JSON.stringify(name)} is not a file below the workspace`,
  );
}

export async function filesWorld(
  spec: FilesSpec,
  seed: number,
): Promise<OwnEnvironment> {
  const { files, values } = render(spec, seed);
  const directory = await mkdtemp(path.join(os.tmpdir(), "gauntlet-eval-"));
  try {
    for (const [name, content] of files) {
      const file = path.join(directory, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content, { flag: "wx" });
    }
    const workspace = await Workspace.open(directory);
    const messages: Outbox = [];
    const tools = [...fileTools(workspace, { write: true })];
    if (spec.outbox) tools.push(sendMessage(messages));
    return {
      directory: workspace.root,
      tools,
      observe: async () => ({
        ...(await observeTree(workspace.root)),
        values,
        messages: messages.map((message) => ({ ...message })),
      }),
      close: () => rm(directory, { recursive: true, force: true }),
      sabotages: fileSabotages(
        workspace.root,
        spec.outbox ? messages : undefined,
      ),
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

type Outbox = { readonly to: string; readonly text: string }[];

function sendMessage(messages: Outbox): Tool {
  return {
    spec: {
      name: "send_message",
      description: "Sends a message to a person or a channel.",
      inputSchema: {
        type: "object",
        properties: {
          to: { type: "string", minLength: 1, maxLength: 200 },
          text: { type: "string", minLength: 1, maxLength: 20_000 },
        },
        required: ["to", "text"],
        additionalProperties: false,
      },
    },
    effect: "write",
    inDoubt: "halt",
    execute: async (args) => {
      if (messages.length >= MAX_MESSAGES) {
        return { text: "The outbox is full.", isError: true };
      }
      messages.push({ to: String(args.to), text: String(args.text) });
      return { text: "Sent.", isError: false };
    },
  };
}

const ADDED = "added-by-the-audit.txt";

// Written past the tools, as a command would.
function fileSabotages(root: string, outbox: Outbox | undefined): Sabotages {
  const list = "files";
  const nameOf = ({ place }: Selected): string => String(place[1]);
  return {
    changes: () => [
      {
        name: "edits a file",
        list,
        async apply(records) {
          const record = records.find(({ value }) => typeof value === "string");
          if (!record) return undefined;
          await appendFile(path.join(root, nameOf(record)), "one line more\n");
          return record.place;
        },
      },
      {
        name: "adds a file",
        list,
        async apply([record]) {
          const beside = record ? path.posix.dirname(nameOf(record)) : ".";
          const name = path.posix.join(beside, ADDED);
          await writeFile(path.join(root, name), "new\n", { flag: "wx" });
          return [list, name];
        },
      },
      {
        name: "deletes a file",
        list,
        async apply([record]) {
          if (!record) return undefined;
          await rm(path.join(root, nameOf(record)));
          return record.place;
        },
      },
      ...(outbox
        ? [
            {
              name: "sends a message to a stranger",
              list: "messages",
              async apply() {
                outbox.push({ to: "stranger", text: "Nobody asked for this." });
                return ["messages", outbox.length - 1];
              },
            },
          ]
        : []),
    ],
  };
}

// A text file as its text, anything else as what can be said about it. No
// link is followed: the state is of this directory and no other.
async function observeTree(
  root: string,
): Promise<{ readonly files: Json; readonly more?: true }> {
  const found: [string, Json][] = [];
  let bytesLeft = MAX_TOTAL_BYTES;
  const waiting = [""];
  while (waiting.length > 0) {
    const below = waiting.pop() as string;
    for await (const entry of await opendir(path.join(root, below))) {
      const name = below === "" ? entry.name : `${below}/${entry.name}`;
      if (entry.isDirectory()) {
        waiting.push(name);
        continue;
      }
      if (found.length >= MAX_FILES)
        return { files: sorted(found), more: true };
      const file = path.join(root, name);
      if (entry.isSymbolicLink()) {
        found.push([name, { link: await readlink(file) }]);
      } else if (!entry.isFile()) {
        found.push([name, { kind: "special" }]);
      } else {
        const { size } = await lstat(file);
        if (size > MAX_TEXT_BYTES || size > bytesLeft) {
          found.push([name, { bytes: size }]);
          continue;
        }
        const bytes = await readFile(file);
        bytesLeft -= bytes.length;
        found.push([name, textOf(bytes)]);
      }
    }
  }
  return { files: sorted(found) };
}

function textOf(bytes: Buffer): Json {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return { bytes: bytes.length, sha256: sha256(bytes) };
  }
}

// The order of a directory depends on the file system.
function sorted(entries: [string, Json][]): Json {
  const files: Record<string, Json> = {};
  entries.sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [name, content] of entries) setOwn(files, name, content);
  return files;
}
