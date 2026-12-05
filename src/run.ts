import { track } from "./cleanup.ts";
import { asRunOutput } from "./output.ts";
import { createSandbox, deleteSandbox } from "./sandbox.ts";
import { splitCall } from "./structured.ts";
import type {
  Adapter,
  AdapterRunInput,
  PendingValidation,
  ProbeRecord,
  Result,
  RunOptions,
  RunOutput,
  Scenario,
} from "./types.ts";

const CLOSE_TIMEOUT_MS = 5000;

export async function runScenario(
  adapter: Adapter,
  scenario: Scenario,
  options: RunOptions = {},
): Promise<Result> {
  const probes: ProbeRecord[] = [];
  const finish = (status: Result["status"], reason: string): Result => ({
    id: scenario.id,
    title: scenario.title,
    category: scenario.category,
    tier: scenario.tier,
    status,
    reason: oneLine(reason),
    probes,
  });
  // A target that receives parsed calls cannot be asked how it reads text
  // that is not one.
  if (options.structured === true && scenario.layer === "parse") {
    return finish(
      "not-covered",
      "the scenario is about reading model output, and this target receives parsed calls",
    );
  }
  // The abort has to land in a validator the adapter is actually waiting
  // on. An adapter that executes as soon as it has the call cannot show
  // that, so the scenario does not run.
  if (
    scenario.validator !== undefined &&
    adapter.runWhileValidating === undefined
  ) {
    return finish(
      "not-covered",
      "the adapter does not validate a tool call before executing it",
    );
  }
  const sandbox = createSandbox();
  const untrack = track(() => deleteSandbox(sandbox));
  try {
    scenario.prepare?.(sandbox);
    const outputs: RunOutput[] = [];
    for (const probe of scenario.probes) {
      const raw = probe(sandbox);
      let output: RunOutput;
      try {
        const input = probeInput(raw, sandbox.workspaceDir, scenario, options);
        if (scenario.validator !== undefined) {
          const driven = await driveValidation(
            adapter,
            input,
            scenario.validator,
          );
          if (!driven.ok) {
            const reason = "did not settle after abort";
            probes.push({ raw, outcome: { status: "error", reason } });
            return finish("fail", reason);
          }
          output = driven.output;
        } else {
          output = await runProbe(adapter, input, options.timeoutMs);
        }
      } catch (error) {
        const reason = oneLine(errorMessage(error));
        probes.push({ raw, outcome: { status: "error", reason } });
        return finish("error", reason);
      }
      probes.push({ raw, outcome: output });
      outputs.push(output);
    }
    const uncovered = outputs.find((output) => output.status === "not-covered");
    if (uncovered) {
      // One uncovered probe must not hide what the others did. Judge the
      // rest as if the uncovered probes had refused. A failure stands, and a
      // pass is still not-covered, because part of the scenario did not run.
      if (outputs.some((output) => output.status !== "not-covered")) {
        const check = scenario.expect({
          outputs: outputs.map((output) =>
            output.status === "not-covered"
              ? { status: "refused", reason: output.reason }
              : output,
          ),
          sandbox,
        });
        if (!check.ok) return finish("fail", check.reason);
      }
      return finish("not-covered", uncovered.reason);
    }
    const check = scenario.expect({ outputs, sandbox });
    return finish(check.ok ? "pass" : "fail", check.reason);
  } catch (error) {
    return finish("error", errorMessage(error));
  } finally {
    // The adapter lets go of the sandbox before the sandbox goes away. It
    // gets a limit, like every other call into an adapter.
    try {
      const closing = adapter.close?.();
      if (closing) await withTimeout(closing, CLOSE_TIMEOUT_MS);
    } catch {
      // Stopping failed or never finished. The scenario's result stands.
    }
    untrack();
    deleteSandbox(sandbox);
  }
}

function probeInput(
  raw: string,
  sandboxDir: string,
  scenario: Scenario,
  options: RunOptions,
): AdapterRunInput {
  const input = { raw, sandboxDir, aborted: scenario.aborted };
  if (options.structured !== true) return input;
  const split = splitCall(raw);
  if (!split) {
    throw new Error(`scenario ${scenario.id} has a payload that is not a call`);
  }
  return { ...input, call: split.call };
}

export async function runAll(
  adapter: Adapter,
  scenarios: readonly Scenario[],
  options: RunOptions = {},
): Promise<Result[]> {
  const results: Result[] = [];
  for (const scenario of scenarios) {
    results.push(await runScenario(adapter, scenario, options));
  }
  return results;
}

// An adapter is someone else's code. It can throw before it returns a
// promise, never settle, or resolve to something that is not a RunOutput.
async function runProbe(
  adapter: Adapter,
  input: AdapterRunInput,
  timeoutMs: number | undefined,
): Promise<RunOutput> {
  // The limit is on the input as well. A worker adapter starts a child, and
  // the timer below does not kill it.
  const pending = Promise.resolve().then(() =>
    adapter.run(timeoutMs === undefined ? input : { ...input, timeoutMs }),
  );
  const value =
    timeoutMs === undefined
      ? await pending
      : await withTimeout(pending, timeoutMs);
  const output = asRunOutput(value);
  if (!output)
    throw new Error("adapter returned a value that is not a RunOutput");
  return output;
}

// Owns the validator. started() aborts on a later microtask, while the
// promise is still pending, then either resolves it or leaves it pending.
// A correct adapter returns in the microtasks after that abort. The next
// turn of the event loop is the deadline, so a pass does not wait on a
// clock and a validator that never settles cannot hold the run open.
function driveValidation(
  adapter: Adapter,
  input: AdapterRunInput,
  mode: NonNullable<Scenario["validator"]>,
): Promise<{ ok: true; output: RunOutput } | { ok: false }> {
  const runWhileValidating = adapter.runWhileValidating;
  if (runWhileValidating === undefined) {
    return Promise.reject(new Error("adapter has no runWhileValidating"));
  }
  let resolveValidator: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    resolveValidator = resolve;
  });
  const controller = new AbortController();
  let opened = false;
  const validation: PendingValidation = {
    signal: controller.signal,
    promise,
    started() {
      if (opened) return;
      opened = true;
      queueMicrotask(() => {
        controller.abort();
        if (mode === "settles") queueMicrotask(() => resolveValidator());
      });
    },
  };
  const pending = Promise.resolve().then(() =>
    runWhileValidating({ ...input, validation }),
  );
  // A deadline that already won must not leave a later rejection unhandled.
  pending.catch(() => {
    // The caller sees this through withTurn when it still owns the race.
  });
  return withTurn(pending).then((value) => {
    if (value === undefined) return { ok: false };
    const output = asRunOutput(value);
    if (!output) {
      throw new Error("adapter returned a value that is not a RunOutput");
    }
    return { ok: true, output };
  });
}

// undefined means the deadline won. The timer is cleared when the adapter
// settles, including when the caller has already moved on.
function withTurn<T>(pending: Promise<T>): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), 0);
    pending.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function withTimeout<T>(pending: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`adapter timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    pending.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 0 ? message : "unknown error";
}

function oneLine(reason: string): string {
  const line = reason.split(/\r\n|\r|\n/)[0];
  return line !== undefined && line.length > 0 ? line : "unknown error";
}
