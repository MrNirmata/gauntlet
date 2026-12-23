import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { Clock } from "../../src/base/clock.ts";
import { GauntletError } from "../../src/base/errors.ts";
import type { Journal } from "../../src/journal/index.ts";
import {
  type Agent,
  agentTool,
  createRuntime,
  type RunSnapshot,
  type RunState,
  type Tool,
} from "../../src/runtime/index.ts";
import { allow, byStep, calls, makeTool, NO_LIMITS, ok } from "./support.ts";

export class Crash extends Error {}

// Counts every place where a process can die and dies at one of them. After
// that nothing gets through: whatever the old process still tries fails.
export class Fuse {
  points = 0;
  dead = false;
  readonly names: string[] = [];
  readonly #at: number;

  constructor(at: number) {
    this.#at = at;
  }

  // The end of the process. A test in one process throws instead.
  protected die(name: string): never {
    throw new Crash(name);
  }

  pass(name: string): void {
    if (this.dead) throw new Crash("the process is gone");
    this.points += 1;
    this.names.push(name);
    if (this.points === this.#at) {
      this.dead = true;
      this.die(name);
    }
  }
}

export function fused(journal: Journal, fuse: Fuse): Journal {
  return {
    append: async (records, options) => {
      const what = records.map((record) => record.type).join("+");
      fuse.pass(`before ${what}`);
      const written = await journal.append(records, options);
      fuse.pass(`after ${what}`);
      return written;
    },
    read: (options) => journal.read(options),
    version: (stream) => journal.version(stream),
    streams: (prefix) => journal.streams(prefix),
    head: () => journal.head(),
    subscribe: (listener) => journal.subscribe(listener),
    verify: () => journal.verify(),
    close: () => journal.close(),
  };
}

// The world outside the process. It survives.
export class Outside {
  // How often each call reached the service, and how often it did something.
  readonly requests: string[] = [];
  readonly effects = new Map<string, number>();

  act(key: string): void {
    this.effects.set(key, (this.effects.get(key) ?? 0) + 1);
  }
}

// The same in a file, for processes that are really killed.
export class OutsideFile extends Outside {
  readonly #file: string;

  constructor(file: string) {
    super();
    this.#file = file;
    if (!existsSync(file)) return;
    for (const key of readFileSync(file, "utf8").split("\n")) {
      if (key !== "") super.act(key);
    }
  }

  override act(key: string): void {
    appendFileSync(this.#file, `${key}\n`);
    super.act(key);
  }
}

function sideEffects(outside: Outside, fuse: Fuse): Tool[] {
  const send = (name: string, key: string, once: boolean) => {
    outside.requests.push(key);
    fuse.pass(`${name}: before the effect`);
    if (!once || !outside.effects.has(key)) outside.act(key);
    fuse.pass(`${name}: after the effect`);
    return ok(`${name} did it`);
  };
  return [
    makeTool("look", (args) => {
      fuse.pass("look");
      return ok(`saw ${String(args.what)}`);
    }),
    // The service on the other side knows the key.
    makeTool(
      "charge",
      (_, { idempotencyKey }) => send("charge", idempotencyKey, true),
      { effect: "spend", inDoubt: "retry" },
    ),
    makeTool(
      "publish",
      (_, { idempotencyKey }) => send("publish", idempotencyKey, false),
      {
        effect: "write",
        inDoubt: "reconcile",
        reconcile: async (_, { idempotencyKey }) => {
          fuse.pass("publish: asked");
          return outside.effects.has(idempotencyKey)
            ? ok("publish did it")
            : undefined;
        },
      },
    ),
    makeTool(
      "mail",
      (_, { idempotencyKey }) => send("mail", idempotencyKey, false),
      { effect: "destructive", inDoubt: "halt" },
    ),
  ];
}

const usage = { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 };

export function crashAgent(outside: Outside, fuse: Fuse): Agent {
  const tools = sideEffects(outside, fuse);
  const child = agentTool({
    name: "delegate",
    description: "asks another agent",
    agent: {
      name: "helper",
      model: byStep([
        { ...calls({ name: "charge", args: {} }), usage },
        { ...calls({ name: "mail", args: {} }), usage },
        { text: "helped", usage },
      ]),
      tools: tools.slice(1),
      limits: NO_LIMITS,
    },
  });
  return {
    name: "crasher",
    system: "s",
    model: byStep([
      {
        ...calls(
          { name: "look", args: { what: "a" } },
          { name: "look", args: { what: "b" } },
          { name: "charge", args: { n: 1 } },
          { name: "nothing", args: {} },
        ),
        usage,
      },
      { ...calls({ name: "mail", args: { to: "x" } }), usage },
      {
        ...calls(
          { name: "publish", args: { n: 2 } },
          { name: "charge", args: "{broken" },
          { name: "delegate", args: { task: "help" } },
        ),
        usage,
      },
      { text: "all done", usage },
    ]),
    tools: [...tools, child],
    limits: NO_LIMITS,
    // One call of the run needs a person.
    authorize: ({ tool, args }) =>
      tool === "mail" && args.to === "x" ? allow({ effect: "ask" }) : allow(),
  };
}

export type Life = { readonly fuse: Fuse; readonly journal: Journal };

// One process: it finds the run where it is, drives it, and answers for the
// person whenever the run waits. The person looks at the world and says what
// is true.
export async function live(
  life: Life,
  clock: Clock,
  outside: Outside,
): Promise<RunSnapshot> {
  const journal = fused(life.journal, life.fuse);
  const runtime = createRuntime({
    journal,
    clock,
    abandonedSeq: life.journal.head().seq,
  });
  const agent = crashAgent(outside, life.fuse);
  await runtime.start(agent, "go", { runId: "r" });
  for (let round = 0; round < 50; round += 1) {
    const { run } = await runtime.drive(agent, "r");
    if (run.status !== "waiting") return run;
    for (const id of runtime.list()) {
      await answer(runtime, await runtime.state(id), outside);
    }
  }
  throw new GauntletError("internal", "the run waits for ever");
}

async function answer(
  runtime: ReturnType<typeof createRuntime>,
  state: RunState,
  outside: Outside,
): Promise<void> {
  for (const call of state.calls) {
    if (call.phase === "asked" && call.approval) {
      await runtime.answerApproval(state.runId, {
        approval: call.approval.id,
        verdict: "approve",
        by: "ana",
      });
    } else if (call.phase === "doubt" && call.doubt?.handling === "halt") {
      const happened = outside.effects.has(`${state.runId}:${call.id}`);
      await runtime.answerDoubt(state.runId, {
        call: call.id,
        verdict: happened ? "happened" : "not-happened",
        by: "ana",
        ...(happened ? { text: `${call.part.name} did it` } : {}),
      });
    }
  }
}
