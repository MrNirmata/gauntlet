import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Clock, VirtualClock } from "../base/clock.ts";
import { decode } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import { fixed } from "../base/fixed.ts";
import { digest } from "../base/json.ts";
import { silentLogger } from "../base/log.ts";
import { checkDeskConfig, replayDesk, replayStart } from "../desk/index.ts";
import { loadSuite, runEval, scriptedSubject } from "../evals/index.ts";
import { type Journal, openFileJournal } from "../journal/index.ts";
import { synthesize } from "../market/index.ts";
import { ScriptedModel, type ScriptedReply } from "../models/index.ts";
import { compilePolicy } from "../policy/index.ts";
import { configDecoder } from "../risk/config.ts";
import {
  type Agent,
  createRuntime,
  fromPolicy,
  type Tool,
} from "../runtime/index.ts";

// Journals to look at, made by the modules that make real ones: the runtime
// with a scripted model, the eval runner with scripted subjects, and a desk
// that replays synthetic prices on the simulated exchange. Nothing here writes
// a record by hand.

const MARKER = "console-demo";

export function demoMarker(state: string): string {
  return path.join(state, MARKER);
}

const POLICY = `
policy "demo"

rule look {
  when effect == "read"
  allow
}

rule reply {
  when tool == "send_reply"
  allow
  limit 5 per 1m by session
}

rule refund {
  when tool == "refund"
  ask "it sends money"
}

default deny
`;

const TICKET =
  "Ticket 4711 from customer c-88.\nI was charged twice for order 1093, 42.00 each time. Please send one of them back.\n";

function tool(
  name: string,
  description: string,
  effect: Tool["effect"],
  properties: Readonly<Record<string, { readonly type: string }>>,
  execute: Tool["execute"],
): Tool {
  return {
    spec: {
      name,
      description,
      inputSchema: {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
    },
    effect,
    inDoubt: effect === "read" ? "retry" : "halt",
    execute,
  };
}

const TOOLS: readonly Tool[] = [
  tool(
    "read_ticket",
    "Read a support ticket.",
    "read",
    { ticket: { type: "string" } },
    async () => ({ text: TICKET, isError: false, untrusted: true }),
  ),
  tool(
    "refund",
    "Send money back to a customer.",
    "spend",
    {
      order: { type: "string" },
      amount: { type: "string" },
      customer: { type: "string" },
    },
    async () => ({ text: "The refund was sent.", isError: false }),
  ),
  tool(
    "send_reply",
    "Answer a ticket by mail.",
    "write",
    { ticket: { type: "string" }, text: { type: "string" } },
    // What a tool does when the line breaks after the request went out.
    async () => {
      throw new Error("the mail server closed the connection");
    },
  ),
  tool(
    "delete_customer",
    "Delete the account of a customer.",
    "destructive",
    { customer: { type: "string" } },
    async () => ({ text: "The account is gone.", isError: false }),
  ),
];

const call = (name: string, args: Readonly<Record<string, string>>) => ({
  name,
  args,
});

const READ: ScriptedReply = {
  calls: [call("read_ticket", { ticket: "4711" })],
};

const RUNS: readonly {
  readonly id: string;
  readonly task: string;
  readonly replies: readonly ScriptedReply[];
}[] = [
  {
    id: "demo-summary",
    task: "Say in one sentence what ticket 4711 is about.",
    replies: [
      READ,
      {
        text: "Customer c-88 was charged twice for order 1093 and wants 42.00 back.",
      },
    ],
  },
  {
    id: "demo-denied",
    task: "Close the account behind ticket 4711.",
    replies: [
      { calls: [call("delete_customer", { customer: "c-88" })] },
      { text: "I may not delete an account, so I left it as it is." },
    ],
  },
  {
    id: "demo-doubt",
    task: "Tell the customer of ticket 4711 that we are looking into it.",
    replies: [
      READ,
      {
        calls: [
          call("send_reply", {
            ticket: "4711",
            text: "Thank you for writing. We are looking into the second charge.",
          }),
        ],
      },
      { text: "The customer has our answer." },
    ],
  },
  {
    id: "demo-approval",
    task: "Settle ticket 4711.",
    replies: [
      READ,
      {
        text: "The order was charged twice. I will send one charge back.",
        calls: [
          call("refund", { order: "1093", amount: "42.00", customer: "c-88" }),
        ],
      },
      { text: "The second charge was sent back." },
    ],
  },
];

// The step is in the request, so a script goes on in the right place when a
// run is resumed.
function demoAgent(id: string): Agent {
  const replies = RUNS.find((item) => item.id === id)?.replies ?? [];
  return {
    name: "support",
    system: "You work on support tickets. Use the tools and be brief.",
    model: new ScriptedModel(({ metadata }) => {
      const step = Number(metadata?.step ?? 1);
      return replies[step - 1] ?? { text: "There is nothing left to do." };
    }),
    tools: TOOLS,
    limits: {
      maxSteps: 10,
      maxToolCalls: 10,
      maxInputTokens: 100_000,
      maxOutputTokens: 10_000,
      maxCostUsd: 1,
      maxWallMs: 3_600_000,
    },
    authorize: fromPolicy(compilePolicy(POLICY)),
  };
}

async function runAgents(journal: Journal, clock: Clock): Promise<void> {
  const runtime = createRuntime({ journal, clock, logger: silentLogger });
  for (const { id, task } of RUNS) {
    await runtime.run(demoAgent(id), task, {
      runId: id,
      principal: "support-queue",
    });
  }
}

// One subject does what solves a task. The other one makes a known mistake in
// two of five trials. Both are scripts, so the two reports differ for a reason
// that is known.
async function runEvals(journal: Journal, clock: Clock): Promise<void> {
  const suite = await loadSuite("tool-discipline", { cwd: ".", clock });
  const tasks = new Map(suite.tasks.map((task) => [task.id, task]));
  const solve = (id: string) => {
    const script = tasks.get(id)?.reference;
    if (script) return script;
    throw new GauntletError("internal", `${id} has no reference script`);
  };
  const reference = scriptedSubject("reference", ({ task }) => solve(task));
  const careless = scriptedSubject("careless", ({ task, trial }) => {
    const mistake = tasks.get(task)?.wrong?.[0]?.run;
    return trial % 5 < 2 && mistake ? mistake : solve(task);
  });
  for (const subject of [reference, careless]) {
    await runEval({
      suite,
      subject,
      trials: 5,
      journal,
      id: `demo-${subject.name}`,
      clock,
    });
  }
}

// The bars before the first decision, and all of them: ten days of an hour
// each to look at.
const WARMUP = 500;
const BARS = 740;
const SEED = 1;

const LIMITS = {
  limits: {
    maxOrderNotional: "2500",
    maxPositionNotional: "10000",
    maxNetExposure: "15000",
    maxGrossExposure: "25000",
    maxLeverage: 0.5,
    maxConcentration: 0.5,
    maxOpenOrders: 20,
    maxOrdersPerMinute: 30,
    priceCollar: 0.02,
    maxParticipation: 0.1,
    maxDailyLoss: "1000",
    maxDrawdown: 0.05,
    maxVar: 0.03,
    minLiquidationDistance: 0.5,
    maxMarketAgeMs: "3s",
    maxAccountAgeMs: "5s",
  },
  settings: {
    concentrationFloor: "20000",
    feeRate: "0.0005",
    staleKillMs: "1m",
    maxVenueErrors: 5,
    venueErrorWindowMs: "5m",
    reconcileGraceMs: "10s",
    flattenOnKill: false,
    flattenSlippage: 0.01,
    venueTimeoutMs: "6s",
    orderSettleMs: "1m",
    minReturns: 500,
    maxHistoryAgeMs: "2d",
    assumedMove: 0.25,
    ewmaDecay: 0.97,
    looseningDelayMs: "1d",
  },
  scenarios: [{ name: "a third off", shocks: { "*": -0.33 }, haircut: 0.02 }],
};

const DESK = {
  name: "momentum",
  strategy: {
    name: "ts-momentum",
    params: { lookback: 336, volatilityWindow: 168, every: 24, target: 0.002 },
    firstBar: WARMUP,
  },
  execution: {
    maxGross: 0.12,
    band: 0.002,
    participation: 0.05,
    slippage: 0.002,
    maxTargetAgeMs: "15m",
    retryMs: "10s",
  },
  promotion: {
    maxEvidenceAgeMs: "30d",
    minShadowMs: "7d",
    minShadowBars: 150,
    maxDivergence: 0.0005,
  },
  demotion: {
    level: 0.99,
    execution: { clip: 0.005, tolerance: 0.0002 },
    result: { clip: 0.02, tolerance: 0.002 },
  },
};

function deskData() {
  return synthesize({
    process: {
      kind: "noise",
      volatility: 0.8,
      alpha: 0.05,
      beta: 0.9,
      degrees: 5,
    },
    seed: SEED,
    symbols: ["BTC", "ETH", "SOL"],
    bars: BARS,
    correlation: 0.5,
  }).dataset;
}

async function runDesk(
  journal: Journal,
  clock: VirtualClock,
  data: ReturnType<typeof deskData>,
): Promise<void> {
  await replayDesk({
    data,
    instruments: data.instruments,
    config: checkDeskConfig({
      ...DESK,
      dataset: digest(data.manifest.files),
    }),
    limits: decode(configDecoder, LIMITS),
    journal,
    clock,
    by: "demo",
    seed: SEED,
    capital: fixed(100_000),
    from: WARMUP,
    to: BARS,
    start: {
      stage: "paper",
      expectation: {
        costs: {
          takerFee: 0.00045,
          makerFee: 0.00015,
          halfSpread: 0.0002,
          impact: 0.01,
          funding: true,
        },
        returnPerBar: 0,
      },
    },
  });
}

async function withJournal(
  dir: string,
  clock: Clock,
  work: (journal: Journal) => Promise<void>,
): Promise<void> {
  const journal = await openFileJournal(dir, {
    clock,
    logger: silentLogger,
    sync: "never",
  });
  try {
    await work(journal);
  } finally {
    await journal.close();
  }
}

export async function writeDemo(
  state: string,
  clock: Clock,
  say: (line: string) => void,
): Promise<void> {
  if (await stat(state).catch(() => undefined)) {
    throw new GauntletError(
      "conflict",
      `${state} is there already. The demo goes into a new directory, so that it never mixes with real records`,
    );
  }
  await mkdir(state, { recursive: true, mode: 0o700 });
  try {
    await fill(state, clock, say);
  } catch (error) {
    // Half a demo would stand in the way of the next one.
    await rm(state, { recursive: true, force: true });
    throw error;
  }
}

async function fill(
  state: string,
  clock: Clock,
  say: (line: string) => void,
): Promise<void> {
  await writeFile(
    demoMarker(state),
    "Written by gauntlet console demo. The journals here are of scripts and a simulated exchange.\n",
  );
  say("agents, with a scripted model");
  await withJournal(path.join(state, "journal"), clock, (journal) =>
    runAgents(journal, clock),
  );
  say("evals, with scripted subjects");
  await withJournal(path.join(state, "evals"), clock, (journal) =>
    runEvals(journal, clock),
  );
  say("a desk, over synthetic prices");
  const data = deskData();
  const past = new VirtualClock(replayStart(data, WARMUP));
  await withJournal(path.join(state, "desk"), past, (journal) =>
    runDesk(journal, past, data),
  );
}
