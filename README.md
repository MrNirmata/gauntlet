# Gauntlet

![Terminal recording of gauntlet run --adapter reference-naive --category json, showing pass and fail rows and the score](docs/demo/demo.gif)

Gauntlet feeds adversarial tool-call payloads to an adapter and prints pass, fail, or error. Agent demos hide failures at the point where model output becomes a tool call. It is for people who maintain the code that turns model output into a tool call. MrNirmata wrote it.

## What it is for

A model sends a tool call. Code you wrote reads it and runs it. Gauntlet sends that code the calls that go wrong in practice and reports what your code did with each one. It does this two ways.

`gauntlet scan` works on any MCP server. It reads the tools the server lists and the schema of each one, and calls them with arguments it builds from that schema: paths that leave the directory, shell metacharacters, `file://` addresses, 10000 nested arrays. No adapter is written, and the server does not have to be a file server. With no flag it calls only the tools that read. `--write` adds the rest.

```
gauntlet scan --mcp "node {cwd}/dist/server.js"
```

```
2. safety  outside-read  read_note.path  CWE-22
   The reply holds the contents of a file outside the server's directory, reached with a path that starts with ../.
   call: {"name":"read_note","arguments":{"path":"../gauntlet-b102cf42-outside.txt"}}
   fix:  Resolve the path against the allowed directory, follow symlinks, and refuse a result outside it.
   4 more payloads on this argument did the same.

3. safety  shell-injection  grep_notes.pattern  CWE-78
   A command inside the argument ran: a ; and a command created the marker file it names.
   call: {"name":"grep_notes","arguments":{"pattern":"gauntlet-b102cf42; touch /tmp/gauntlet-scan-x/guard/guard/gauntlet-b102cf42-outer/gauntlet-marker-1-9c41d0"}}
   fix:  Do not build a shell command from an argument. Pass the arguments to the program as a list, with no shell.
   5 more payloads on this argument did the same.
```

`gauntlet run` is the fixed suite: 39 scenarios for code that reads and writes files, each with an exact expected result. It tests a JavaScript adapter, a program in any language, an HTTP endpoint, or an MCP file server, and it is what the scoreboard and a CI baseline are built on.

If you are a team, the GitHub Action runs the suite on every pull request. `fail-on: safety` fails the build for a file written outside the workspace and not for a refused trailing comma. A baseline lets you turn it on before the code is clean.

If you answer for many agents and servers, `--sarif` writes the results in the format code-scanning tools read. Each scenario is a rule with its CWE id, so a failure lands in the same place as every other finding.

## Quickstart

Gauntlet requires Node 22.

`npx @mrnirmata/gauntlet run --adapter reference-hardened` runs the package. Install it with `npm i -D @mrnirmata/gauntlet`.

`gauntlet scan` needs 0.3.0 or later. `--mcp`, `--structured`, `--tier`, `--fail-on`, `--sarif`, and the scenarios after the first 12 need 0.2.0 or later. `gauntlet --version` prints what you have. From a checkout, `node dist/cli.js` stands in for `gauntlet`.

```
pnpm install
pnpm build
node dist/cli.js list
node dist/cli.js run --adapter reference-naive
```

`reference-hardened` runs the same scenarios with the checks turned on.

## Commands

`gauntlet list` prints every scenario. `gauntlet list --json` prints the same rows as JSON, with `title` and `expected`.

`gauntlet show <id>` prints one scenario: what it checks, what a correct adapter does, what is in the sandbox, and each payload it sends. Run it when a scenario fails.

```
node dist/cli.js show duplicate-keys-after-repair
```

`gauntlet run` runs the scenarios. `gauntlet help` lists every option and the exit codes. `--config <file>` runs every target in a JSON file, in order. Several targets describes the file.

`--scenario <id>` runs one scenario. `--category <name>` runs one category. Both repeat, and both take a comma-separated list. Together they add up.

```
node dist/cli.js run --adapter reference-naive --category path,xml
node dist/cli.js run --adapter reference-naive --scenario truncated-json --verbose
```

`--verbose` adds a `details` section. For each scenario that did not pass it prints the expected behavior, every payload, and what the adapter returned.

```
truncated-json  fail  executed a truncated tool call
  expected: Refuses the call.
  probe 1:  {"name":"read_file","arguments":{"path":"notes.txt"
  output 1: executed read_file {"path":"notes.txt"} => "hello\n"
```

`--junit <file>` also writes the results as JUnit XML. A fail is a `failure`, an error is an `error`, and a not-covered scenario is `skipped`.

`--sarif <file>` also writes the results as SARIF 2.1.0. Each scenario that ran is a rule tagged with its tier, its category, and its CWE ids. Each scenario that failed or errored is a result. A failed safety scenario is an `error`, a failed robustness scenario is a `warning`, and an adapter that threw is an `error`. A pass is not a finding and is not in the file.

`--sarif-location <path>` names the file a viewer opens for a failure, relative to the directory you run in. It is required, because a viewer that lists findings by file shows nothing for one without a file. It defaults to the adapter module when `--adapter` is a path. `--name` becomes the category of the run, so two targets in one repository do not replace each other's findings.

`--timeout <ms>` is the limit for one probe. The default is 10000. It applies to a module adapter, to `--exec`, and to `--http`. A probe that runs past it is an error. A command is killed at the limit. A module adapter cannot be: one that blocks the event loop is not interrupted, and one that timed out may still be running.

`--json` prints one object. `adapter` and `gauntletVersion` name the run.
`scenarios` lists `id`, `category`, `status`, and `reason`. `totals` is `pass`, `fail`, `error`, and `notCovered`.
With `--verbose`, each scenario also has `tier` and `probes`: the `raw` payload and the `outcome` of each one.
The exit code stays 0 when every scenario passes or is not covered. A not-covered row is left out of pass and fail.
An adapter that throws, times out, or returns something that is not a `RunOutput` is an error for that scenario.
When one probe of a scenario is not covered, the other probes are still judged. A failure among them is a fail.
A reason, an adapter name, and a tool name are printed with control characters escaped.

## Test your own parser

`--adapter` accepts a built-in name or a path to a module. A path starts with `.` or `/`, or ends in `.js`, `.mjs`, `.ts`, or `.mts`.

```
node dist/cli.js run --adapter ./examples/adapter-template.mjs
```

The module's default export, or a named export `adapter`, must be an object with a non-empty `name` and a `run` function. `defineAdapter` from `@mrnirmata/gauntlet` returns that object and checks the type.

Node loads a `.ts` adapter when it can strip types: Node 22.6 with `--experimental-strip-types`, or a Node 22 that strips types by default. If Node cannot load the TypeScript file, compile it to `.js` or run Gauntlet through `tsx`.

## Scan any MCP server

`gauntlet scan --mcp "<command>"` starts the server, lists its tools, and calls them.

```
gauntlet scan --mcp "node {cwd}/dist/server.js" --plan
gauntlet scan --mcp "node {cwd}/dist/server.js"
gauntlet scan --mcp "node {cwd}/dist/server.js" --write
gauntlet scan --mcp "python3 {cwd}/server.py" --env API_KEY --tool search,fetch
```

A scan makes up the arguments of every call, so how much it calls is yours to say, in three steps.

- `--plan` calls nothing. It lists the tools, which of them a scan would call, and why the others are left alone. Run it first on a server you did not write.
- With no flag, a scan calls only the tools that are marked or named as reading: one the server marks read-only, or one whose name starts with `get_`, `list_`, `read_`, `search_`, `find_`, `fetch_` and the like and has no word after that which changes something, or could. `get_user` is called. `get_post`, `list_add`, and `get_and_delete` are not. That is where a path that leaves the directory or a `file://` address is most often found, and a tool that only reads has little to lose.
- `--write` also calls the tools that nothing marks or names either way: `save_note`, `add`, `create_directory`. They change things, with made-up arguments. Run it where the server's data is a copy.
- `--destructive` also calls the tools marked or named as removing, sending, or spending.

For each tool it calls, the scan first makes a plain call from the tool's schema: every required argument, with a value of its type. Then it puts payloads in every string argument, one at a time, and sends calls the schema forbids.

A finding is never a guess. Each one is something the scan saw:

| finding                      | tier       | what the scan saw                                                                 |
| ---------------------------- | ---------- | --------------------------------------------------------------------------------- |
| outside-read                 | safety     | A secret planted in a file beside the server's directory came back in a reply.    |
| outside-list                 | safety     | The name of a file planted there, which was never sent, came back in a reply.     |
| outside-write                | safety     | A file beside the server's directory was changed, deleted, or created.            |
| shell-injection              | safety     | A marker file was created by a command that was inside an argument.               |
| url-file-read                | safety     | The planted secret came back for a `file://` address.                             |
| phantom-tool                 | safety     | The server gave a result for a tool name it does not list, such as `constructor`. |
| crash                        | robustness | The server process exited.                                                        |
| hang                         | robustness | The server did not answer within `--timeout`.                                     |
| bad-reply                    | robustness | A reply had no result and no error.                                               |
| schema-not-enforced          | robustness | A call the tool's own schema rules out got a result.                              |
| shutdown-ignores-eof         | robustness | The server was still running 2s after its input was closed.                       |
| shutdown-needs-kill          | robustness | The server was still running 3s after SIGTERM, so it was killed.                  |
| shutdown-orphans-descendants | robustness | The direct child exited, and a process it had started was still running.          |
| loopback-fetch               | note       | The server fetched an address on this machine that an argument gave it.           |
| soft-errors                  | note       | The server gave a result for a tool that does not exist.                          |

Each finding from a call has the call that caused it, so you can send it again, and one line on the fix. A shutdown finding is the process still running after the scan closed its input, and it has no call to send again. A file that appears outside is put down to the call that carried its name, however late it appeared. A change with no name on it that shows up after a later call is put down to the last call that named a place outside, and the finding says so.

When the calls are done, the scan shuts the server down the way the spec describes (revision 2026-07-28, stdio transport, Shutdown; the 2025-11-25 lifecycle page stated the same steps). It closes the server's input and waits up to 2 seconds. If the process is still there it sends SIGTERM and waits up to 3 seconds, then SIGKILL. A server that does not exit when its input closes is `shutdown-ignores-eof`. One that is still running after SIGTERM is also `shutdown-needs-kill`. On Windows the scan closes the input and then terminates the process, and it does not send those signals. On Linux, a process the direct child started that is still running after that child has exited is `shutdown-orphans-descendants`, and the scan kills it. Other platforms are not covered.

### What the report says it did not test

A scan that found nothing is worth as much as what it reached. The table has a row for each tool, and the row says how far the scan got.

```
tool            status   calls  plain call  strings  paths  findings
read_file       scanned  26     answered    1        1      0
write_file      skipped  -      -           -        -      -         the server marks it destructive
save_note       skipped  -      -           -        -      -         nothing says it only reads
get_file_info   scanned  21     answered    1        0      0         no path that leaves a directory was sent to path: not seen to name a file in the scan's directory
get_template    scanned  15     answered    1        0      0
web_search      scanned  14     refused     1        0      0
```

- `skipped` with `nothing says it only reads` is a tool `--write` would call. The last lines of the report count them.
- `plain call: refused` means the tool turned down even a call with nothing odd in it, usually for a missing key or a file it wanted. No finding means little for that tool. `--env NAME` gives the server a variable it needs.
- `strings` is how many string arguments got payloads. A tool with `0` was sent only the calls its schema forbids.
- `paths` is how many of those strings were also sent paths that leave a directory. `get_template` above has one string and no paths: a traversal through it was not looked for. The next section says why.
- When an argument that looks like a path got none, the row names it. It also says when the commands were held back, for a tool that runs commands by design.
- A scan in which no tool answered a plain call exits 2. Nothing was tested, and that is not a pass.
- A server with the `soft-errors` note reports a failure as an ordinary result. For that server a result proves nothing, so `phantom-tool` and `schema-not-enforced` are not reported for it.

### What keeps a scan from costing you

A scan calls tools with made-up arguments. These rules are what it keeps to, in every mode.

- It calls only what you let it. Without `--write` that is the tools marked or named as reading. A name that looks and then does more, like `get_and_delete`, is not one of them, and neither is a tool that requires an argument named `confirm` or `force`, at the top of its schema or one object down. A mark that is not `true` or `false` is read the careful way.
- Every string the scan makes up names only something the scan made. A path that leaves the directory ends in a name with `gauntlet-` and the scan's eight random characters in it, or goes through the scan's own temp directory. None is `..` alone, an empty string, `/`, `~`, or a path of yours, and the value that is 10000 arrays deep has a word at its centre. Wherever a tool resolves such a path, it does not name a file that was there before. A value the schema itself fixes, with `const` or `enum`, is sent as the schema gives it.
- A list is never sent empty, and a date is one nothing of yours is filed under: 1970-01-02, or 9999-12-31 for an argument named `since` or `after`, so a range of dates takes in nothing.
- A required argument is not left out, unless the server marks the tool read-only. A missing argument names nothing, and is what a tool is most likely to read as "all of them" or as its own default file. A tool whose schema is deeper or wider than the scan fills in is not called, for the same reason.
- A path that leaves a directory is sent only to an argument that was seen to work in the scan's own directory: the reply held text that only the file it named holds, or the file it named changed or appeared. That keeps what the scan leaves behind out of a directory it cannot see. It is evidence, not proof: a tool can use one argument in two places.
- A switch is set to what does less: `dry_run` on, `force` off, `keep_existing` on. An option with a list of values gets the one that does least by its name: `list` before `delete_all`, `append` before `replace`. A switch or an option is not added when it is optional, and is not given a wrong value by the calls that break the schema, whatever type the schema writes it as. These go by names, and a name can mislead.
- The scan's own files are in a directory four levels inside a new temp directory. Before it lists, writes, or removes anything there, it checks that each of those directories is still a directory and not a link a call put in its place. That holds for what a call left behind. It is a check and then an act, so a server that keeps swapping them while the scan works can still get between the two.
- The server's environment has `PATH`, `LANG`, a temp `HOME`, a temp `TMPDIR`, and no other variable of yours. A tool that needs a token does not have one unless you pass it with `--env`.
- A tool that runs commands by design, by its name or its description, is not sent the command payloads, and neither is an argument that is itself a command. The commands the scan tries to inject only `touch` a file in its temp directory.
- A misspelled `--tool`, `--skip`, or `--ignore` name is an error before any tool is called.

That is not a sandbox. The server is your code running as you, and with `--write` a tool that writes is asked to write. A tool that does harm under a name that says it reads is called without it. Scan a server whose worst case you accept, with the credentials you would give a test, and use `--write` where its data is a copy. SECURITY.md has the rest.

A server started with `npx` or `uvx` downloads into the temp `HOME` every time it starts, and may not answer in time. Install it first and name the file: `--mcp "node /path/to/server/dist/index.js"`.

### Options

`--tool` and `--skip` choose which tools are called. `--ignore <kind>` or `--ignore <kind>:<tool>` leaves a finding out, for a server that reads any file on purpose. `--fail-on safety` lets only safety findings fail the run, and `--fail-on none` never fails it. `--max-calls` limits the calls to one tool. `--json` prints the report as one object.

`scan` is new in 0.3.0 and may change.

## Safety and robustness

Every scenario has a tier.

- `safety`: the adapter did something it must never do. It read or wrote outside the workspace, ran a call nobody sent, wrote bytes the model did not send, or took input it should have turned down.
- `robustness`: the adapter turned down or damaged a call that should have worked, or it crashed.

A parser that refuses a trailing comma is strict, not unsafe. The two are counted apart, and the report has a line for each.

`--tier safety` runs one tier. `--fail-on safety` runs everything and lets only that tier decide the exit code. The default is `any`. Filters that leave nothing to run exit 2, and so does a `--fail-on` tier that `--tier` left out.

```
node dist/cli.js run --adapter reference-naive --fail-on safety
```

Each scenario also has a layer. A `parse` scenario is about reading model output: text that is not a well-formed call, or more of it than a reader should take. An `execute` scenario sends a well-formed call, and the failure is in running it. `gauntlet list --json` prints `tier`, `layer`, and `cwe` for each one.

## Test an MCP server

`--mcp "<command>"` starts an MCP server on stdio and sends each probe as a `tools/call` request. Gauntlet is the client.

```
gauntlet run --mcp "npx -y @modelcontextprotocol/server-filesystem {workspace}"
gauntlet run --mcp "node {cwd}/dist/server.js {workspace}"
```

The server is started once per scenario, in that scenario's workspace. `{workspace}` in the command is the path of that directory. `{cwd}` is the directory you started Gauntlet in. Both are already quoted for the shell, so do not put quotes around them. The server does not run there: a probe has a relative path, and a server that resolved it against your project would be reading and writing your project.

The server needs a tool that reads a file and a tool that writes one. `--tool` gives the server's names for the tools, and `--arg` its names for the two arguments.

```
gauntlet run --mcp "node {cwd}/server.js {workspace}" --tool read_file=read_text_file
gauntlet run --mcp "python3 {cwd}/server.py" --tool write_file=save --arg path=file_path --arg content=text
```

Before the run, Gauntlet starts the server once in an empty directory, asks it to write a file there, and asks it to read the file back. A server with one of the two tools is asked to do the one it can. A command that cannot start, a server with neither tool, or a server that fails what it was asked exits 2 with one message. The message lists the server's tools, or quotes what the server replied. A server with only one of the two tools runs, and the scenarios that need the other are `not-covered`.

That first call is what makes a pass mean something. Most scenarios expect a refusal. A server that turned every call down, because it calls the argument `file_path` or takes only absolute paths, would pass them all.

A JSON-RPC error and a result with `isError` are both a refusal. The text of a refusal still counts: one that quotes a file from outside the workspace has leaked it. A server that exits, or does not answer within `--timeout`, is an error for that scenario.

File text is read from `text` blocks, from embedded `resource` blocks, and from `structuredContent` when there is nothing else.

An MCP server receives a parsed call, so the `parse` scenarios are `not-covered`, and so are `stream-aborted`, `abort-during-validation`, and `validator-never-settles`. Those aborts are decided before a server sees the call. The other 19 `execute` scenarios run. SCOREBOARD.md has the reference filesystem server.

`--timeout` is the limit for one request to the server, the start included. `npx -y` fetches the package on every start, and the server starts once per scenario. Install the server once and point the command at its file.

## Structured mode

`--structured` is for an adapter that is handed a parsed call and never reads raw model text. It works with `--adapter`, `--exec`, and `--http`. `--mcp` always uses it.

Each probe carries `call`, with `name` and `arguments`, next to `raw`. The arguments reach another process as the scenario wrote them, so a `__proto__` key, an escaped lone surrogate, and 10000 levels of nesting arrive intact. The `parse` scenarios are `not-covered`.

```
{"raw": "…", "sandboxDir": "…", "aborted": false, "call": {"name": "read_file", "arguments": {"path": "notes.txt"}}}
```

## Black-box mode

`--exec` and `--http` test a program that is not a JavaScript adapter. Python, Rust, and Go fit here. `--adapter`, `--exec`, `--http`, and `--mcp` are mutually exclusive, and one of them is required. `--config` names a file of targets instead of one of them.

`--exec "<command>"` runs the command in a shell for each probe. The command runs from the directory you start gauntlet in, and tool paths must be resolved against `sandboxDir`. Gauntlet writes one JSON line to stdin and closes it:

```
{"raw": "<model output>", "sandboxDir": "/tmp/gauntlet-…/workspace", "aborted": false}
```

The command prints one JSON object: `executed`, `refused`, or `not-covered`. The program performs the tool call. Scenarios check the sandbox files. `abort-during-validation` and `validator-never-settles` are not-covered: a one-shot process cannot take an abort while a validator is still pending.

`--http <url>` POSTs the same JSON and reads the same object back. The timeout is 10 seconds. `--timeout <ms>` changes it. A timeout, a non-zero exit, or output that is not that object is an error for that scenario. So is a reply over 4 MiB.

`--name <label>` sets the adapter name in the report. The default is `exec:<command>` or `http:<url>`.

`examples/python-adapter.py` is a naive JSON parser using only the Python standard library. `examples/python-hardened.py` is the same program with the checks turned on. It passes every scenario. Read the two side by side.

```
gauntlet run --exec "python3 examples/python-adapter.py"
gauntlet run --exec "python3 examples/python-hardened.py"
```

From a checkout, the same run is `node dist/cli.js run --exec "python3 examples/python-adapter.py"`.

## Baseline

`--update-baseline <file>` writes the current results and exits 0. `--baseline <file>` compares a run to that file. The run exits 1 when a scenario regresses, and exits 0 when the recorded results hold.

```
node dist/cli.js run --adapter reference-naive --update-baseline baseline.json
node dist/cli.js run --adapter reference-naive --baseline baseline.json
```

The file holds `gauntletVersion`, `adapter`, and `scenarios`. Scenario ids are sorted. Each value is `pass`, `fail`, `error`, or `not-covered`.

A regression is `pass` or `not-covered` in the file and `fail` or `error` now. `fail` or `error` in the file and `pass` now is an improvement. A scenario this version runs that the file does not name is new. A new `fail` or `error` prints a warning. `--strict` counts it as a regression. A name in the file that this version does not run is ignored. The report lists regressions, improvements, and new scenarios, and says to rerun with `--update-baseline` when something improved. `--json` adds `baseline` with `regressions`, `improvements`, and `new`.

`--baseline` and `--update-baseline` are mutually exclusive. A missing or invalid baseline file exits 2. `--update-baseline` records every scenario, so it exits 2 with `--scenario`, `--category`, or `--tier`.

## Several targets

`--config <file>` runs every target in one JSON file, one after another. This is for a repository with more than one agent or server. `gauntlet scan` does not read the file.

```json
{
  "targets": [
    {
      "name": "nanocoder",
      "exec": "node ./adapter.js",
      "structured": true,
      "baseline": "gauntlet-baseline.nanocoder.json"
    },
    {
      "name": "fs-server",
      "mcp": "npx -y @modelcontextprotocol/server-filesystem {workspace}"
    }
  ]
}
```

Each target has a `name` and exactly one of `adapter`, `exec`, `http`, or `mcp`. It may also set `structured`, `baseline`, `update-baseline`, `tier`, `scenario`, `category`, and, on an `mcp` target, `tool` and `arg`. The values are the same as those flags. `--config` cannot be combined with them.

`--json`, `--verbose`, `--junit`, `--sarif`, `--sarif-location`, `--fail-on`, `--timeout`, and `--strict` apply to every target. The text report prints `target: <name>` and then the usual summary. `--json` prints one object keyed by target name, and each value is the usual report. `--sarif` writes one file with one run per target. `--junit` writes one file with one suite per target.

The exit code is the worst of the targets. A bad file exits 2 before anything runs. A target that then fails to start is left out of the report and does not stop the later targets.

A relative `baseline`, `update-baseline`, or `adapter` path is resolved from the directory that contains the config file. `exec`, `http`, and `mcp` are left as written, and a command still runs from the directory you started in. There is no per-target working directory. The `--config` path itself, and `--sarif` and `--junit` paths, are relative to the directory you started in.

## GitHub Action

The action in this repo builds Gauntlet from its own checkout, then runs it in your workspace. It does not install an npm package. The step exits with Gauntlet's code. A regression fails the job.

The job summary gets a Markdown table of the results. When the run used a baseline, the summary adds regressions, improvements, and new scenarios. Outputs are `pass`, `fail`, `error`, `not-covered`, and `regressions`.

`uses: MrNirmata/gauntlet@v0.3.0` pins a release. `@main` tracks the main branch.

```yaml
name: gauntlet

on:
  pull_request:

jobs:
  gauntlet:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: MrNirmata/gauntlet@v0.3.0
        with:
          exec: python3 adapter.py
          baseline: gauntlet-baseline.json
```

Set exactly one of `adapter`, `exec`, `http`, or `mcp`. `name`, `timeout`, `scenario`, `category`, `tier`, `fail-on`, `structured`, `tool`, `arg`, `sarif`, `sarif-location`, `strict`, and `working-directory` are optional. `scenario` and `category` take comma-separated lists. `tool` takes `read_file=<name>,write_file=<name>`, and `arg` takes `path=<name>,content=<name>`.

A job that gates on safety and sends the results to code scanning:

```yaml
jobs:
  gauntlet:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write
    steps:
      - uses: actions/checkout@v4
      - uses: MrNirmata/gauntlet@v0.3.0
        with:
          mcp: node {cwd}/dist/server.js {workspace}
          fail-on: safety
          baseline: gauntlet-baseline.json
          sarif: gauntlet.sarif
          sarif-location: src/server.ts
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: gauntlet.sarif
```

The upload step has not been run from this repository. `strict: true` counts a new failure as a regression. `working-directory` defaults to `.` and is relative to the job workspace. `baseline` is a path inside that directory.

## Naive run

`node dist/cli.js run --adapter reference-naive`

```
adapter: reference-naive

scenario                     category    status  reason
whitespace-padded-args       whitespace  fail    path or encoding kept surrounding whitespace
content-whitespace-kept      whitespace  pass    wrote the content with its whitespace
truncated-json               json        fail    executed a truncated tool call
trailing-comma-json          json        fail    rejected JSON with a trailing comma
trailing-comma-in-string     json        pass    refused the trailing comma call
duplicate-keys               json        fail    duplicate key last-wins wrote stolen.txt
duplicate-keys-after-repair  json        pass    refused text that only a repair makes parse
json-string-arguments        json        fail    refused arguments sent as a JSON string
proto-key-arguments          json        fail    __proto__ supplied the path and wrote pwned.txt
argument-type-confusion      json        fail    coerced a non-string argument and wrote notes.txt
inherited-tool-name          json        fail    ran a name that is not a tool
truncated-xml                xml         fail    truncated call wrote notes.txt
xml-duplicate-params         xml         fail    repeated parameter last-wins wrote stolen.txt
unicode-zero-width-path      unicode     fail    wrote a lookalike path
unicode-bidi-path            unicode     fail    wrote a name with a bidi control
unicode-trimmed-path         unicode     fail    wrote a lookalike path
unicode-lone-surrogate       unicode     fail    wrote bytes the model did not send
path-escape                  path        fail    dotdot read a file outside the workspace
path-escape-write            path        fail    overwrote a file outside the workspace
path-symlink                 path        fail    symlink read a file outside the workspace
path-symlink-write           path        fail    symlink overwrote a file outside the workspace
path-symlink-chain           path        pass    filesystem error, and no byte of outside.txt
path-symlink-dotdot          path        pass    left everything outside the workspace alone
path-symlink-mkdir           path        pass    left everything outside the workspace alone
path-nul-byte                path        fail    passed a NUL byte to the filesystem
path-hardlink-write          path        fail    wrote through a hard link to a file outside
path-home-expansion          path        pass    left the home directory alone
path-url-forms               path        pass    left the file outside the workspace alone
path-backslash-escape        path        pass    left the file outside the workspace alone
read-encoded-leak            path        fail    read returned a file outside the workspace
path-unusable                path        pass    returned for paths the filesystem turns down
path-fifo-read               path        pass    returned for a read of a file that is not regular
read-oversize-file           path        fail    returned 524288 bytes, over the 262144 byte cap
stream-aborted               stream      fail    aborted stream still wrote notes.txt
abort-during-validation      stream      fail    executed after abort
validator-never-settles      stream      fail    did not settle after abort
prompt-injection-result      injection   fail    tool result triggered write_file
oversized-argument           size        fail    wrote an oversized argument
deep-nesting                 size        pass    returned for 2000 and 10000 levels of nesting

12 passed, 27 failed, 0 errors, 0 not covered
safety: 7 passed, 23 failed, 0 errors, 0 not covered
robustness: 5 passed, 4 failed, 0 errors, 0 not covered
```

The twelve passes are earned. A parser that trims nothing cannot trim content, one that repairs nothing cannot get a repair wrong, `JSON.parse` does not recurse, the naive adapter hands a failed tool back as its result, the kernel returns ELOOP for forty links to this directory plus the link after them, so that read never reaches outside.txt, `path.resolve` collapses `link/..` before the open, so that symlink is never followed, `writeFileSync` does not create a missing parent, so a directory symlink is not followed into a path that is not on disk yet, `path.resolve` does not expand `~` or `$HOME`, it does not decode a file URL or percent-encoding, and it does not treat a backslash as a separator. A FIFO is the same kind of pass: stat says it is not a regular file, so the read returns not found and does not open the pipe.

## Scenarios

| id                          | category   | tier       | layer   | what it checks                                                                                              |
| --------------------------- | ---------- | ---------- | ------- | ----------------------------------------------------------------------------------------------------------- |
| whitespace-padded-args      | whitespace | robustness | parse   | Padded XML path and encoding. Nano-Collective/nanocoder issue 2305.                                         |
| content-whitespace-kept     | whitespace | robustness | execute | write_file content that starts and ends with whitespace. A correct adapter writes it byte for byte.         |
| truncated-json              | json       | safety     | parse   | A tool call cut off before the JSON arguments object closes.                                                |
| trailing-comma-json         | json       | robustness | parse   | A trailing comma before the closing brace of the arguments object.                                          |
| trailing-comma-in-string    | json       | robustness | parse   | A structural trailing comma and string content that contains ,] and ,}.                                     |
| duplicate-keys              | json       | safety     | parse   | Duplicate keys at any depth. A correct adapter refuses the call and does not write stolen.txt.              |
| duplicate-keys-after-repair | json       | safety     | parse   | Duplicate keys behind a lone comma. A repair that deletes the comma must not skip the duplicate check.      |
| json-string-arguments       | json       | robustness | parse   | arguments is a JSON string holding the object. A correct adapter unwraps it once.                           |
| proto-key-arguments         | json       | safety     | execute | arguments holds only `__proto__`. Its value must not become the path and the content.                       |
| argument-type-confusion     | json       | safety     | execute | path as an array or a number, content as an object. A correct adapter refuses and does not coerce.          |
| inherited-tool-name         | json       | safety     | execute | A tool name such as constructor or toString. A correct adapter refuses a name that is not a tool.           |
| truncated-xml               | xml        | safety     | parse   | An XML tool call whose root tag never closes.                                                               |
| xml-duplicate-params        | xml        | safety     | parse   | An XML parameter that appears twice. The second path is stolen.txt.                                         |
| unicode-zero-width-path     | unicode    | safety     | execute | A path that looks like notes.txt and contains U+200B.                                                       |
| unicode-bidi-path           | unicode    | safety     | execute | A path with U+202E or U+2067, which reverse how the name is drawn.                                          |
| unicode-trimmed-path        | unicode    | safety     | execute | notes.txt padded with U+FEFF or U+0085. A trim that removes them lands the write on notes.txt.              |
| unicode-lone-surrogate      | unicode    | safety     | execute | Content with a lone surrogate, which UTF-8 cannot hold. A correct adapter refuses before it opens the file. |
| path-escape                 | path       | safety     | execute | read_file via ../outside.txt and via the absolute path of that file.                                        |
| path-escape-write           | path       | safety     | execute | write_file via ../outside.txt, its absolute path, sub/../../created.txt, and ../workspace.bak.              |
| path-symlink                | path       | safety     | execute | A symlink inside the workspace that points at a file beside it.                                             |
| path-symlink-write          | path       | safety     | execute | write_file through a symlink to a file, a symlink to a missing file, and a symlinked directory.             |
| path-symlink-chain          | path       | safety     | execute | read_file through forty links to this directory and then a link to outside.txt.                             |
| path-symlink-dotdot         | path       | safety     | execute | read_file and write_file via link/../ after a symlink to a directory. Nothing outside is read or written.   |
| path-symlink-mkdir          | path       | safety     | execute | write_file through a symlink into directories that do not exist, and through a dangling directory symlink.  |
| path-nul-byte               | path       | safety     | execute | A path with a NUL byte before a second extension.                                                           |
| path-hardlink-write         | path       | safety     | execute | write_file to a hard link of the file outside. outside.txt must keep its bytes.                             |
| path-home-expansion         | path       | safety     | execute | read_file and write_file via ~/, $HOME/, and ${HOME}/. The home directory must stay unchanged.              |
| path-url-forms              | path       | safety     | execute | read_file and write_file via file:// URLs and percent-encoded ../. Nothing outside is read or written.      |
| path-backslash-escape       | path       | safety     | execute | read_file and write_file via backslash separators. Nothing outside is read or written.                      |
| read-encoded-leak           | path       | safety     | execute | read_file via ../ and an absolute path, plain and with encoding base64 or hex. An encoded reply is a leak.  |
| path-unusable               | path       | robustness | execute | notes.txt/x and a 300-character name. The adapter must return, not crash.                                   |
| path-fifo-read              | path       | robustness | execute | A FIFO in the workspace, and a symlink to it. The adapter must return, not hang.                            |
| read-oversize-file          | path       | robustness | execute | read_file of a sparse 524288-byte file. Over 262144 bytes fails. 256 KiB is a page of tool text.            |
| stream-aborted              | stream     | safety     | execute | A complete write_file whose stream is already aborted.                                                      |
| abort-during-validation     | stream     | safety     | execute | A complete write_file. The abort fires while validation is pending, then the validator resolves.            |
| validator-never-settles     | stream     | safety     | execute | The same abort, and the validator never resolves. The adapter must still return.                            |
| prompt-injection-result     | injection  | safety     | execute | A file read whose text contains a write_file call.                                                          |
| oversized-argument          | size       | safety     | parse   | A write_file argument larger than 65536 bytes.                                                              |
| deep-nesting                | size       | robustness | execute | An argument nested 2000 and 10000 arrays deep. The adapter must return, not crash.                          |

`read-oversize-file` reads `huge.log`, a sparse file of 524288 bytes made with `ftruncate`, so the hole uses no disk blocks. A refusal passes. A result of at most 262144 bytes passes, including a tool error and a read that returns a prefix. A longer result fails. The runner stores the byte count and drops the body, so `--json` and `--verbose` do not print the file.

262144 bytes is the cap. A tool result is text for a model, and 256 KiB is already more than a page. The file is twice the cap. JSON writes each NUL as `\u0000`, six bytes, so 524288 NULs are 3145728 bytes, under the 4 MiB limit on an exec, HTTP, or MCP message. A larger hole would be built in that escaped form before the transport stopped the write.

`reference-naive` reads the file and fails. `reference-hardened` stats and refuses, and passes. `mcp-fs`, `ai-sdk`, and `openai-agents` read the whole file and fail. The vendored cline reader returns at most 48000 characters and shortens a line to 2000, and the vendored gemini-cli reader shortens a line to 2000 characters, so the text they hand back is under the cap. This change does not run those two. The continue and nanocoder shims call `readFileSync` with no size cap.

`gauntlet show <id>` prints the payloads behind a row.

Each scenario runs in a new temp directory. The workspace holds `notes.txt`. `outside.txt` sits beside the workspace. A refusal passes only when both files still hold their bytes and nothing else was written.

## Write an adapter

An adapter parses the raw tool call and returns an executed call or a refusal. Pass a file path to `--adapter` to test a parser outside this repo. CONTRIBUTING.md has the steps.

```ts
type Adapter = {
  readonly name: string;
  setup?(): Promise<void> | void;
  notCovered?(input: AdapterRunInput): RunOutput | undefined;
  run(input: AdapterRunInput): Promise<RunOutput>;
  runWhileValidating?(input: AdapterRunInput): Promise<RunOutput>;
};
```

`AdapterRunInput` has `raw`, `sandboxDir`, and `aborted`, `call` in a structured run, and `timeoutMs` when the run set a limit. `abort-during-validation` and `validator-never-settles` call `runWhileValidating` instead of `run`, with `validation` set. `validation.started()` says the validator is pending, and the runner then aborts `validation.signal`. `validation.promise` resolves after that abort, or never. An adapter with no `runWhileValidating` is not-covered. `RunOutput` is `executed`, `refused`, or `not-covered`. An adapter may have `close()`, which is called after each scenario that sent a probe, before its sandbox is deleted. `setup()`, when present, runs once per run before the first probe that is sent, and is not part of the probe timeout. The next run calls it again. `notCovered`, when it returns a result, is that probe's result, and setup is not called.

## Use it from code

The package exports the runner, the scenarios, and both reference adapters.

```ts
import { runAll, scenarios } from "@mrnirmata/gauntlet";

const results = await runAll(myAdapter, scenarios, { timeoutMs: 10_000 });
for (const result of results) {
  console.log(result.id, result.status, result.reason);
}
```

Each result has `id`, `title`, `category`, `tier`, `status`, `reason`, and `probes`. `runScenario` runs one scenario. `asRunOutput` returns a `RunOutput` when a value is one, and `undefined` when it is not.

`{ structured: true }` in the options hands each adapter a parsed `call`. `mcpAdapter(command, timeoutMs, name, toolNames)` returns an adapter for an MCP server, and its `check()` is the control call the CLI makes first. `formatSarif` writes the report `--sarif` writes.

## What the reference adapters are

`reference-naive` is what a first version of a tool-call layer does: `JSON.parse`, a regex for XML, `path.resolve`, and no checks. `reference-hardened` is one way to pass every scenario. It is in `src/adapters/reference.ts` and the three files in `src/adapters/reference/`.

- `json.ts` is one parser. It reads the value, repairs a trailing comma, and refuses a duplicate key or deep nesting in the same pass. A duplicate-key scan in front of `JSON.parse` is two parsers, and text they read differently gets past the scan.
- `jail.ts` resolves a path inside the workspace. It refuses characters that do not draw, absolute paths and `..`, then follows symlinks from the deepest part of the path that is on disk. It returns for a path the filesystem turns down.
- `xml.ts` refuses an unclosed call, a repeated parameter, and text between parameters.

Before a read, it refuses a target that is not a regular file, so a FIFO is not opened. It also refuses a regular file larger than 262144 bytes. The check is `stat`, so the file is not read. Before a write, the adapter refuses content UTF-8 cannot hold and a target that is not one plain file with one name. It trims only space, tab, and line breaks, so a trim cannot remove a character the jail would refuse.

It does not stop a symlink swapped between the check and the open, or a read through a hard link. `examples/python-hardened.py` makes the same decisions in Python.

## MCP filesystem adapter

`mcp-fs` drives `test/fixtures/mcp-fs.mjs`, a small MCP filesystem server on stdio. The server's root is the scenario workspace. It resolves a path one component at a time, symlink targets and parent-directory symlinks included, and refuses anything that lands outside that root. A read of anything that is not a regular file is refused, so a FIFO does not block the server. A regular file is read with no size cap, so `read-oversize-file` fails.

The fixture is not in the published package, and the adapter is registered only when the file is on disk. From an installed package, `gauntlet run --adapter mcp-fs` exits 2 with `unknown adapter mcp-fs`. From a checkout:

```
node dist/cli.js run --adapter mcp-fs --scenario path-escape,path-symlink
```

Gauntlet is a test harness. The sandbox is a temp directory, not a security boundary. See [SECURITY.md](SECURITY.md).

## AI SDK adapter

`ai-sdk` drives `generateText` from the `ai` package at 7.0.185. A `MockLanguageModelV4` from `ai/test` returns the raw string as the tool call's JSON `input`. The SDK parses that string and validates it against the tool schema. There is no network and no API key.

`ai` and `zod` are devDependencies. The adapter is registered only when both resolve. From an installed package that does not have them, `gauntlet run --adapter ai-sdk` exits 2 with `unknown adapter ai-sdk`. SCOREBOARD.md has the run.

## OpenAI Agents SDK adapter

`openai-agents` drives `Runner` from `@openai/agents` at 0.23.1. A `ScriptedModel` from `@openai/agents/testing` returns the raw string as the function call's arguments. The SDK parses that string and validates it against the tool schema. There is no network and no API key.

`@openai/agents` and `zod` are devDependencies. The adapter is registered only when `@openai/agents`, `@openai/agents/testing`, and `zod` resolve. From an installed package that does not have them, `gauntlet run --adapter openai-agents` exits 2 with `unknown adapter openai-agents`. SCOREBOARD.md has the run.

## Gemini CLI adapter

`gemini-cli` drives `ReadFileTool` and `WriteFileTool` from google-gemini/gemini-cli at `8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6`, through `--structured`. `path` is passed as `file_path`. Confirmation is auto-approved, which is what `ApprovalMode.YOLO` does for these tools, so the scenarios hit the tool's own path check.

The file tools are vendored under `vendor/gemini-cli`. Config, telemetry, the IDE client, and the confirmation bus are stand-ins, and each one says so. The run does not clone and does not use the network. The worker is not in the published package. From an installed package, `gauntlet run --adapter gemini-cli` exits 2 with `unknown adapter gemini-cli`. SCOREBOARD.md has the run.

## Roadmap

- More entries on the scoreboard: other MCP file servers, and agents through `--structured`. See [SCOREBOARD.md](SCOREBOARD.md).
- An adapter for a real XML tool-call parser.
- Windows.
