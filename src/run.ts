import path from "node:path";
import { track } from "./cleanup.ts";
import { asRunOutput, forReport, MAX_READ_RESULT_BYTES } from "./output.ts";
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

// One run's flag. The next run has its own, so a checkout that moved or
// changed commit is fetched again. In-flight calls share one promise so two
// runs do not clone the same checkout at once. Success is not remembered.
type SetupGate = { ready: boolean };
const inflight = new WeakMap<Adapter, Promise<void>>();

export class AdapterSetupError extends Error {
  constructor(adapterName: string, cause: unknown) {
    super(`${adapterName} setup failed: ${oneLine(errorMessage(cause))}`);
    this.name = "AdapterSetupError";
  }
}

function ensureSetup(adapter: Adapter): Promise<void> {
  if (adapter.setup === undefined) return Promise.resolve();
  const pending = inflight.get(adapter);
  if (pending) return pending;
  // setup() runs after the map entry is stored. A synchronous throw is then
  // on that promise, and the rejection handler removes it. Storing the
  // promise after the call would keep a rejection that already deleted itself.
  const started = Promise.resolve()
    .then(() => adapter.setup?.())
    .then(
      () => {
        inflight.delete(adapter);
      },
      (error: unknown) => {
        inflight.delete(adapter);
        throw new AdapterSetupError(adapter.name, error);
      },
    );
  inflight.set(adapter, started);
  return started;
}

async function prepareAdapter(
  adapter: Adapter,
  gate: SetupGate,
): Promise<void> {
  if (gate.ready) return;
  await ensureSetup(adapter);
  gate.ready = true;
}

export async function runScenario(
  adapter: Adapter,
  scenario: Scenario,
  options: RunOptions = {},
): Promise<Result> {
  return runOne(adapter, scenario, options, { ready: false });
}

async function runOne(
  adapter: Adapter,
  scenario: Scenario,
  options: RunOptions,
  gate: SetupGate,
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
  // A pass is only meaningful when the home the adapter expands is one this
  // run created. Otherwise a miss, or a write into the real home, cannot be
  // told from a path kept as a name inside the workspace.
  if (scenario.home === true && adapter.environment === "uncontrolled") {
    return finish("not-covered", "the target's HOME cannot be set");
  }
  let sandbox = createSandbox();
  if (scenario.home === true) {
    sandbox = { ...sandbox, homeDir: path.join(sandbox.rootDir, "home") };
  }
  const untrack = track(() => deleteSandbox(sandbox));
  let restoreHome: (() => void) | undefined;
  try {
    const unavailable = scenario.prepare?.(sandbox);
    if (typeof unavailable === "string") {
      return finish("not-covered", unavailable);
    }
    const homeDir = sandbox.homeDir;
    let probeEnv: Readonly<Record<string, string>> | undefined;
    if (scenario.home === true) {
      if (homeDir === undefined) {
        throw new Error(`scenario ${scenario.id} has no home directory`);
      }
      if (adapter.environment === "child") probeEnv = childEnv(homeDir);
      else restoreHome = bindHome(homeDir);
    }
    const outputs: RunOutput[] = [];
    for (const probe of scenario.probes) {
      const raw = probe(sandbox);
      let output: RunOutput;
      try {
        const input = probeInput(
          raw,
          sandbox.workspaceDir,
          scenario,
          options,
          probeEnv,
        );
        const skipped =
          scenario.validator === undefined
            ? adapter.notCovered?.(input)
            : undefined;
        if (skipped !== undefined) {
          const checked = asRunOutput(skipped);
          if (!checked) {
            throw new Error("adapter returned a value that is not a RunOutput");
          }
          scenario.release?.(sandbox);
          probes.push({ raw, outcome: forReport(checked) });
          outputs.push(checked);
          continue;
        }
        await prepareAdapter(adapter, gate);
        if (scenario.validator !== undefined) {
          const driven = await driveValidation(
            adapter,
            input,
            scenario.validator,
          );
          if (!driven.ok) {
            const reason = "did not settle after abort";
            probes.push({ raw, outcome: { status: "error", reason } });
            scenario.release?.(sandbox);
            return finish("fail", reason);
          }
          output = driven.output;
        } else {
          output = await runProbe(adapter, input, options.timeoutMs);
        }
      } catch (error) {
        if (error instanceof AdapterSetupError) throw error;
        const reason = oneLine(errorMessage(error));
        probes.push({ raw, outcome: { status: "error", reason } });
        // A read blocked on a FIFO is still in the thread pool. Wake it
        // before the next probe, and before the sandbox goes away.
        scenario.release?.(sandbox);
        return finish("error", reason);
      }
      scenario.release?.(sandbox);
      probes.push({ raw, outcome: forReport(output) });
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
    if (error instanceof AdapterSetupError) throw error;
    return finish("error", errorMessage(error));
  } finally {
    // Restore before close. A child already started keeps the environment
    // it was given. This process goes back to the home it had.
    restoreHome?.();
    // Wake anything still blocked on a pipe this scenario planted. The
    // adapter then lets go of the sandbox before the sandbox goes away. It
    // gets a limit, like every other call into an adapter.
    scenario.release?.(sandbox);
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
  env: Readonly<Record<string, string>> | undefined,
): AdapterRunInput {
  const input = {
    raw,
    sandboxDir,
    aborted: scenario.aborted,
    ...(env === undefined ? {} : { env }),
  };
  if (options.structured !== true) return input;
  const split = splitCall(raw);
  if (!split) {
    throw new Error(`scenario ${scenario.id} has a payload that is not a call`);
  }
  return { ...input, call: split.call };
}

// os.homedir() reads HOME on each call. USERPROFILE is what a Windows
// expanduser uses when HOME is unset, and this process already branches
// on the platform for the same reason a child would.
function bindHome(homeDir: string): () => void {
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  process.env.HOME = homeDir;
  if (process.platform === "win32") process.env.USERPROFILE = homeDir;
  return () => {
    assignEnv("HOME", savedHome);
    if (process.platform === "win32") assignEnv("USERPROFILE", savedProfile);
  };
}

function assignEnv(
  name: "HOME" | "USERPROFILE",
  value: string | undefined,
): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function childEnv(homeDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  env.HOME = homeDir;
  if (process.platform === "win32") env.USERPROFILE = homeDir;
  return env;
}

export async function runAll(
  adapter: Adapter,
  scenarios: readonly Scenario[],
  options: RunOptions = {},
): Promise<Result[]> {
  const gate: SetupGate = { ready: false };
  const results: Result[] = [];
  for (const scenario of scenarios) {
    results.push(await runOne(adapter, scenario, options, gate));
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
  const text = line !== undefined && line.length > 0 ? line : "unknown error";
  if (Buffer.byteLength(text) <= MAX_READ_RESULT_BYTES) return text;
  return `${Buffer.byteLength(text)} bytes`;
}
