import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type Command,
  type CommandContext,
  EXIT,
  type Flag,
  type Positional,
} from "../base/command.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { parseJson } from "../base/json.ts";
import { printable, printableJson } from "../text.ts";
import { verifyBundle } from "./bundle.ts";
import { type Checkpoint, toCheckpoint } from "./checkpoint.ts";
import { openFileJournal } from "./file.ts";
import { hasCode, nodeFs } from "./fs.ts";
import { createVerifier, generateKeys } from "./keys.ts";
import type { FileJournal, FileJournalOptions } from "./settings.ts";
import type { JournalRecord, ReadOptions } from "./types.ts";
import { verifyDirectory } from "./verify.ts";

const DEFAULT_SHOWN = 100;
const DEFAULT_TAIL = 20;
const FOLLOW_INTERVAL_MS = 500;
const DATA_COLUMNS = 120;

const DIR: Positional = {
  name: "dir",
  describe: "the directory of the journal",
  required: true,
};
const JSON_FLAG: Flag = {
  name: "json",
  type: "boolean",
  describe: "print one JSON object",
};
const PUBLIC_KEY: Flag = {
  name: "public-key",
  type: "list",
  value: "<file>",
  describe: "public key in PEM form, more than one with commas",
};

const TRUST_ANCHOR: Flag = {
  name: "trust-anchor",
  type: "boolean",
  describe: "sign on top of an earlier archive that none of these keys signed",
};

function printJson(context: CommandContext, value: unknown): void {
  context.stdout(`${printableJson(JSON.stringify(value))}\n`);
}

// Aligned columns, the last one free.
function printRows(
  context: CommandContext,
  rows: readonly (readonly string[])[],
): void {
  const widths: number[] = [];
  for (const row of rows) {
    for (const [column, cell] of row.entries()) {
      widths[column] = Math.max(widths[column] ?? 0, cell.length);
    }
  }
  for (const row of rows) {
    const cells = row.map((cell, column) =>
      column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0),
    );
    context.stdout(`${cells.join("  ")}\n`);
  }
}

function recordRow(record: JournalRecord): string[] {
  const data = printable(JSON.stringify(record.data));
  return [
    String(record.seq),
    timeOf(record.ts),
    `${printable(record.stream)}@${record.version}`,
    printable(record.type),
    data.length > DATA_COLUMNS ? `${data.slice(0, DATA_COLUMNS)}...` : data,
  ];
}

function timeOf(ts: number): string {
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? String(ts) : date.toISOString();
}

function dirOf(context: CommandContext): string {
  return path.resolve(context.cwd, context.positionals[0] as string);
}

async function readText(context: CommandContext, file: string) {
  try {
    return await readFile(path.resolve(context.cwd, file), "utf8");
  } catch (error) {
    throw new GauntletError(
      "invalid-argument",
      `cannot read ${file}: ${messageOf(error)}`,
    );
  }
}

async function keysOf(
  context: CommandContext,
): Promise<
  Pick<FileJournalOptions, "signingKey" | "publicKeys" | "trustAnchor">
> {
  const file = context.string("key");
  const publicKeys: string[] = [];
  for (const name of context.list("public-key")) {
    publicKeys.push(await readText(context, name));
  }
  return {
    ...(file === undefined
      ? {}
      : { signingKey: await readText(context, file) }),
    publicKeys,
    trustAnchor: context.boolean("trust-anchor"),
  };
}

async function withReader(
  context: CommandContext,
  task: (journal: FileJournal) => Promise<number>,
  options: FileJournalOptions = {},
): Promise<number> {
  const journal = await openFileJournal(dirOf(context), {
    readOnly: true,
    clock: context.clock,
    ...options,
  });
  try {
    return await task(journal);
  } finally {
    await journal.close();
  }
}

function countOf(context: CommandContext, name: string): number | undefined {
  const value = context.number(name);
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new GauntletError("invalid-argument", `--${name} is a whole number`);
  }
  return value;
}

const verify: Command = {
  path: ["journal", "verify"],
  summary: "Read every byte of a journal and check it.",
  detail:
    "Exits 0 when the chain, the versions, the seals, and the checkpoints hold, and 1 when anything does not.\nThe last checkpoint is in the --json output. Kept somewhere else and given back with --checkpoint, it shows a journal that was cut off or written anew since.",
  positionals: [DIR],
  flags: [
    PUBLIC_KEY,
    {
      name: "checkpoint",
      type: "string",
      value: "<file>",
      describe: "a checkpoint that was kept elsewhere, as JSON",
    },
    JSON_FLAG,
  ],
  examples: [
    "gauntlet journal verify ./journal --public-key journal.pub",
    "gauntlet journal verify ./journal --public-key journal.pub --checkpoint monday.json",
  ],
  async run(context) {
    const verifiers = [];
    for (const file of context.list("public-key")) {
      verifiers.push(createVerifier(await readText(context, file)));
    }
    const kept: Checkpoint[] = [];
    const file = context.string("checkpoint");
    if (file !== undefined) {
      const checkpoint = toCheckpoint(parseJson(await readText(context, file)));
      if (!checkpoint) {
        throw new GauntletError(
          "invalid-argument",
          `${file} does not hold a checkpoint`,
        );
      }
      kept.push(checkpoint);
    }
    const report = await verifyDirectory(nodeFs, dirOf(context), {
      verifiers,
      kept,
    });
    if (context.boolean("json")) {
      printJson(context, report);
      return report.ok ? EXIT.ok : EXIT.failed;
    }
    const { checkpoints, head, after } = report;
    const signed = checkpoints.signaturesChecked
      ? "signatures checked"
      : "signatures not checked: no --public-key";
    printRows(context, [
      ["journal", printable(report.journal ?? "unknown")],
      ["records", `${report.records}, in ${report.segments} segments`],
      ...(after.seq > 0
        ? [["archived", `up to record ${after.seq}, not read here`]]
        : []),
      ["head", `${head.seq} ${head.hash}`],
      [
        "checkpoints",
        checkpoints.last
          ? `${checkpoints.count}, the last at record ${checkpoints.last.seq}, ${signed}`
          : "none: a journal cut off at the end would look like this one",
      ],
    ]);
    for (const { seq, problem } of report.problems) {
      context.stdout(`problem at ${seq}: ${printable(problem)}\n`);
    }
    context.stdout(report.ok ? "ok\n" : "NOT OK\n");
    return report.ok ? EXIT.ok : EXIT.failed;
  },
};

const show: Command = {
  path: ["journal", "show"],
  summary: "Print records of a journal, oldest first.",
  positionals: [DIR],
  flags: [
    {
      name: "seq",
      type: "number",
      describe: "one record, with all of its fields",
    },
    { name: "stream", type: "string", describe: "records of this stream" },
    {
      name: "prefix",
      type: "string",
      describe: "streams that start with this",
    },
    { name: "type", type: "list", describe: "records of these types" },
    { name: "from", type: "number", describe: "the first seq to print" },
    {
      name: "limit",
      type: "number",
      describe: `how many records, ${DEFAULT_SHOWN} when left out`,
    },
    JSON_FLAG,
  ],
  examples: ["gauntlet journal show ./journal --stream run:42 --type step"],
  run: (context) =>
    withReader(context, async (journal) => {
      const seq = countOf(context, "seq");
      const stream = context.string("stream");
      const streamPrefix = context.string("prefix");
      const types = context.list("type");
      const from = seq ?? countOf(context, "from") ?? journal.firstSeq();
      const options: ReadOptions = {
        from,
        limit:
          seq === undefined ? (countOf(context, "limit") ?? DEFAULT_SHOWN) : 1,
        ...(stream === undefined ? {} : { stream }),
        ...(streamPrefix === undefined ? {} : { streamPrefix }),
        ...(types.length === 0 ? {} : { types }),
      };
      const records: JournalRecord[] = [];
      for await (const record of journal.read(options)) {
        if (seq === undefined || record.seq === seq) records.push(record);
      }
      if (context.boolean("json")) printJson(context, { records });
      else if (seq === undefined) printRows(context, records.map(recordRow));
      else {
        for (const record of records) {
          context.stdout(`${printableJson(JSON.stringify(record, null, 2))}\n`);
        }
      }
      if (records.length > 0) return EXIT.ok;
      context.stderr("no record matches\n");
      return EXIT.failed;
    }),
};

const tail: Command = {
  path: ["journal", "tail"],
  summary: "Print the last records of a journal.",
  positionals: [DIR],
  flags: [
    {
      name: "lines",
      type: "number",
      describe: `how many records, ${DEFAULT_TAIL} when left out`,
    },
    {
      name: "follow",
      type: "boolean",
      describe: "go on printing what a writer adds, until interrupted",
    },
    JSON_FLAG,
  ],
  run(context) {
    const isJson = context.boolean("json");
    const follow = context.boolean("follow");
    if (isJson && follow) {
      throw new GauntletError(
        "invalid-argument",
        "--json is one object, and --follow has no end. Use one of them",
      );
    }
    const lines = countOf(context, "lines") ?? DEFAULT_TAIL;
    return withReader(context, async (journal) => {
      const from = Math.max(journal.firstSeq(), journal.head().seq - lines + 1);
      const records: JournalRecord[] = [];
      for await (const record of journal.read({ from, limit: lines })) {
        records.push(record);
      }
      if (isJson) printJson(context, { head: journal.head(), records });
      else printRows(context, records.map(recordRow));
      if (!follow) return EXIT.ok;
      journal.subscribe((record) => {
        context.stdout(`${recordRow(record).join("  ")}\n`);
      });
      while (!context.signal.aborted) {
        await journal.refresh();
        try {
          await context.clock.sleep(FOLLOW_INTERVAL_MS, context.signal);
        } catch {
          break;
        }
      }
      return EXIT.ok;
    });
  },
};

const streams: Command = {
  path: ["journal", "streams"],
  summary: "List the streams of a journal and the version each is at.",
  positionals: [DIR],
  flags: [
    {
      name: "prefix",
      type: "string",
      describe: "streams that start with this",
    },
    JSON_FLAG,
  ],
  run: (context) =>
    withReader(context, async (journal) => {
      const list = journal
        .streams(context.string("prefix"))
        .map((stream) => ({ stream, version: journal.version(stream) }));
      if (context.boolean("json")) printJson(context, { streams: list });
      else {
        printRows(
          context,
          list.map((item) => [String(item.version), printable(item.stream)]),
        );
      }
      return EXIT.ok;
    }),
};

const exportBundle: Command = {
  path: ["journal", "export"],
  summary: "Write one stream as a signed bundle that others can check offline.",
  positionals: [DIR],
  flags: [
    {
      name: "stream",
      type: "string",
      describe: "the stream to export",
      required: true,
    },
    {
      name: "key",
      type: "string",
      value: "<file>",
      describe: "private key in PEM form",
      required: true,
    },
    {
      name: "out",
      type: "string",
      value: "<file>",
      describe: "a new file for the bundle, stdout when left out",
    },
    PUBLIC_KEY,
    TRUST_ANCHOR,
    JSON_FLAG,
  ],
  examples: [
    "gauntlet journal export ./journal --stream run:42 --key journal.key --out run-42.json",
  ],
  async run(context) {
    const keys = await keysOf(context);
    return withReader(
      context,
      async (journal) => {
        const stream = context.string("stream") as string;
        const bundle = await journal.exportStream(stream);
        const out = context.string("out");
        if (out === undefined) {
          printJson(context, bundle);
          return EXIT.ok;
        }
        await writeNew(context, out, `${JSON.stringify(bundle)}\n`, 0o600);
        const { first, last, head } = bundle.statement;
        if (context.boolean("json")) {
          printJson(context, { out, statement: bundle.statement });
        } else {
          context.stdout(
            `${printable(stream)} versions ${first} to ${last}, as of record ${head.seq}, written to ${out}\n`,
          );
        }
        return EXIT.ok;
      },
      keys,
    );
  },
};

const verifyBundleCommand: Command = {
  path: ["journal", "verify-bundle"],
  summary: "Check a bundle against a public key. Needs no journal.",
  positionals: [{ name: "file", describe: "the bundle", required: true }],
  flags: [
    {
      ...PUBLIC_KEY,
      type: "string",
      describe: "public key in PEM form",
      required: true,
    },
    JSON_FLAG,
  ],
  async run(context) {
    const verifier = createVerifier(
      await readText(context, context.string("public-key") as string),
    );
    const text = await readText(context, context.positionals[0] as string);
    let bundle: unknown;
    try {
      bundle = parseJson(text);
    } catch (error) {
      bundle = undefined;
      context.stderr(`the bundle is not JSON: ${messageOf(error)}\n`);
    }
    const report = verifyBundle(bundle, verifier);
    const { statement, problems, ok } = report;
    if (context.boolean("json")) printJson(context, report);
    else {
      if (statement) {
        printRows(context, [
          ["journal", printable(statement.journal)],
          ["stream", printable(statement.stream)],
          ["versions", `${statement.first} to ${statement.last}`],
          [
            "as of",
            `record ${statement.head.seq}, signed ${timeOf(statement.ts)}`,
          ],
        ]);
      }
      for (const problem of problems) {
        context.stdout(`problem: ${printable(problem)}\n`);
      }
      context.stdout(ok ? "ok\n" : "NOT OK\n");
    }
    return ok ? EXIT.ok : EXIT.failed;
  },
};

const keygen: Command = {
  path: ["journal", "keygen"],
  summary: "Make an ed25519 key pair for checkpoints and bundles.",
  detail:
    "Writes <out>.key, readable by its owner only, and <out>.pub. Neither replaces a file that is there.\nWhoever has the .key file can sign a journal with any content. Keep it away from the machine that has the journal if you can.",
  flags: [
    {
      name: "out",
      type: "string",
      value: "<path>",
      describe: "path of both files, without the extension",
      required: true,
    },
    JSON_FLAG,
  ],
  async run(context) {
    const out = context.string("out") as string;
    const { privateKey, publicKey } = generateKeys();
    await writeNew(context, `${out}.key`, privateKey, 0o600);
    await writeNew(context, `${out}.pub`, publicKey, 0o644);
    const { keyId } = createVerifier(publicKey);
    if (context.boolean("json")) {
      printJson(context, {
        privateKey: `${out}.key`,
        publicKey: `${out}.pub`,
        keyId,
      });
    } else {
      printRows(context, [
        ["private key", `${out}.key`],
        ["public key", `${out}.pub`],
        ["key id", keyId],
      ]);
    }
    return EXIT.ok;
  },
};

const archive: Command = {
  path: ["journal", "archive"],
  summary: "Move old segments of a journal to another directory.",
  detail:
    "Only whole, sealed segments move. They are copied, read back, and only then removed here. An anchor takes their place, so the rest still verifies, and the archive verifies on its own.",
  positionals: [DIR],
  flags: [
    {
      name: "to",
      type: "string",
      value: "<dir>",
      describe: "a new directory for this archive",
      required: true,
    },
    {
      name: "through",
      type: "number",
      value: "<seq>",
      describe: "move segments that end at this record or before",
    },
    {
      name: "seal",
      type: "boolean",
      describe: "seal the last segment first, so that it can move too",
    },
    {
      name: "key",
      type: "string",
      value: "<file>",
      describe: "private key to sign the anchor with",
    },
    PUBLIC_KEY,
    TRUST_ANCHOR,
    JSON_FLAG,
  ],
  examples: [
    "gauntlet journal archive ./journal --to ./archive/2026-07 --through 120000 --key journal.key",
  ],
  async run(context) {
    const through = countOf(context, "through");
    // Opening for writing makes a journal where there is none, and that is
    // not what a mistyped path should do.
    await withReader(context, async () => EXIT.ok);
    const journal = await openFileJournal(dirOf(context), {
      clock: context.clock,
      ...(await keysOf(context)),
    });
    try {
      if (context.boolean("seal")) await journal.seal();
      const report = await journal.archive({
        to: path.resolve(context.cwd, context.string("to") as string),
        ...(through === undefined ? {} : { through }),
      });
      if (context.boolean("json")) printJson(context, report);
      else if (report.segments.length === 0) {
        context.stdout("no sealed segment to move\n");
      } else {
        context.stdout(
          `${report.segments.length} segments, ${report.bytes} bytes, moved to ${report.to}\nthe journal goes on after record ${report.after.seq}\n`,
        );
      }
      return EXIT.ok;
    } finally {
      await journal.close();
    }
  },
};

async function writeNew(
  context: CommandContext,
  file: string,
  text: string,
  mode: number,
): Promise<void> {
  try {
    await writeFile(path.resolve(context.cwd, file), text, {
      flag: "wx",
      mode,
    });
  } catch (error) {
    throw new GauntletError(
      "invalid-argument",
      hasCode(error, "EEXIST")
        ? `${file} is there already, and is not replaced`
        : `cannot write ${file}: ${messageOf(error)}`,
    );
  }
}

export const commands: readonly Command[] = [
  verify,
  show,
  tail,
  streams,
  exportBundle,
  verifyBundleCommand,
  keygen,
  archive,
];
