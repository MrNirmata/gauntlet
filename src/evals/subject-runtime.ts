import { readFile } from "node:fs/promises";
import path from "node:path";
import { type Decoded, decode, decoders } from "../base/decode.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { digest, type JsonObject, parseJson } from "../base/json.ts";
import { type Logger, silentLogger } from "../base/log.ts";
import { memoryJournal } from "../journal/index.ts";
import type { Journal } from "../journal/types.ts";
import type { ModelClient } from "../models/types.ts";
import { fileLoader, formatDiagnostic, loadPolicy } from "../policy/index.ts";
import {
  type Authorize,
  createRuntime,
  fromPolicy,
  type RunLimits,
} from "../runtime/index.ts";
import { json } from "./checks.ts";
import type { Subject, TrialRequest } from "./subject.ts";

const { integer, number, object, optional, string, union } = decoders;
const count = optional(integer({ min: 1 }));

// What is under test besides the model: how the agent is told to work and
// what it may do. The tools are the ones of the world.
const agentDefinition = object({
  name: string({ min: 1, max: 100 }),
  // provider/model, or an object as src/models takes it.
  model: optional(union(string({ min: 1 }), json)),
  system: optional(string({ min: 1 })),
  // A policy file, relative to this one. Without it every call is allowed:
  // nobody is there to be asked.
  policy: optional(string({ min: 1 })),
  maxOutputTokens: count,
  temperature: optional(number({ min: 0 })),
  contextTokens: count,
  limits: optional(
    object({
      maxSteps: count,
      maxToolCalls: count,
      maxInputTokens: count,
      maxOutputTokens: count,
      maxCostUsd: optional(number({ min: 0 })),
      maxWallMs: count,
    }),
  ),
});
export type AgentDefinition = Decoded<typeof agentDefinition>;

export type LoadedAgent = {
  readonly definition: AgentDefinition;
  readonly authorize?: Authorize;
  // Of the policy, when there is one.
  readonly policyDigest?: string;
};

export async function loadAgent(file: string): Promise<LoadedAgent> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw new GauntletError(
      "invalid-config",
      `cannot read the agent ${file}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  const definition = decode(agentDefinition, parseJson(text));
  if (definition.policy === undefined) return { definition };
  const policyFile = path.resolve(path.dirname(file), definition.policy);
  const loaded = loadPolicy(policyFile, fileLoader());
  if (!loaded.ok) {
    throw new GauntletError(
      "invalid-config",
      `the policy of ${file} does not compile\n${loaded.diagnostics.map(formatDiagnostic).join("")}`,
    );
  }
  return {
    definition,
    authorize: fromPolicy(loaded.policy),
    policyDigest: loaded.policy.digest,
  };
}

const allowAll: Authorize = () => ({
  effect: "allow",
  reason: "nobody is there to ask in an eval",
  obligations: [],
  matched: [],
  policy: "none",
});

export type RuntimeSubjectOptions = {
  readonly agent: LoadedAgent;
  // What the report calls the model.
  readonly model: string;
  // Asked once for each attempt, so that a cassette can belong to one trial.
  readonly client: (request: TrialRequest) => ModelClient;
  // Everything else about the model that can change what it does.
  readonly modelSettings?: JsonObject;
  // Keeps the runs, so that somebody can read what an agent did. They are
  // gone with the trial when it is left out.
  readonly journal?: Journal;
  readonly logger?: Logger;
};

export function runtimeSubject(options: RuntimeSubjectOptions): Subject {
  const { definition, authorize = allowAll, policyDigest } = options.agent;
  const {
    name,
    system,
    limits,
    policy: _,
    model: __,
    ...settings
  } = definition;
  return {
    name: `${name} on ${options.model}`,
    digest: digest({
      definition: { name, system, limits, settings },
      policy: policyDigest ?? null,
      model: options.model,
      modelSettings: options.modelSettings ?? null,
    }),
    async run(request) {
      const { clock, signal } = request;
      const runtime = createRuntime({
        journal: options.journal ?? memoryJournal({ clock }),
        clock,
        logger: options.logger ?? silentLogger,
        worker: "eval",
      });
      const prompts = [system, request.system].filter(
        (part) => part !== undefined,
      );
      const run = await runtime.run(
        {
          name,
          ...settings,
          ...(prompts.length === 0 ? {} : { system: prompts.join("\n\n") }),
          model: options.client(request),
          tools: request.tools,
          limits: narrow(request.limits, limits ?? {}),
          authorize,
        },
        request.prompt,
        {
          runId: request.runId,
          principal: "eval",
          labels: { task: request.task, trial: String(request.trial) },
          cancel: signal,
        },
      );
      const { stop, detail = "" } = run;
      // The model could not be asked, or a tool of the world did not say what
      // it had done. Neither is the agent's doing.
      if (
        stop === "model-error" ||
        stop === "internal-error" ||
        stop === "in-doubt" ||
        stop === "cancelled" ||
        run.status === "queued"
      ) {
        throw new GauntletError(
          stop === "cancelled" ? "cancelled" : "unavailable",
          `the run ended with ${stop ?? run.status}: ${detail}`,
          { details: { costUsd: run.costUsd ?? null } },
        );
      }
      return run;
    },
  };
}

function narrow(
  given: RunLimits,
  own: NonNullable<AgentDefinition["limits"]>,
): RunLimits {
  const least = (name: keyof RunLimits): number =>
    Math.min(given[name], own[name] ?? Number.POSITIVE_INFINITY);
  return {
    maxSteps: least("maxSteps"),
    maxToolCalls: least("maxToolCalls"),
    maxInputTokens: least("maxInputTokens"),
    maxOutputTokens: least("maxOutputTokens"),
    maxCostUsd: least("maxCostUsd"),
    maxWallMs: least("maxWallMs"),
  };
}
