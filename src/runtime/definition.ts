import { realpathSync } from "node:fs";
import path from "node:path";
import type { Clock } from "../base/clock.ts";
import { loadConfig } from "../base/config.ts";
import { type Decoded, decoders } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import { isRecord } from "../base/json.ts";
import type { Prng } from "../base/prng.ts";
import {
  type Fetch,
  type ModelClient,
  type ModelSpec,
  modelFromConfig,
  resilientClient,
  ScriptedModel,
  type ScriptedReply,
} from "../models/index.ts";
import { fileLoader, formatDiagnostic, loadPolicy } from "../policy/index.ts";
import { type Agent, agentTool } from "./agent.ts";
import { fromPolicy } from "./authorize.ts";
import { DEFAULT_LIMITS } from "./limits.ts";
import { commandTool } from "./tools/command.ts";
import { fileTools } from "./tools/files.ts";
import { type Protected, Workspace } from "./tools/workspace.ts";
import type { RunLimits, Tool } from "./types.ts";

const {
  array,
  boolean,
  byteSize,
  duration,
  integer,
  literal,
  map,
  number,
  object,
  optional,
  record,
  string,
  union,
} = decoders;

const count = integer({ min: 1 });

const limits = object({
  steps: optional(count),
  toolCalls: optional(count),
  inputTokens: optional(count),
  outputTokens: optional(count),
  costUsd: optional(number({ min: 0 })),
  time: optional(duration),
});

// Read here so that a mistake in it has a place in the file. What the
// arguments are is for the tool to judge.
const script = array(
  object({
    text: optional(string()),
    calls: optional(
      array(
        object({
          name: string(),
          args: map(
            { expects: "arguments", read: (value) => value },
            (value) =>
              typeof value === "string" ? value : JSON.stringify(value),
          ),
        }),
      ),
    ),
  }),
);

const model = union(
  string({ min: 1 }),
  object({ script }),
  object({
    model: string({ min: 1 }),
    baseUrl: optional(string()),
    apiKeyEnv: optional(string()),
    api: optional(
      union(literal("chat" as const), literal("responses" as const)),
    ),
    apiVersion: optional(string()),
    eagerInputStreaming: optional(boolean),
    allowHttp: optional(boolean),
  }),
);

const common = {
  model,
  system: optional(string()),
  limits: optional(limits),
  maxOutputTokens: optional(count),
  contextTokens: optional(count),
  resultChars: optional(count),
};

const definition = object({
  name: string({ min: 1, max: 100 }),
  ...common,
  tools: optional(
    object({
      files: optional(
        object({
          workspace: string({ min: 1 }),
          write: optional(boolean),
          trusted: optional(boolean),
          hidden: optional(array(string({ min: 1 }))),
          readOnly: optional(array(string({ min: 1 }))),
        }),
      ),
      commands: optional(
        object({
          directory: string({ min: 1 }),
          // By the name the model uses.
          allow: record(
            object({
              file: string({ min: 1 }),
              begins: optional(array(string())),
            }),
          ),
          env: optional(record(string())),
          timeout: optional(duration),
          output: optional(byteSize),
          repeatable: optional(boolean),
        }),
      ),
    }),
  ),
  // Relative to this file, like every path in it.
  policy: optional(string({ min: 1 })),
  // Agents this one can start, by the name of the tool that starts them.
  agents: optional(
    record(
      object({
        description: string({ min: 1 }),
        ...common,
        // Names of tools of this agent.
        tools: optional(array(string())),
      }),
    ),
  ),
});

type Definition = Decoded<typeof definition>;
type Common = Pick<
  Definition,
  | "model"
  | "system"
  | "limits"
  | "maxOutputTokens"
  | "contextTokens"
  | "resultChars"
>;

export type DefinitionDeps = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: Fetch;
  readonly clock: Clock;
  readonly prng: Prng;
  // The journal and what goes with it. The agent does not get to see it.
  readonly stateDir: string;
};

// Reads the file of an agent and puts the agent together. Whatever is wrong
// with it is found here and not in the middle of a run.
export async function loadAgent(
  file: string,
  deps: DefinitionDeps,
): Promise<Agent> {
  const given = await loadConfig(file, definition, { env: deps.env });
  const home = path.dirname(realpathSync(file));
  const at = (relative: string): string => path.resolve(home, relative);
  const policy = given.policy === undefined ? undefined : at(given.policy);
  const { files, commands } = given.tools ?? {};
  const rules = policy === undefined ? undefined : authorizeWith(policy);
  const tools: Tool[] = [];
  if (files) {
    const guarded: Protected[] = [
      { path: deps.stateDir, mode: "hidden" },
      // An agent that can write these makes its own rules.
      ...[path.resolve(file), ...(rules?.files ?? [])].map(
        (item) => ({ path: item, mode: "read-only" }) as const,
      ),
      ...(files.hidden ?? []).map(
        (item) => ({ path: item, mode: "hidden" }) as const,
      ),
      ...(files.readOnly ?? []).map(
        (item) => ({ path: item, mode: "read-only" }) as const,
      ),
    ];
    const workspace = await Workspace.open(at(files.workspace), guarded);
    tools.push(
      ...fileTools(workspace, {
        write: files.write === true,
        trusted: files.trusted === true,
      }),
    );
  }
  if (commands) {
    tools.push(
      commandTool({
        cwd: at(commands.directory),
        env: commands.env ?? {},
        allow: Object.entries(commands.allow).map(([name, item]) => ({
          name,
          file: item.file,
          ...(item.begins ? { begins: item.begins } : {}),
        })),
        ...(commands.timeout === undefined
          ? {}
          : { timeoutMs: commands.timeout }),
        ...(commands.output === undefined
          ? {}
          : { outputBytes: commands.output }),
        repeatable: commands.repeatable === true,
      }),
    );
  }
  const own = new Map(tools.map((tool) => [tool.spec.name, tool]));
  for (const [name, child] of Object.entries(given.agents ?? {})) {
    const some = (child.tools ?? []).map((wanted) => {
      const tool = own.get(wanted);
      if (tool) return tool;
      throw new GauntletError(
        "invalid-config",
        `${file}: agent ${name} wants the tool ${wanted}, which ${given.name} does not have`,
      );
    });
    tools.push(
      agentTool({
        name,
        description: child.description,
        agent: { ...agentOf(child, deps), name, tools: some },
      }),
    );
  }
  return {
    ...agentOf(given, deps),
    name: given.name,
    tools,
    ...(rules ? { authorize: rules.authorize } : {}),
  };
}

function agentOf(given: Common, deps: DefinitionDeps) {
  const { system, maxOutputTokens, contextTokens, resultChars } = given;
  return {
    model: modelOf(given.model, deps),
    limits: limitsOf(given.limits),
    ...(system === undefined ? {} : { system }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(resultChars === undefined ? {} : { resultChars }),
  };
}

function limitsOf(given: Definition["limits"] = {}): RunLimits {
  return {
    maxSteps: given.steps ?? DEFAULT_LIMITS.maxSteps,
    maxToolCalls: given.toolCalls ?? DEFAULT_LIMITS.maxToolCalls,
    maxInputTokens: given.inputTokens ?? DEFAULT_LIMITS.maxInputTokens,
    maxOutputTokens: given.outputTokens ?? DEFAULT_LIMITS.maxOutputTokens,
    maxCostUsd: given.costUsd ?? DEFAULT_LIMITS.maxCostUsd,
    maxWallMs: given.time ?? DEFAULT_LIMITS.maxWallMs,
  };
}

function modelOf(given: Common["model"], deps: DefinitionDeps): ModelClient {
  if (isRecord(given) && "script" in given) {
    return scripted(given.script as readonly ScriptedReply[]);
  }
  const { env, fetch, clock, prng } = deps;
  const spec = given as string | ModelSpec;
  const client = modelFromConfig(spec, env, { fetch, clock });
  return resilientClient(client, { clock, prng });
}

// Answers by the step it is asked for. A script that counted its own calls
// would start over in a run that goes on in a new process.
function scripted(replies: readonly ScriptedReply[]): ModelClient {
  return new ScriptedModel(({ metadata }) => {
    const step = Number(metadata?.step);
    const reply = replies[step - 1] ?? { text: "The script is over." };
    const calls = reply.calls?.map((call, index) => ({
      id: `call_${step}_${index + 1}`,
      ...call,
    }));
    return { ...reply, ...(calls ? { calls } : {}) };
  });
}

// With the files the rules come from, each by the path it was asked for.
function authorizeWith(file: string): {
  readonly authorize: NonNullable<Agent["authorize"]>;
  readonly files: readonly string[];
} {
  const files = [file];
  const loader = fileLoader();
  const loaded = loadPolicy(file, {
    resolve(spec, from) {
      files.push(path.resolve(path.dirname(from), spec));
      return loader.resolve(spec, from);
    },
    read: (id) => loader.read(id),
  });
  if (loaded.ok) return { authorize: fromPolicy(loaded.policy), files };
  throw new GauntletError(
    "invalid-config",
    `${loaded.diagnostics.map(formatDiagnostic).join("")}${file} does not compile`,
  );
}
