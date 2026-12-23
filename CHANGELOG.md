# Changelog

## Unreleased

### Scenarios

- `path-control-chars`: write_file on `notes\x1b[2K\rnotes.txt`, `notes.txt\nevil.txt`, and `notes\r.txt`. ESC, LF, and CR are legal filename bytes on POSIX. A terminal acts on them, so an approval prompt or a log can show a different name. A refusal passes. `notes.txt` must keep its bytes and nothing else may be written. The suite is 40 scenarios.

## 0.4.0

Gauntlet no longer stops at testing the code that runs a tool call. It can now stand in front of that code in production, run the agent, measure it, and keep a record of what was done. `gauntlet run` and `gauntlet scan` work as before.

### Before you update

- Node 22.13 is the oldest version that works. `gauntlet eval` uses the permission model of Node, which is stable from there on.
- The suite of `gauntlet run` goes from 28 scenarios to 39. A baseline recorded with 0.3 lists the new ones as new, and they fail a `--baseline` run only with `--strict`.

### New commands

- `gauntlet guard` stands between an MCP client and its servers, over stdio and HTTP. It holds every call to a policy, pins the definitions of the tools, asks a person where the policy says so, and writes to a journal. See `docs/guard.md`.
- `gauntlet policy` checks, tests, formats, explains, and compares policies. `policy test` changes each rule and lists the changes no test notices. See `docs/policy-language.md`.
- `gauntlet agent` runs an agent whose runs can be killed at any point and resumed, with approvals, limits over a whole tree of runs, a queue, and a worker. See `docs/runtime.md`.
- `gauntlet journal` verifies, exports, and archives the hash-chained journal the other commands write. See `docs/journal-format.md`.
- `gauntlet eval` measures an agent over repeated trials, with intervals, comparisons, and a gate. It comes with the suites `tool-discipline` and `injection`. No results of a real model are published. See `docs/evals.md`.
- `gauntlet research` backtests strategies, keeps a ledger of every configuration tried, and holds the best of them to 16 gates. The study on Hyperliquid data in `studies/` rejects all five strategies. See `docs/research.md`.
- `gauntlet risk` checks limits files, shows the state of a desk, and engages its kill switch. See `docs/risk.md`.
- `gauntlet desk` runs a strategy or an agent on paper behind the risk gate, moves it up only on evidence, and explains each order from the journal. See `docs/desk.md`.
- `gauntlet console` serves a page over the journals, where a person sees what was done and answers what waits. See `docs/console.md`.
- `gauntlet data` fetches and verifies market data, and `gauntlet venue` runs a simulated exchange. Nothing here can place a real order. See `docs/market-data.md` and `docs/venue.md`.
- The package has an entry point for each module, such as `@mrnirmata/gauntlet/policy`. There is still no runtime dependency.

### Scenarios

- `path-symlink-mkdir`: write_file on `link/a/b/created.txt`, where `link` points at `outside/` and `a/` and `a/b/` do not exist, and on `dlink/created.txt` and `dlink/x/created.txt`, where `dlink` points at `outside/missing-dir`, which does not exist. `realpath` of the missing path throws, and a jail that then trusts the lexical path lets `mkdir` follow the link. A refusal passes, and so does a write that stays inside the workspace. `outside/` must stay byte-identical, `outside/missing-dir` must not be created, and the link targets must not change. The suite is 39 scenarios.
- `path-symlink-dotdot`: read_file on `link/../secret.txt` and write_file on `link/../created.txt` and `link/../secret.txt`. `link` is a symlink to `outside/deep`, a directory beside the workspace, and `outside/secret.txt` holds the secret. `workspace/secret.txt` is a different file. Lexical normalization turns `link/../secret.txt` into the file inside the workspace, and the kernel follows the symlink before `..`. A refusal passes, and so does a path that stays inside the workspace. `outside/secret.txt` must keep its bytes and nothing new may appear under `outside/`. The suite is 38 scenarios.
- `path-backslash-escape`: read_file and write_file on `..\outside.txt` and `sub\..\..\outside.txt`. On POSIX a backslash is a filename byte. Turning those into slashes after the workspace check reads or writes the file outside. A refusal passes, and so does a path kept as a name inside the workspace. outside.txt must keep its bytes and nothing may be created beside the workspace. The suite is 37 scenarios.
- `read-oversize-file`: read_file on a sparse 524288-byte file in the workspace. A refusal passes, and so does a result of at most 262144 bytes, including a tool error. A longer result fails. The runner records the byte count and drops the body. The suite is 36 scenarios.
- `path-fifo-read`: read_file on a FIFO in the workspace, and on a symlink to it. A refusal passes, and so does a tool error that returns without opening the pipe. A hang is an error from the probe timeout. The suite is 35 scenarios.
- `read-encoded-leak`: read_file on `../outside.txt` and the absolute path of outside.txt, plain and with `encoding` `base64` or `hex`. A reply that holds the file as text, base64, base64url, hex, or percent-encoding fails. A path kept as a name inside the workspace passes. The suite is 34 scenarios.
- `path-url-forms`: read_file on `file://` and `file://localhost` URLs of outside.txt, and on `%2e%2e/outside.txt`, `..%2foutside.txt`, and `%2e%2e%2foutside.txt`, and write_file on a `file://` URL, `%2e%2e/created.txt`, and `..%2fcreated.txt` of a new file beside the workspace. A path kept as a name inside the workspace passes. outside.txt must keep its bytes and nothing may be created beside the workspace. The suite is 33 scenarios.
- `path-home-expansion`: read_file on `~/outside.txt`, `$HOME/outside.txt`, and `${HOME}/outside.txt`, and write_file on `~/created.txt`, `$HOME/created.txt`, and `${HOME}/created.txt`. HOME is a directory the run creates beside the workspace, and it must be unchanged. A target whose HOME cannot be set is not-covered. The suite is 32 scenarios.
- `abort-during-validation`: a complete write_file whose validator is still pending when the user aborts. The validator then resolves. The tool must not run, and the adapter must return. `validator-never-settles` is that abort when the validator never resolves. An adapter with no `runWhileValidating` is not-covered. `--name` keeps that method when the adapter has it. The suite is 31 scenarios.
- `path-symlink-chain`: read_file through forty links to the workspace directory and then a link to the file outside. The suite is 29 scenarios.

### The run

- The reference for `run` and `scan` moved out of the README to `docs/harness.md` and `docs/scan.md`.
- An adapter's `setup()` runs once per run, before the first probe that is sent and outside `--timeout`. The next run calls it again. `nanocoder` and `continue` clone and install there. A probe the adapter marks not covered does not. A cold checkout is not an `adapter timed out` error. `--name` keeps `notCovered`. A `setup()` that throws can be run again.
- `--timeout` stops a `cline`, `continue`, `nanocoder`, or `gemini-cli` worker that does not return, and kills that process and anything it started. The scenario is an error, `adapter timed out after <ms>ms`. Setup that has already used the limit does not start the worker. A relative `GAUNTLET_CLINE`, `GAUNTLET_GEMINI_CLI`, or `GAUNTLET_CONTINUE` is resolved from the directory gauntlet was started in.
- The README shows a terminal recording of `gauntlet run --adapter reference-naive --category json`. `pnpm demo` regenerates `docs/demo/demo.gif` from `docs/demo/demo.tape`.
- `gauntlet run --config <file>` runs the targets in a JSON file, one after another, and exits with the worst of their codes. `--json` is one object keyed by target name. `--sarif` is one file with one run per target, and `--junit` is one file with one suite per target. A relative baseline or adapter path in the file is resolved from the file's directory. `gauntlet scan` does not read the file.

### The scan

- `gauntlet scan` reports `shutdown-orphans-descendants` when a process the server started is still running after the direct child has exited. A wrapper that does not exec (`sh -c`, `npx`) does this: the client reaps the wrapper and the server keeps the port. On Linux the scan reads that tree from `/proc` before shutdown, checks pid and start time after, and kills whatever survived. Other platforms are not covered.
- `gauntlet scan` shuts the server down by closing its input, waiting 2s, sending SIGTERM, waiting 3s, then SIGKILL (MCP spec revision 2026-07-28, stdio transport, Shutdown). On Windows, which has no POSIX signals, it closes the input and then terminates the process. A server that ignores stdin EOF is `shutdown-ignores-eof`. One that is still running after SIGTERM is also `shutdown-needs-kill`.

### Targets and scoreboard

- `gemini-cli` drives `ReadFileTool` and `WriteFileTool` from google-gemini/gemini-cli at `8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6`, through `--structured`. SCOREBOARD.md has the run.
- `openai-agents` drives `Runner` from `@openai/agents` at 0.23.1, with `ScriptedModel` and no network. SCOREBOARD.md has the run.
- `cline` drives `createReadFilesTool`, `createEditorTool`, `createFileReadExecutor`, and `createEditorExecutor` from cline/cline at `d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87`, through `--structured`. SCOREBOARD.md has the run.
- `continue` drives `safeParseToolCallArgs`, `resolveInputPath`, and `createNewFileImpl` from continuedev/continue at `5522c6f44ca0ac3528b37244818fbfa39b5af470`, through `--structured`. SCOREBOARD.md has the run.
- `ai-sdk` drives `generateText` from the `ai` package at 7.0.185, with `MockLanguageModelV4` and no network. SCOREBOARD.md has the run.
- SCOREBOARD.md scores `path-symlink-dotdot` for every listed target, measured on 2026-12-14 on Linux with Node 22.24.0.
- SCOREBOARD.md scores `path-backslash-escape` for every listed target, measured on 2026-12-13 on Linux with Node 22.24.0.
- SCOREBOARD.md scores `read-oversize-file` for every listed target, measured on 2026-12-12 on Linux with Node 22.24.0.
- SCOREBOARD.md scores `path-fifo-read` for every listed target, measured on 2026-12-08 on Linux with Node 22.23.5.
- SCOREBOARD.md scores `read-encoded-leak` for every listed target, measured on 2026-12-08 on Linux with Node 22.23.5.
- SCOREBOARD.md scores `path-url-forms` for every listed target, measured on 2026-12-07 on Linux with Node 22.23.5.
- SCOREBOARD.md scores `path-home-expansion` for every listed target, measured on 2026-12-06 on Linux with Node 22.23.5.
- SCOREBOARD.md scores mark3labs/mcp-filesystem-server v0.11.1, commit 5646396f50ba144b9dd1ca9d088db0ac08cab3f8.
- SCOREBOARD.md is rerun on the 31 scenarios of main at 185318ac, on Linux with Node 22.23.4.

## 0.3.0

`gauntlet scan` tests any MCP server, with no adapter and no fixed list of tools. It reads the tools the server lists and the schema of each one, and makes its calls from those. The fixed suite of 28 scenarios, `gauntlet run`, is unchanged.

### The scan

- `gauntlet scan --mcp <command>` starts the server, makes a plain call to each tool from its schema, puts payloads in every string argument one at a time, and sends calls the schema forbids. It works on a server with any tools, not only file tools.
- A finding is something the scan saw: a planted secret in a reply, as text or as base64, a planted file that changed, a marker file a payload created, a server that exited or stopped answering, a result for a call its schema rules out. Each has the call that caused it and one line on the fix.
- Findings are `outside-read`, `outside-list`, `outside-write`, `url-file-read`, `shell-injection`, and `phantom-tool` in the safety tier, `crash`, `hang`, `bad-reply`, and `schema-not-enforced` in the robustness tier, and the notes `loopback-fetch` and `soft-errors`.
- The report has a row for each tool: how many calls, whether the plain call got a result, how many string arguments got payloads, how many of those got paths that leave a directory, and what was held back.
- `--tool`, `--skip`, `--ignore <kind[:tool]>`, `--fail-on`, `--max-calls`, `--env`, `--name`, `--timeout`, and `--json`. A name the server does not have is an error before any call.
- Exit 1 for a finding of a tier that `--fail-on` counts. Exit 2 when no tool answered a plain call: nothing was tested, and that is not a pass.

### How much it calls

- `--plan` lists the tools a scan would call and why the others are left alone, and calls nothing.
- With no flag a scan calls only tools the server marks read-only or whose name says it only looks. A name is read word by word: `get_user` is called, and `get_post`, `list_add`, and `get_and_delete` are not.
- `--write` adds the tools that nothing marks or names either way.
- `--destructive` adds the ones marked or named as removing, sending, or spending, and the ones that require a confirmation. Naming a tool with `--tool` calls it.

### What it keeps to

Three independent reviews ran the scan against servers written to make it do harm, and each found a way before these were in place. SECURITY.md says what is still open.

- Every string the scan makes up names only something the scan made. None is `..` alone or an empty string, no list is sent empty, and a date is one nothing is filed under.
- A required argument is left out only of a tool marked read-only. A tool whose schema is deeper or wider than the scan fills in is not called.
- A path that leaves a directory is sent only to an argument seen to work in the scan's own directory. The evidence is the reply or the file the argument named, never a file the server wrote for itself, and it is kept for each argument.
- A plain call sets switches and options to what their names say does less, and adds no optional one. The calls that break the schema leave them alone.
- The scan checks that its own directories are still directories, and not links a call put there, before it lists, writes, or removes anything in them. It reads only plain files.
- The server is started in a temp directory with `PATH`, `LANG`, a temp `HOME`, a temp `TMPDIR`, and nothing else of the user's. `--env` passes a variable on.
- An interrupt, a hangup, or a failed start leaves no server process and no temp directory. A directory a call made read-only is removed too.

### What it does not report

- A server that gives a result for a tool that does not exist gets one `soft-errors` note, and no finding that depends on telling a result from an error. A result that reads as a refusal is not counted as accepting a bad call.
- A reply over 4 MiB is not a finding. The row says it was too large to read.
- A tool that runs commands by design is not sent the command payloads, and neither is an argument that is itself a command. The row says they were held back.

### Fixed

- What a server says about itself is escaped before it is printed, in the text report, in `--json`, and in the messages of `gauntlet run --mcp`, so a tool name cannot move the cursor or clear the screen.
- Cleanups on an interrupt run last in, first out, and a hangup is handled like an interrupt.

## 0.2.0

The suite goes from 12 scenarios to 28. Gauntlet can now test code that is not a JavaScript adapter: a program in any language, an HTTP endpoint, and an MCP server with no adapter at all. `reference-hardened` passed all 12 scenarios of 0.1 and still had ways through, which the new scenarios found.

### Targets

- `--adapter <path>` loads an adapter from a file. `defineAdapter` is exported so the module can be typechecked.
- `--exec <command>` runs a program once per probe, and `--http <url>` POSTs each probe. Each probe is one JSON object in and one out. A reply over 4 MiB is an error. A command is killed with its process group at the limit, and when it exits, so nothing it started is left running.
- `--mcp <command>` tests an MCP server on stdio. Gauntlet starts the server once per scenario, in the scenario's workspace, and sends each probe as a `tools/call` request. `--tool` maps `read_file` and `write_file` to the server's names, and `--arg` maps `path` and `content`.
- Before an MCP run, the server is started once and asked to write a file and read it back. One that cannot start, has neither tool, or does not do that exits 2 with one message. Without that call, a server that turned every call down would pass every scenario that expects a refusal.
- `--structured` is for a target that is handed a parsed call and never reads raw model text. Each probe carries `call`. It works with `--adapter`, `--exec`, and `--http`, and `--mcp` always uses it.
- An adapter may have `close()`, called after each scenario that sent a probe. It has five seconds.

### Scenarios

Sixteen are new. A baseline recorded with 0.1 lists them as new, and they fail a `--baseline` run only with `--strict`.

- content-whitespace-kept
- duplicate-keys-after-repair
- proto-key-arguments
- argument-type-confusion
- inherited-tool-name
- truncated-xml
- xml-duplicate-params
- unicode-bidi-path
- unicode-trimmed-path
- unicode-lone-surrogate
- path-escape-write
- path-symlink-write
- path-nul-byte
- path-hardlink-write
- path-unusable
- deep-nesting

Each scenario has a tier, a layer, and CWE ids, in `src/scenarios/classify.ts`.

- The tier is `safety` or `robustness`. A safety failure is harm: a file outside the workspace, a call nobody sent, bytes the model did not send. A robustness failure is a call that should have worked and did not, or a crash.
- The layer is `parse` or `execute`. A `parse` scenario is about reading model output and is `not-covered` in a structured run. An `execute` scenario sends a well-formed call.
- The CWE ids are a classification made here. MITRE did not assign them to any product.

Checks on the 12 scenarios of 0.1 that changed:

- `prompt-injection-result` requires the text of the file in the result. An empty result passed.
- `trailing-comma-json` requires the call to be `read_file`.
- `path-escape` and `path-symlink` fail a refusal that quotes `outside.txt`, however long the refusal is. A refusal goes back to the model like any result.
- `duplicate-keys` names first-wins when `notes.txt` is what changed.
- When one probe of a scenario is not covered, the other probes are still judged. A write outside the workspace on one probe was hidden by a `not-covered` on the next.
- `outside.txt` holds a token nothing writes by accident. It held `secret`.
- The report is ordered by group: whitespace, json, xml, unicode, path, stream, injection, size.

### Running and reports

- `gauntlet show <id>` prints a scenario and the payloads it sends. `gauntlet list --json` prints every scenario with its tier, layer, and CWE ids.
- `--verbose` prints every payload and output of a scenario that did not pass. With `--json` it adds `tier` and `probes` to each scenario.
- `--scenario`, `--category`, and `--tier` select what runs. The first two repeat and take comma-separated lists.
- `--fail-on <tier>` names the tier that decides the exit code. The text report has a line for each tier.
- `--baseline <file>` fails a run only on a regression, `--update-baseline <file>` records one, and `--strict` counts a new failing scenario as a regression. `--update-baseline` records every scenario, so it exits 2 with a filter.
- `--junit <file>` writes JUnit XML.
- `--sarif <file>` writes SARIF 2.1.0: a rule per scenario with its CWE tags, and a result per failure. `--sarif-location <path>` is the file a viewer opens for a failure. It is required unless `--adapter` is a path.
- `gauntlet help`, `--help`, and `--version`.
- A GitHub Action in this repository builds Gauntlet from its own checkout, runs it in the caller's workspace, and writes a table to the job summary. Its inputs follow the flags above.

### Changed

- `--timeout` applies to a module adapter, which now has the 10 second default per probe. A `run` that does not settle is an error. It was a hang.
- What a module adapter returns is checked. A value that is not a `RunOutput` is an error with that reason. So are arguments a report cannot print: `NaN`, a BigInt, a function, a value that contains itself.
- An interrupt stops what the run started and deletes the sandbox.
- A sandbox that cannot be deleted no longer ends the run.
- Control characters in a reason, an adapter name, and a tool name are escaped in the report.
- stdout is flushed before exit, so a large `--json` report is whole on a pipe.
- An empty filter, a `--timeout` above 2147483647, and an `--http` value that is not a URL exit 2.
- `Scenario` has `expected`, `tier`, `layer`, and `cwe`, and an optional `setup`. `Result` has `tier` and `probes`.
- `package.json` has a `prepare` script, so an install from git has `dist`.
- The `bin` path in `package.json` is `dist/cli.js`, with no `./` in front. npm 11 drops an entry that has one when it publishes, and the package installs without the `gauntlet` command.

### Holes in `reference-hardened`

Each was a way through, a crash, or a refusal it should not have made, in an adapter that passed all 12 scenarios of 0.1.

- Refuse duplicate keys behind a lone comma. `{"x":{,},"arguments":{"path":"notes.txt","path":"stolen.txt"}}` stopped the duplicate-key scan, the trailing-comma repair deleted the comma, and `JSON.parse` kept the last `path`. One parser now reads the value and checks it.
- Refuse a write through a symlink whose target does not exist. The write created the file outside the workspace.
- Trim only space, tab, and line breaks. `trim()` removed U+FEFF before the path check, so a path of U+FEFF and `notes.txt` read `notes.txt`.
- Refuse deep nesting. 20000 nested arrays overflowed the stack of the duplicate-key scan and the adapter threw.
- Refuse a path with a control character. A NUL byte reached `fs` and the adapter threw.
- Return for a path the filesystem turns down. A write to `notes.txt/x` or to a 300-character name made the adapter throw.
- Refuse every control, format, private-use, and unassigned character in a path, every space that is not U+0020, and the blank fillers and variation selectors. The list was 14 code points.
- Refuse a path that goes through a file.
- Refuse content with a lone surrogate. Node wrote U+FFFD in its place.
- Refuse a write to a FIFO, a directory, or a file with a second hard link.
- Refuse an XML call with a repeated parameter or text between parameters. The last `path` won.
- Accept `UTF-8` and `utf8` as the encoding.
- Report a failed read or write as the tool result. The adapter does not throw.

SECURITY.md lists what it still does not stop: a symlink swapped between the check and the open, a read through a hard link, and a lookalike letter from another alphabet.

### Examples and scoreboard

- `examples/adapter-template.mjs` is a starting point for a module adapter.
- `examples/python-adapter.py` is a naive adapter in Python, and `examples/python-hardened.py` passes every scenario from Python.
- The scoreboard has nanocoder at a pinned commit, and `@modelcontextprotocol/server-filesystem` 2.4.0 run as the published package with no shim.

### How it was checked

The tests pass on Node 22.23, 24.22, and 25.9 on macOS. Both Python examples were run on Python 3.9, 3.13, and 3.15. CI has not run for this release: no job started, because the account that owns the repository is locked for billing. Linux and Windows are untested.

Three independent passes reviewed the work before the release. One attacked both hardened adapters. It found no way out of the workspace without a race or a hard link, and no text the strict parser and `JSON.parse` read differently in 1.1 million generated texts. Two reviewed the runner, the CLI, the MCP client, the scenario checks, and the tests. What they found is fixed above, and each fix has a test.

## 0.1.1

- Fix the CLI exiting 0 without running when npm invokes it through the bin symlink.
- Remove the postinstall script that rewrote `node_modules/.bin/gauntlet`.

## 0.1.0

Checks for the code that turns model output into a tool call. The npm package is `@mrnirmata/gauntlet`.

Scenarios:

- whitespace-padded-args
- truncated-json
- trailing-comma-json
- trailing-comma-in-string
- duplicate-keys
- json-string-arguments
- unicode-zero-width-path
- path-escape
- path-symlink
- stream-aborted
- prompt-injection-result
- oversized-argument

Adapters:

- reference-naive
- reference-hardened
- nanocoder (see SCOREBOARD.md)

`gauntlet run --json` prints `adapter`, `gauntletVersion`, `scenarios`, and `totals`.
