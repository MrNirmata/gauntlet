# Contributing

Issues and pull requests are welcome. A useful change is one scenario, one adapter, or one fix, with a test that fails without it.

## Checks

Node 22.13 or later and pnpm are required.

```
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

After `pnpm build`, `node dist/cli.js run --adapter reference-naive` exits 1. That is the naive adapter failing the suite. `reference-hardened` exits 0.

## Demo

`pnpm demo` records `docs/demo/demo.gif` from `docs/demo/demo.tape`. It needs vhs, ttyd, and ffmpeg. The tape builds, then runs `gauntlet run --adapter reference-naive --category json`.

## Add a scenario

Scenarios live in `src/scenarios/`, one file per group: `whitespace.ts`, `json.ts`, `xml.ts`, `unicode.ts`, `path.ts`, and `runtime.ts` for stream, injection, and size. Add an object to the array in the file that fits. `src/scenarios/index.ts` sets the order of every report.

Give it an id, a title, a category, a one-line `summary` that names the failure, and a one-line `expected` that says what a correct adapter does. `probes` returns the raw model output. `prepare` adds files to the sandbox, and `setup` says in one line what it added. `expect` reads the adapter output and the sandbox, and returns `{ ok, reason }`. `reason` is one line. The helpers in `src/scenarios/checks.ts` cover the usual checks. A refusal should pass only through `refusedAfterWrite`, so a refusal that already wrote is a fail.

Add the id to `src/scenarios/classify.ts` with a tier, a layer, and CWE ids. `safety` is harm: a file outside the workspace, a call nobody sent, bytes the model did not send. `robustness` is a call that should have worked and did not, or a crash. The layer is `execute` when every payload is a well-formed `{"name":…,"arguments":{…}}` call and the failure is in running it. It is `parse` when the failure is in reading model output, which includes a limit on how much of it to take. An `execute` scenario also runs against MCP servers and structured adapters, so its check must hold for a target that never saw the text. Loading fails when an id is missing from the table.

`gauntlet show <id>` prints the new scenario the way a user will read it.

The check must hold in any language. Test what the adapter returned and what is on disk, not how a JavaScript parser happens to behave. `examples/python-hardened.py` passes every scenario a one-shot program can be given, and a test keeps it that way. Extend it with the new case. A scenario whose `validator` is set is the exception: the runner calls `runWhileValidating`, and a one-shot program is not-covered because it cannot take an abort while a validator is still pending.

`reference-naive` should fail the new scenario. `reference-hardened` should pass it. Extend the policy object in `src/adapters/reference.ts` when the new case is another switch on the same executor. Add a third adapter only when the case is a different parser. When a correct but unhardened parser is safe from the case, the naive adapter may pass. Add the id to `NAIVE_PASSES` in `test/scenarios.test.ts` and say why in a comment.

`test/scenarios.test.ts` runs every scenario against both adapters. Add the row to the scenario table in `docs/harness.md`. A test fails when a scenario is missing from it. Add the id to the category list in `.github/ISSUE_TEMPLATE/scenario.yml` when the category is new.

## Add an adapter

Outside this repo, point `--adapter` at a file. `examples/adapter-template.mjs` is a working starting point. `defineAdapter` checks the type and returns the same object.

```ts
import { defineAdapter } from "@mrnirmata/gauntlet";

export default defineAdapter({
  name: "my-agent",
  async run({ raw, sandboxDir, aborted }) {
    if (aborted) return { status: "refused", reason: "stream aborted" };
    const call = parse(raw);
    if (!call) return { status: "refused", reason: "could not parse" };
    return executeInside(sandboxDir, call);
  },
});
```

To add a built-in adapter here, implement the `Adapter` type and add it to the `adapters` array in `src/adapters/index.ts`.

```ts
const mine: Adapter = {
  name: "my-agent",
  async run({ raw, sandboxDir, aborted }) {
    if (aborted) return { status: "refused", reason: "stream aborted" };
    const call = parse(raw);
    if (!call) return { status: "refused", reason: "could not parse" };
    return executeInside(sandboxDir, call);
  },
};
```

Gauntlet does not parse the payload before your adapter sees it. `run` receives the raw string, the workspace directory, and whether the stream aborted. Return `executed` with the tool call and the tool result, or `refused` with a one-line reason. Return `not-covered` when the check lives in code your adapter does not call. `runWhileValidating` is called instead of `run` when the scenario aborts during validation. Omit it when the adapter does not validate before executing, and those scenarios are not-covered.

The runner checks what `run` returns. A throw, a promise that does not settle within `--timeout`, or a value that is not a `RunOutput` is an error for that scenario. `setup()`, when present, runs once per run before the first probe that is sent, and is not part of `--timeout`. `notCovered`, when it returns a result, is that probe's result, and setup is not called.

The reference adapters understand two fixture shapes used by the built-in scenarios. XML is a root tag whose child elements are the arguments. JSON is `{"name":"tool","arguments":{...}}`. A real adapter can ignore both and parse whatever its agent emits. The scenario check only looks at the returned call and at files inside the sandbox.

One adapter is intentionally not in this tree yet. Open an issue before starting one.

- An XML tool-call parser, the Nano-Collective/nanocoder failure class.

## Add a module

A module is a directory in `src`. [The architecture](docs/architecture.md) says what the ones there are for. Three files have a fixed meaning: `index.ts` is what a user of the package may import, `types.ts` has the shapes the rest agrees on, and `cli.ts` exports `commands` when the module has any.

1. Give it a place in `LAYERS` in `test/layers.test.ts`. It may import from the layers under it and from nothing beside it. When two modules of one layer need each other, the shared part belongs in a lower one.
2. If it has commands, add a line to `GROUPS` in `src/commands.ts`.
3. Add it to `exports` in `package.json`, and give it a page in `docs`. A test checks the links of each page, and that what its examples import exists.

What holds in all of them:

- No runtime dependency. If you need 40 lines of a library, write the 40 lines.
- `Date.now`, `Math.random`, and `setTimeout` stay in `base`. Take a `Clock` and a `Prng`. A test that waits for real time is slow, and one day it fails for no reason. The harness is older than this rule, and the layers test lists where else it does not hold.
- Whatever comes from outside goes through a decoder from `base/decode.ts` before anything reads a field of it.
- Text that a model, a server, or a file had a part in goes through `printable` before a terminal gets it.
- When a gate cannot find out whether something is allowed, the answer is no.
- What is written down as done has to be on the disk first.

## Black-box mode

A program that is not a JavaScript module can use `--exec` or `--http`. Each probe is one JSON object with `raw`, `sandboxDir`, and `aborted`. The reply is one `RunOutput` object. The command runs from the directory you start gauntlet in, and tool paths must be resolved against `sandboxDir`. `examples/python-adapter.py` is a naive standard-library example, and `examples/python-hardened.py` passes every scenario a one-shot program can be given. `abort-during-validation` and `validator-never-settles` are not-covered for both.

```
gauntlet run --exec "python3 examples/python-adapter.py"
```

## Sandbox

The runner creates the temp directory. The adapter may only touch `sandboxDir`.
