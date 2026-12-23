import { existsSync } from "node:fs";
import path from "node:path";
import {
  type Command,
  type CommandContext,
  EXIT,
  type Flag,
  type Positional,
} from "../base/command.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import { createLogger } from "../base/log.ts";
import { Prng } from "../base/prng.ts";
import {
  type FileJournal,
  type JournalRecord,
  openFileJournal,
} from "../journal/index.ts";
import { STREAMS } from "../journal/types.ts";
import { printable, printableJson } from "../text.ts";
import type { Agent } from "./agent.ts";
import { loadAgent } from "./definition.ts";
import { handle, Inbox, type Request } from "./inbox.ts";
import { Queue } from "./queue.ts";
import {
  describe,
  type Folded,
  foldRun,
  lasting,
  money,
  timelineText,
  toJson,
  transcriptText,
} from "./render.ts";
import { runStream, toEntry } from "./run-log.ts";
import { createRuntime, type Runtime } from "./runtime.ts";
import { snapshotOf } from "./state.ts";
import type { RunSnapshot } from "./types.ts";
import { Worker } from "./worker.ts";

const DEFAULT_STATE = ".gauntlet/agent";

const JSON_FLAG: Flag = {
  name: "json",
  type: "boolean",
  describe: "print one JSON object",
};
const STATE: Flag = {
  name: "state",
  type: "string",
  value: "<dir>",
  describe: `where the runs are kept, ${DEFAULT_STATE} when left out`,
};
const BY: Flag = {
  name: "by",
  type: "string",
  value: "<name>",
  describe: "who says so, the user of this machine when left out",
};
const PRINCIPAL: Flag = {
  name: "principal",
  type: "string",
  value: "<name>",
  describe: "who the run works for, which a policy can ask about",
};
const FILE: Positional = {
  name: "file",
  describe: "the definition of the agent",
  required: true,
};
const RUN: Positional = {
  name: "run",
  describe: "the id of the run",
  required: true,
};

type Desk = {
  readonly journal: FileJournal;
  readonly runtime: Runtime;
  readonly queue: Queue;
};

function stateOf(context: CommandContext): string {
  return path.resolve(context.cwd, context.string("state") ?? DEFAULT_STATE);
}

function inboxOf(context: CommandContext): Inbox {
  return new Inbox(path.join(stateOf(context), "inbox"), context.clock);
}

function nameOf(context: CommandContext): string {
  const { USER, LOGNAME } = context.env;
  const by = context.string("by") ?? USER ?? LOGNAME;
  if (by) return by;
  throw new GauntletError("invalid-argument", "--by says who answers");
}

function loggerOf(context: CommandContext) {
  return createLogger({
    level: "warn",
    clock: context.clock,
    write: (text) => context.stderr(`${text}\n`),
  });
}

// Opens the journal for writing, and does the work. No other process can do
// so at the same time.
async function withDesk<T>(
  context: CommandContext,
  work: (desk: Desk) => Promise<T>,
): Promise<T> {
  const { clock } = context;
  const logger = loggerOf(context);
  const dir = path.join(stateOf(context), "journal");
  const journal = await openFileJournal(dir, { clock, logger });
  try {
    const runtime = createRuntime({
      journal,
      clock,
      logger,
      // Whoever held a lease up to here had the journal, and is gone.
      abandonedSeq: journal.head().seq,
    });
    const queue = await Queue.open(journal, clock);
    return await work({ journal, runtime, queue });
  } finally {
    await journal.close();
  }
}

// The same while requests of other processes are answered.
function withOffice<T>(
  context: CommandContext,
  work: (desk: Desk) => Promise<T>,
): Promise<T> {
  return withDesk(context, async (desk) => {
    const over = new AbortController();
    const serving = inboxOf(context).serve(desk, over.signal);
    // A broken inbox is told at once and not at the end of the work.
    serving.catch(() => {});
    try {
      return await Promise.race([
        work(desk),
        serving.then(() => new Promise<never>(() => {})),
      ]);
    } finally {
      over.abort();
      await serving;
    }
  });
}

async function tell(context: CommandContext, request: Request) {
  if (!existsSync(path.join(stateOf(context), "journal"))) {
    throw noState(context);
  }
  let said: string;
  try {
    said = await withDesk(context, (desk) => handle(desk, request));
  } catch (error) {
    const isTaken =
      isGauntletError(error, "conflict") && /taken|lock/.test(error.message);
    if (!isTaken) throw error;
    said = await inboxOf(context).ask(request);
  }
  print(context, { done: said }, `${printable(said)}\n`);
  return EXIT.ok;
}

function print(context: CommandContext, json: unknown, text: string): void {
  context.stdout(
    context.boolean("json") ? `${printableJson(JSON.stringify(json))}\n` : text,
  );
}

function noState(context: CommandContext): GauntletError {
  return new GauntletError(
    "not-found",
    `there are no runs in ${stateOf(context)}`,
  );
}

async function withReader<T>(
  context: CommandContext,
  work: (journal: FileJournal) => Promise<T>,
): Promise<T> {
  const dir = path.join(stateOf(context), "journal");
  if (!existsSync(dir)) throw noState(context);
  const journal = await openFileJournal(dir, {
    clock: context.clock,
    logger: loggerOf(context),
    readOnly: true,
  });
  try {
    return await work(journal);
  } finally {
    await journal.close();
  }
}

async function fold(
  journal: FileJournal,
  runId: string,
): Promise<Folded | undefined> {
  const records: JournalRecord[] = [];
  for await (const record of journal.read({ stream: runStream(runId) })) {
    records.push(record);
  }
  return foldRun(records);
}

function agentFrom(context: CommandContext, file: string) {
  return loadAgent(path.resolve(context.cwd, file), {
    env: context.env,
    fetch: globalThis.fetch,
    clock: context.clock,
    // Only spreads out retries.
    prng: new Prng(context.clock.now()),
    stateDir: stateOf(context),
  });
}

// What happens goes to stderr as it happens, and the answer to stdout.
function follow(context: CommandContext, { journal }: Desk): () => void {
  if (context.boolean("json")) return () => {};
  return journal.subscribe((record) => {
    if (!record.stream.startsWith(STREAMS.run)) return;
    if (record.type.startsWith("lease.")) return;
    const runId = printable(record.stream.slice(STREAMS.run.length));
    context.stderr(`${runId}  ${describe(toEntry(record).event)}\n`);
  });
}

function report(context: CommandContext, run: RunSnapshot): number {
  const { runId, status, stop, detail, output } = run;
  const why = [stop, detail].filter(Boolean).join(": ");
  const next = {
    waiting: `\ngauntlet agent show ${runId} says what it waits for`,
    queued: `\ngauntlet agent resume <file> ${runId} goes on`,
  }[status as string];
  print(
    context,
    { ...run, costUsd: run.costUsd ?? null },
    status === "completed"
      ? `${printable(output ?? "").replaceAll("\\u000a", "\n")}\n`
      : `run ${runId} is ${status}${why ? `, ${printable(why)}` : ""}${next ?? ""}\n`,
  );
  return status === "completed" ? EXIT.ok : EXIT.failed;
}

const run: Command = {
  path: ["agent", "run"],
  summary: "run an agent on a task until it ends or waits for a person",
  detail:
    "Ctrl-C leaves the run where it is, and resume goes on from there. The exit code is 0 when the run completed and 1 when it failed, waits, or was left.",
  positionals: [FILE, { name: "task", describe: "what to do", required: true }],
  flags: [
    {
      name: "id",
      type: "string",
      value: "<run>",
      describe: "the id of the run. A run with this id is not started twice",
    },
    PRINCIPAL,
    STATE,
    JSON_FLAG,
  ],
  examples: ['gauntlet agent run agent.json "Fix the failing test"'],
  async run(context) {
    const [file = "", task = ""] = context.positionals;
    const agent = await agentFrom(context, file);
    const runId = context.string("id");
    const principal = context.string("principal");
    return withOffice(context, async (desk) => {
      const silence = follow(context, desk);
      try {
        const done = await desk.runtime.run(agent, task, {
          ...(runId === undefined ? {} : { runId }),
          ...(principal === undefined ? {} : { principal }),
          stop: context.signal,
        });
        return report(context, done);
      } finally {
        silence();
      }
    });
  },
};

const resume: Command = {
  path: ["agent", "resume"],
  summary: "go on with a run that was left, or that has its answer",
  positionals: [FILE, RUN],
  flags: [STATE, JSON_FLAG],
  async run(context) {
    const [file = "", runId = ""] = context.positionals;
    const agent = await agentFrom(context, file);
    return withOffice(context, async (desk) => {
      const silence = follow(context, desk);
      try {
        const signals = { stop: context.signal };
        const { run } = await desk.runtime.drive(agent, runId, signals);
        return report(context, run);
      } finally {
        silence();
      }
    });
  },
};

const list: Command = {
  path: ["agent", "list"],
  summary: "list the runs, the newest last",
  flags: [STATE, JSON_FLAG],
  run: (context) =>
    withReader(context, async (journal) => {
      const runs: RunSnapshot[] = [];
      for (const stream of journal.streams(STREAMS.run)) {
        const folded = await fold(journal, stream.slice(STREAMS.run.length));
        if (folded) runs.push(snapshotOf(folded.state));
      }
      runs.sort((a, b) => a.startedAt - b.startedAt);
      const rows = runs.map((item) => [
        item.runId,
        printable(item.spec.agent),
        item.stop && item.status !== "completed"
          ? `${item.status}, ${item.stop}`
          : item.status,
        new Date(item.startedAt).toISOString(),
        item.endedAt === undefined
          ? "-"
          : lasting(item.endedAt - item.startedAt),
        money(item.costUsd),
      ]);
      print(
        context,
        {
          runs: runs.map(({ messages: _, ...rest }) => ({
            ...rest,
            costUsd: rest.costUsd ?? null,
          })),
        },
        table([["RUN", "AGENT", "STATUS", "STARTED", "TOOK", "COST"], ...rows]),
      );
      return EXIT.ok;
    }),
};

function table(rows: readonly (readonly string[])[]): string {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column] ?? 0))
        .join("  ")
        .trimEnd()
        .concat("\n"),
    )
    .join("");
}

function reading(
  name: string,
  summary: string,
  text: (folded: Folded) => string,
): Command {
  return {
    path: ["agent", name],
    summary,
    positionals: [RUN],
    flags: [STATE, JSON_FLAG],
    run: (context) =>
      withReader(context, async (journal) => {
        const [runId = ""] = context.positionals;
        const folded = await fold(journal, runId);
        if (!folded) {
          throw new GauntletError("not-found", `there is no run ${runId}`);
        }
        print(context, toJson(folded), text(folded));
        return EXIT.ok;
      }),
  };
}

function answering(verdict: "approve" | "deny", summary: string): Command {
  return {
    path: ["agent", verdict],
    summary,
    positionals: [
      RUN,
      {
        name: "approval",
        describe: "the id of the approval, from show",
        required: true,
      },
    ],
    flags: [
      BY,
      {
        name: "note",
        type: "string",
        value: "<text>",
        describe: "a reason. The model reads it when the answer is no",
      },
      STATE,
      JSON_FLAG,
    ],
    run(context) {
      const [runId = "", approval = ""] = context.positionals;
      const note = context.string("note");
      return tell(context, {
        type: "approval",
        runId,
        approval,
        verdict,
        by: nameOf(context),
        ...(note === undefined ? {} : { note }),
      });
    },
  };
}

const settle: Command = {
  path: ["agent", "settle"],
  summary: "say whether a call in doubt took effect",
  detail:
    "A call that was cut off may have happened. After not-happened it is made again. After happened it is not, and the model reads the text as its result.",
  positionals: [
    RUN,
    { name: "call", describe: "the call, such as 3.1", required: true },
  ],
  flags: [
    {
      name: "verdict",
      type: "string",
      choices: ["happened", "not-happened"],
      required: true,
      describe: "what you found out",
    },
    {
      name: "text",
      type: "string",
      value: "<text>",
      describe: "the result, when it happened",
    },
    BY,
    STATE,
    JSON_FLAG,
  ],
  run(context) {
    const [runId = "", call = ""] = context.positionals;
    const text = context.string("text");
    return tell(context, {
      type: "doubt",
      runId,
      call,
      verdict:
        context.string("verdict") === "happened" ? "happened" : "not-happened",
      by: nameOf(context),
      ...(text === undefined ? {} : { text }),
    });
  },
};

const cancel: Command = {
  path: ["agent", "cancel"],
  summary: "end a run",
  positionals: [RUN],
  flags: [
    BY,
    {
      name: "reason",
      type: "string",
      value: "<text>",
      describe: "goes on record with the cancellation",
    },
    STATE,
    JSON_FLAG,
  ],
  run(context) {
    const [runId = ""] = context.positionals;
    const reason = context.string("reason");
    return tell(context, {
      type: "cancel",
      runId,
      by: nameOf(context),
      ...(reason === undefined ? {} : { reason }),
    });
  },
};

const add: Command = {
  path: ["agent", "add"],
  summary: "put work in the queue of the worker",
  positionals: [
    { name: "agent", describe: "the name of the agent", required: true },
    { name: "task", describe: "what to do", required: true },
  ],
  flags: [
    {
      name: "key",
      type: "string",
      value: "<text>",
      describe: "work with the same key is added once",
    },
    {
      name: "priority",
      type: "number",
      describe: "a whole number, 0 when left out. Higher goes first",
    },
    PRINCIPAL,
    STATE,
    JSON_FLAG,
  ],
  async run(context) {
    const [agent = "", input = ""] = context.positionals;
    const priority = context.number("priority") ?? 0;
    if (!Number.isSafeInteger(priority)) {
      throw new GauntletError(
        "invalid-argument",
        "--priority is a whole number",
      );
    }
    const key = context.string("key");
    const request: Request = {
      type: "add",
      agent,
      input,
      principal: context.string("principal") ?? "local",
      priority,
      ...(key === undefined ? {} : { key }),
    };
    return tell(context, request);
  },
};

const worker: Command = {
  path: ["agent", "worker"],
  summary: "do the work in the queue",
  detail:
    "Ctrl-C takes nothing new, gives the runs 30 seconds to get to a point where they can be left, and then stops them.",
  positionals: [{ ...FILE, rest: true }],
  flags: [
    {
      name: "concurrency",
      type: "number",
      describe: "runs at once, 4 when left out",
    },
    {
      name: "per-principal",
      type: "number",
      describe: "runs at once for one principal",
    },
    {
      name: "until-idle",
      type: "boolean",
      describe: "stop when there is nothing left to do",
    },
    STATE,
    JSON_FLAG,
  ],
  async run(context) {
    const agents: Agent[] = [];
    for (const file of context.positionals) {
      agents.push(await agentFrom(context, file));
    }
    const concurrency = context.number("concurrency");
    const perPrincipal = context.number("per-principal");
    return withOffice(context, async (desk) => {
      const silence = follow(context, desk);
      const own = new Worker({
        ...desk,
        clock: context.clock,
        logger: loggerOf(context),
        agents,
        ...(concurrency === undefined ? {} : { concurrency }),
        ...(perPrincipal === undefined ? {} : { perPrincipal }),
      });
      const stop = (): void => void own.stop().catch(() => {});
      context.signal.addEventListener("abort", stop, { once: true });
      try {
        await own.run({ untilIdle: context.boolean("until-idle") });
      } finally {
        silence();
        context.signal.removeEventListener("abort", stop);
      }
      const dead = await desk.queue.dead();
      const left = desk.queue.items();
      print(
        context,
        { left: left.length, dead },
        [
          `${left.length} left in the queue, ${dead.length} given up`,
          ...dead.map(({ id, why }) => `${id}  ${printable(why)}`),
        ]
          .join("\n")
          .concat("\n"),
      );
      return dead.length === 0 ? EXIT.ok : EXIT.failed;
    });
  },
};

export const commands: readonly Command[] = [
  run,
  resume,
  list,
  reading(
    "show",
    "print what a run said and did, and what it waits for",
    transcriptText,
  ),
  reading(
    "replay",
    "make the state of a run again from its records and print each of them",
    timelineText,
  ),
  answering("approve", "say yes to a call that waits for a person"),
  answering("deny", "say no to a call that waits for a person"),
  settle,
  cancel,
  add,
  worker,
];
