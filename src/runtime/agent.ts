import { GauntletError } from "../base/errors.ts";
import { digest, type JsonObject } from "../base/json.ts";
import type { ModelClient, ToolSpec } from "../models/types.ts";
import type { ToolEffect } from "../policy/types.ts";
import { type Authorize, askUnlessRead } from "./authorize.ts";
import { DEFAULT_ARGUMENT_BYTES, type Toolbox, toolbox } from "./calls.ts";
import type { Charges } from "./charges.ts";
import type { DataOf, Spent } from "./events.ts";
import { checkLimits } from "./limits.ts";
import type { Call, RunState } from "./state.ts";
import { READ_RESULT } from "./text.ts";
import type { RunLimits, Tool, ToolResult } from "./types.ts";

export type Agent = {
  readonly name: string;
  readonly system?: string;
  readonly model: ModelClient;
  readonly tools: readonly Tool[];
  readonly limits: RunLimits;
  // askUnlessRead when left out.
  readonly authorize?: Authorize;
  // Of one response.
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  // A context longer than this is compacted.
  readonly contextTokens?: number;
  // Characters of one tool result that go into the context.
  readonly resultChars?: number;
  readonly maxArgumentBytes?: number;
  // The same step with the same results this many times in a row is a loop.
  readonly loopRepeats?: number;
  // How often a run waits and tries again when the model is not available,
  // before it fails. The client has its own retries.
  readonly modelPauses?: number;
};

// A child run asks the authorizer of the run that started it.
export type ChildAgent = Omit<Agent, "authorize">;

export type ReadyAgent = {
  readonly agent: Agent;
  readonly authorize: Authorize;
  readonly tools: Toolbox;
  readonly specs: readonly ToolSpec[];
  readonly digest: string;
  readonly maxOutputTokens: number;
  readonly contextTokens: number;
  readonly resultChars: number;
  readonly maxArgumentBytes: number;
  readonly loopRepeats: number;
  readonly modelPauses: number;
};

const MIN_RESULT_CHARS = 1000;

const children = new WeakMap<Tool, ChildAgent>();

// Replaced by the runtime, which knows the run and its journal.
const READ_RESULT_TOOL: Tool = {
  spec: {
    name: READ_RESULT,
    description:
      "Reads more of an earlier tool result that was too long to show. The note at the end of that result says which call and which offset.",
    inputSchema: {
      type: "object",
      properties: {
        call: { type: "string", description: "The call, such as 3.1." },
        offset: {
          type: "integer",
          minimum: 0,
          description: "The first character to return.",
        },
      },
      required: ["call", "offset"],
      additionalProperties: false,
    },
  },
  effect: "read",
  inDoubt: "retry",
  execute: () => {
    throw new GauntletError("internal", `${READ_RESULT} belongs to a run`);
  },
};

const SEVERITY: readonly ToolEffect[] = [
  "read",
  "write",
  "spend",
  "destructive",
  "unknown",
];

export type AgentToolOptions = {
  readonly name: string;
  readonly description: string;
  readonly agent: ChildAgent;
};

// A tool that starts a child run. The child has a journal stream of its own,
// so it is never in doubt: whoever asks again finds it where it stopped.
export function agentTool(options: AgentToolOptions): Tool {
  const { name, description, agent } = options;
  const worst = agent.tools.reduce(
    (most, tool) => Math.max(most, SEVERITY.indexOf(tool.effect)),
    0,
  );
  const tool: Tool = {
    spec: {
      name,
      description,
      inputSchema: {
        type: "object",
        properties: {
          task: {
            type: "string",
            minLength: 1,
            description:
              "Everything the other agent needs to know. It sees nothing of this conversation.",
          },
        },
        required: ["task"],
        additionalProperties: false,
      },
    },
    effect: SEVERITY[worst] as ToolEffect,
    inDoubt: "retry",
    execute: () => {
      throw new GauntletError("internal", `${name} can only run in a run`);
    },
  };
  children.set(tool, agent);
  return tool;
}

export function childAgentOf(tool: Tool): ChildAgent | undefined {
  return children.get(tool);
}

export function isReadResult(tool: Tool): boolean {
  return tool === READ_RESULT_TOOL;
}

const ready = new WeakMap<ChildAgent, ReadyAgent>();

// Checks an agent and everything below it, once.
export function readyAgent(agent: Agent): ReadyAgent {
  const known = ready.get(agent);
  if (known) return known;
  const {
    maxOutputTokens = 4096,
    contextTokens = 150_000,
    resultChars = 20_000,
    maxArgumentBytes = DEFAULT_ARGUMENT_BYTES,
    loopRepeats = 3,
    modelPauses = 2,
  } = agent;
  const least = (name: string, value: number, min: number): void => {
    if (!Number.isInteger(value) || value < min) {
      throw new GauntletError(
        "invalid-config",
        `agent ${agent.name}: ${name} is a whole number from ${min}`,
      );
    }
  };
  if (agent.name === "") {
    throw new GauntletError("invalid-config", "an agent needs a name");
  }
  least("maxOutputTokens", maxOutputTokens, 1);
  least("contextTokens", contextTokens, 1);
  least("resultChars", resultChars, MIN_RESULT_CHARS);
  least("maxArgumentBytes", maxArgumentBytes, 1);
  least("loopRepeats", loopRepeats, 2);
  least("modelPauses", modelPauses, 0);
  checkLimits(agent.limits);
  if (agent.tools.some((tool) => tool.spec.name === READ_RESULT)) {
    throw new GauntletError(
      "invalid-config",
      `agent ${agent.name}: ${READ_RESULT} is the name of a built-in tool`,
    );
  }
  const tools = toolbox(
    agent.tools.length === 0 ? [] : [...agent.tools, READ_RESULT_TOOL],
  );
  checkChildren(agent);
  const specs = [...tools.values()].map(({ tool }) => tool.spec);
  const result: ReadyAgent = {
    agent,
    authorize: agent.authorize ?? askUnlessRead,
    tools,
    specs,
    digest: digest({
      name: agent.name,
      system: agent.system,
      model: agent.model.id,
      tools: [...tools.values()].map((tool) => tool.digest),
    }),
    maxOutputTokens,
    contextTokens,
    resultChars,
    maxArgumentBytes,
    loopRepeats,
    modelPauses,
  };
  ready.set(agent, result);
  return result;
}

// A child works for the run that started it and may do nothing that run may
// not do itself.
function checkChildren(agent: ChildAgent): void {
  for (const tool of agent.tools) {
    const child = children.get(tool);
    if (!child) continue;
    const own = new Set(agent.tools);
    const extra = child.tools.find((item) => !own.has(item));
    if (extra) {
      throw new GauntletError(
        "invalid-config",
        `agent ${child.name} has the tool ${extra.spec.name}, and agent ${agent.name}, which starts it, does not`,
      );
    }
    readyAgent(child);
  }
}

export type DriveSignals = {
  // Ends the run as cancelled.
  readonly cancel?: AbortSignal | undefined;
  // Leaves the run for later at the next point where nothing is under way.
  readonly drain?: AbortSignal | undefined;
  // Leaves the run for later now: what is under way is told to stop.
  readonly stop?: AbortSignal | undefined;
};

export type ChildOutcome =
  | {
      readonly kind: "ended";
      readonly result: ToolResult;
      readonly spent: Spent;
    }
  | {
      readonly kind: "suspended";
      readonly child: string;
      readonly reason: DataOf<"run.paused">["reason"];
      readonly until?: number;
    };

// What a run has to know of the runs above it.
export type Above = {
  // The first run of the tree. A policy sees it as the session.
  readonly session: string;
  // What they have used of the limits and budgets of the policy. A run makes
  // no other call while a child of it runs, so this cannot change until the
  // child is left.
  readonly charges: Charges;
};

// What a driver needs from the runtime to run a tool that is an agent.
export type Children = {
  run(
    parent: {
      readonly state: RunState;
      readonly ready: ReadyAgent;
      readonly above: Above;
    },
    call: Call,
    tool: Tool,
    args: JsonObject,
    signals: DriveSignals,
  ): Promise<ChildOutcome>;
  // What the child of a call and all below it have used so far. It is not in
  // the state of the parent before the child has ended.
  charges(parent: RunState, call: Call): Promise<Charges>;
  // Ends the child of a call, if it has one, and says what it used.
  cancel(
    parent: RunState,
    call: Call,
    reason: string,
  ): Promise<Spent | undefined>;
};
