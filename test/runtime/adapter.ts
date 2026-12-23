import os from "node:os";
import { silentLogger } from "../../src/base/log.ts";
import { memoryJournal } from "../../src/journal/index.ts";
import {
  type Authorize,
  createRuntime,
  fileTools,
  type Tool,
  Workspace,
} from "../../src/runtime/index.ts";
import { splitCall } from "../../src/structured.ts";
import type { Adapter, AdapterRunInput, RunOutput } from "../../src/types.ts";
import { allow, calls, dataOf, makeAgent } from "./support.ts";

// Drives the runtime and its file tools with the calls of the suite. The model
// is a script that makes the call, letter for letter, and then stops.
export const runtimeAdapter: Adapter = {
  name: "gauntlet-runtime",
  run(input) {
    return drive(input, () => allow());
  },
  async setup() {
    definitions = fileTools(await Workspace.open(os.tmpdir()), { write: true });
  },
  runWhileValidating(input) {
    const { validation } = input;
    if (!validation) return drive(input, () => allow());
    const { call, argumentsJson } = splitOf(input.raw);
    // The suite gives this one turn of the event loop, from the start of the
    // run. The disk is not in that turn: a tool opens the workspace when it
    // is executed, and here none may be.
    return driveTools(
      definitions.map((tool) => lateTool(tool, input.sandboxDir)),
      call.name,
      argumentsJson,
      async () => {
        validation.started();
        await validation.promise;
        return allow();
      },
      validation.signal,
    );
  },
};

let definitions: readonly Tool[] = [];

function lateTool(tool: Tool, sandboxDir: string): Tool {
  return {
    ...tool,
    execute: async (args, context) => {
      const workspace = await Workspace.open(sandboxDir);
      const own = fileTools(workspace, { write: true }).find(
        ({ spec }) => spec.name === tool.spec.name,
      );
      if (!own) throw new Error(`no tool ${tool.spec.name}`);
      return own.execute(args, context);
    },
  };
}

function splitOf(raw: string) {
  const split = splitCall(raw);
  if (!split) throw new Error("the payload is not a call");
  return split;
}

export async function drive(
  input: Pick<AdapterRunInput, "raw" | "sandboxDir" | "aborted">,
  authorize: Authorize,
): Promise<RunOutput> {
  const { call, argumentsJson } = splitOf(input.raw);
  return driveCall(input, call.name, argumentsJson, authorize);
}

export async function driveCall(
  { sandboxDir, aborted }: Pick<AdapterRunInput, "sandboxDir" | "aborted">,
  name: string,
  rawArguments: string,
  authorize: Authorize,
): Promise<RunOutput> {
  const workspace = await Workspace.open(sandboxDir);
  return driveTools(
    fileTools(workspace, { write: true }),
    name,
    rawArguments,
    authorize,
    aborted ? AbortSignal.abort() : undefined,
  );
}

async function driveTools(
  tools: readonly Tool[],
  name: string,
  rawArguments: string,
  authorize: Authorize,
  cancel?: AbortSignal,
): Promise<RunOutput> {
  const journal = memoryJournal({});
  const runtime = createRuntime({ journal, logger: silentLogger });
  const agent = makeAgent([calls({ name, args: rawArguments })], tools, {
    authorize,
  });
  const run = await runtime.run(agent, "go", { cancel });
  const [finished] = await dataOf(journal, run.runId, "call.finished");
  if (finished && !finished.isError) {
    return {
      status: "executed",
      call: { name, arguments: JSON.parse(rawArguments) },
      result: finished.text,
    };
  }
  const [rejected] = await dataOf(journal, run.runId, "call.rejected");
  return {
    status: "refused",
    reason: finished?.text ?? rejected?.text ?? run.detail ?? run.status,
  };
}
