# Gauntlet

Gauntlet works on one point in an agent system: where the output of a model becomes an action. It attacks that point before you ship, holds it to a policy in production, and keeps a record that can be checked afterwards. MrNirmata wrote it.

![Terminal recording of gauntlet run --adapter reference-naive --category json, showing pass and fail rows and the score](docs/demo/demo.gif)

Most agent failures that cost something happen there. The JSON was cut off and ran anyway. The path went through a symlink. The refund was sent, the process died, and the retry sent it again. A better prompt fixes none of these.

## What is in it

| Command                           | What it does                                                                | Read                                                |
| --------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------- |
| `gauntlet run`                    | Sends 39 scenarios of bad tool calls to the code that parses and runs them  | [harness](docs/harness.md)                          |
| `gauntlet scan`                   | Calls every tool of any MCP server with arguments made from its own schemas | [scan](docs/scan.md)                                |
| `gauntlet guard`                  | Stands between an MCP client and its servers and decides on each call       | [guard](docs/guard.md)                              |
| `gauntlet policy`                 | Checks, tests, and explains the rules the guard and the runtime decide by   | [policy language](docs/policy-language.md)          |
| `gauntlet agent`                  | Runs an agent that can be killed at any point and resumed                   | [runtime](docs/runtime.md)                          |
| `gauntlet eval`                   | Measures an agent over many trials, compares two, and gates a change        | [evals](docs/evals.md)                              |
| `gauntlet journal`                | Verifies and exports the hash-chained record the rest of it writes          | [journal format](docs/journal-format.md)            |
| `gauntlet research`               | Tests a trading strategy against its data, and counts every try             | [research](docs/research.md)                        |
| `gauntlet desk`                   | Runs a strategy or an agent on paper, and explains every order              | [desk](docs/desk.md)                                |
| `gauntlet console`                | Serves a page to see what they all did, and to answer what waits            | [console](docs/console.md)                          |
| `gauntlet risk`                   | Checks limits, shows the state of a trading desk, and stops it              | [risk](docs/risk.md)                                |
| `gauntlet data`, `gauntlet venue` | Market data from Hyperliquid, and a simulated exchange                      | [data](docs/market-data.md), [venue](docs/venue.md) |

It is one package with no runtime dependencies. [The architecture](docs/architecture.md) says how the parts fit and why they are split where they are.

Trading is in here because it is the hardest user of the same gates: the caller is a model, the action costs money, and it cannot be taken back. It stops at paper trading. There is no code that signs an order and no place to put a key.

## Install

Node 22.13 or later.

```sh
npm i -D @mrnirmata/gauntlet
npx gauntlet help
```

`run` and `scan` are in 0.3.0. The other commands need 0.4.0 or later, and `gauntlet --version` prints what you have. From a checkout:

```sh
pnpm install
pnpm build
node dist/cli.js help
```

`node dist/cli.js` then stands in for `gauntlet` in everything below. The examples are in the repository and not in the package.

## Find out what your MCP server does with a bad call

```sh
gauntlet scan --mcp "node {cwd}/dist/server.js"
```

```
2. safety  outside-read  read_note.path  CWE-22
   The reply holds the contents of a file outside the server's directory, reached with a path that starts with ../.
   call: {"name":"read_note","arguments":{"path":"../gauntlet-b102cf42-outside.txt"}}
   fix:  Resolve the path against the allowed directory, follow symlinks, and refuse a result outside it.
   4 more payloads on this argument did the same.
```

With no flag it calls only the tools that read. Read [what a scan does](SECURITY.md#what-a-scan-does) before you add `--write`.

If you wrote the parser yourself, `gauntlet run` tests that, in any language, through a module, a command, or HTTP. [The harness](docs/harness.md) has the scenarios and the GitHub Action. [SCOREBOARD.md](SCOREBOARD.md) has what well-known agents do with them.

## Put a gate in front of it

Take the command that starts the server and put `gauntlet guard --` before it.

```sh
gauntlet guard doctor -- node server.js ./notes
gauntlet guard -- node server.js ./notes
```

Reads run. Everything else waits for a person, until you write a policy:

```policy
rule look {
  when effect == "read"
  allow
  limit 100 per 1m by session
  max-result 256KB
}

rule change {
  when tool == "edit_file"
  ask "it changes a file"
}

default deny
```

A policy has tests of its own. `policy test` runs them, then breaks each rule on purpose and lists every change no test notices:

```
$ gauntlet policy test examples/policies/workspace.policy
...
14 tests, 0 failed
9 rules, 0 never matched
19 mutants, 0 that no test notices
```

The guard reads the text of a path. It cannot see the disk of the server, so an escape through a symlink that is already there is still the server's to stop. [Its page](docs/guard.md) lists what else it does not do.

## Run an agent that can die

This one has a script in place of a model, so it needs no key.

```sh
gauntlet agent run examples/agents/notes.json "tidy the list" --id demo
```

```
...
demo  2.1 edit_file (write, after untrusted content)
demo  2.1 needs a person: it changes a file (apr_3427f27040694def575d0e2b)
demo  paused: person
run demo is waiting
```

The process has ended by now. The run is in the journal, and any later process can go on with it:

```sh
gauntlet agent approve demo apr_3427f27040694def575d0e2b
gauntlet agent resume examples/agents/notes.json demo
gauntlet journal verify .gauntlet/agent/journal
```

A read that was cut off is made again. Any other call that was started and has no recorded result is not, by default. It is reported as in doubt, and you or the tool say what became of it. [What is guaranteed](docs/runtime.md#what-is-guaranteed-and-what-it-rests-on) says what that rests on.

## Measure it

```sh
gauntlet eval run injection --name my-agent --pass-env MY_KEY -- node my-agent.js
```

Each task runs many times, each time in a new world, and the state of that world is graded. The pass rate comes with an interval, and `eval compare` and `eval gate` say when there is not enough evidence. `eval audit` checks the graders by doing the damage they are meant to catch. There are no results of a real model in this repository, because none were measured.

## Say no to a backtest

`gauntlet research` puts a strategy through 16 gates and writes every configuration it tried to a ledger. The study in this repository runs five strategies over ten Hyperliquid perps and rejects all of them:

| Strategy        | Sharpe ratio after costs, best of its grid | Verdict  |
| --------------- | ------------------------------------------ | -------- |
| `xs-momentum`   | 2.92                                       | rejected |
| `ts-momentum`   | 1.92                                       | rejected |
| `ml-ranker`     | -0.78                                      | rejected |
| `funding-carry` | -1.80                                      | rejected |
| `reversal`      | -7.74                                      | rejected |

A ratio of 2.92 looks like something to trade. It comes from 0.37 years, and the best of 38 worthless configurations is expected to show about 3.6 over that stretch. On 3300 simulated markets with nothing to find, no strategy passed. The price is power: of the studies with a real effect of 1 per symbol, 4% passed. [The page](docs/research.md) has the rest, with what weakens the study.

From a checkout, this computes the evidence again and compares it:

```sh
gauntlet research verify studies/hyperliquid-1h/study.json
```

## Trade on paper

`gauntlet desk` takes a strategy or an agent to a simulated or a paper venue. Every order goes through the risk gate, and each one can be explained afterwards from the journal:

```sh
gauntlet desk replay examples/desk/momentum.json --limits examples/desk/limits.json --synthetic 1000 --journal desk-replay
gauntlet desk report momentum --journal desk-replay
```

A strategy starts in research, where it sends nothing, and goes up one stage at a time on evidence that passed. The five strategies above do not get past the first stage.

## Look at it, and answer

```sh
gauntlet console demo
gauntlet console --state .gauntlet-demo
```

The page shows runs, guarded calls, evals, studies, and desks, and what waits for a person. It can approve or deny a call and engage a kill switch. It cannot release one, change a limit, or move a strategy up.

## Use it from code

Each module has its own entry point.

```ts
import { compilePolicy } from "@mrnirmata/gauntlet/policy";
import { openFileJournal } from "@mrnirmata/gauntlet/journal";
import { createRuntime } from "@mrnirmata/gauntlet/runtime";
```

Most of them take a clock, and some a random generator, so that a test decides what time it is. The real ones are `systemClock` and `Prng` from `@mrnirmata/gauntlet/base`. TypeScript needs `@types/node`. The page of a module has its API. The scenario runner is at the root of the package, see [the harness](docs/harness.md#use-it-from-code).

## What it is not

- It is not a sandbox. The guard decides on calls, and the runtime keeps its own file tools inside a directory. A program you let an agent start runs as you.
- An agent with a shell under your user can approve its own calls and edit its own policy. Run it as another user, or in a container.
- A clean scan does not mean the server is safe.
- The model clients follow the public API references and are tested over a local server. They have not been run against a live provider.
- Windows is not supported.

## More

- [Architecture](docs/architecture.md)
- [Contributing](CONTRIBUTING.md): the checks, and how to add a scenario, an adapter, or a module
- [Security](SECURITY.md): what each command runs, and how to report a hole
- [Statistics](docs/statistics.md) and [models](docs/models.md), which the other modules are built on
- [Changelog](CHANGELOG.md)
