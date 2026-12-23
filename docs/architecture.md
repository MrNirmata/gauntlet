# Architecture

A model writes text. Some code reads that text as a call and runs it. Everything here is about that step: attacking it, deciding on it, doing it at most once unless a record says otherwise, and proving afterwards what was done.

## The parts

A module is a directory in `src`. It imports from the layers under it, never from its own layer or one above. An empty line below is a border between layers.

```text
src/cli.ts, src/commands.ts      run, scan, and the words that load a module

console       the page over all journals, where a person answers

desk          a strategy or an agent on paper, behind the risk gate

risk          limits, kill switch, reconciliation
evals         trials, graders, comparison, gates
research      backtests, the ledger of trials, the gates that say no

guard         the MCP gateway

runtime       runs, steps, approvals, queue, worker

venue         the simulated exchange
scan          the scanner for MCP servers

policy        the language and its evaluator
journal       the record
models        clients for model providers
market        prices
stats         intervals, tests, corrections
adapters      the code under test in gauntlet run
scenarios     the bad calls it is sent

base          JSON, clock, random numbers, ids, decimals, schemas, secrets
```

`test/layers.test.ts` reads the imports of every file and fails when one goes up or sideways. This is why the journal does not know who writes to it, and why the risk gate cannot come to depend on the strategy it has to stop. The same test fails when `package.json` gets a runtime dependency.

A module has a `types.ts` with its contract, an `index.ts` with what others may use, and a `cli.ts` when it has commands. `base`, `scan`, `adapters`, and `scenarios` are older or smaller and leave some of these out. `src/commands.ts` loads a module when its word is typed, so `gauntlet run` does not pay for the exchange.

## The way of a call

The guard and the runtime are two places for the same gate. The guard stands in front of servers you did not write, and any MCP client can be behind it. The runtime runs an agent of yours. The order is the same in both:

1. Read the call once, strictly. A duplicate key or a cut-off object is an error and is not repaired.
2. Hold the arguments to the schema of the tool.
3. Ask the policy. It answers allow, deny, or ask, and names the rule.
4. On ask, stop. The question goes to the journal and a person answers it, later and from another process if need be.
5. Reserve what the call uses of limits and budgets.
6. Write to the journal that the call starts.
7. Make the call.
8. Write down how it ended, with secrets taken out and the size cut.

Step 6 before step 7 is the point of it. A process can die at any instruction. When it dies between the two, the record has a start and no end, and the next process knows that it does not know. A read is made again. For anything else the default is to stop and ask, unless the tool can look up what became of the call.

An order goes the same way. `src/risk` takes the place of the policy, and the venue takes the place of the tool. An order that got no answer is not sent again.

## Decisions

### One record, and state is made from it

The journal is a file of records, each with the hash of the one before. Runs, decisions, approvals, and risk decisions go in as events. The state of a run is a pure function of its events. There is no database beside it that could say something else.

It costs a disk sync for each call. The [guard](guard.md) and the [journal](journal-format.md) have the numbers. A journal has one writer, so throughput is that of one process.

A hash chain shows that a record was changed. It does not show that the end was cut off, or stop someone who can rewrite the whole file. Signed checkpoints kept in another place do.

### A policy is a language and not code

A policy written in JavaScript can do anything, and so nothing can be said about it. This one can go through a list it is given with `any` and `all`, and has no other loop. The time is part of the call, and there is no network. It always ends, the same call always gets the same decision, and a tool can break each rule and see whether a test notices. The digest of the compiled policy is in every decision, so a record says which rules were in force.

What cannot be decided is refused. A rule that asks for an argument that is not there does not fail open.

### Text from outside marks the session

Once a session has read something that a third party could have written, it is tainted, and a policy can be stricter from then on. The mark stays until the session ends. Nothing follows which argument came from which text. That would be a promise nobody can keep for what goes through a model.

### Time and chance are passed in

A module that needs the time or a random number is given a `Clock` and a `Prng`. A test can then stop the clock, a failure comes back from its seed, and a day at the exchange runs in seconds.

### The strategy and the brake do not know each other

The caller of the risk gate gets four things: ask, place, cancel, and stop. It cannot release the switch, change a limit, or reach the venue around the gate. The gate computes exposure from the worst case of all open orders. It does not take the caller's word for anything.

### No dependencies

What sits between a model and a tool should be readable to its end. The price is code that a library has as well, and it has to be held to those libraries. The schema checker is tested against ajv, and the statistics against values from scipy, numpy, and the others listed in [statistics](statistics.md).

## When something breaks

| What breaks                         | What happens                                                                 |
| ----------------------------------- | ---------------------------------------------------------------------------- |
| The process dies                    | Another one reads the journal and goes on. A call in doubt is not made again |
| The disk is full or fails           | The start of the call cannot be written, so the call is not made             |
| A policy does not compile           | Nothing starts                                                               |
| A tool changes its definition       | The guard refuses it until a person approves the new one                     |
| A tool does not answer              | The outcome is recorded as unknown, and its budget stays spent               |
| The venue does not answer           | The order counts as open until it is seen or known not to exist              |
| Prices stop or come from the future | New orders are refused, and after `staleKillMs` the kill switch goes on      |
| A guarded path cannot be resolved   | The file tools refuse everything until it can be                             |

## Where to add something

- A scenario or an adapter for the harness: [CONTRIBUTING.md](../CONTRIBUTING.md).
- A tool for the runtime: a `Tool` from `src/runtime/types.ts`. Give it an effect that is true in the worst case, and a `reconcile` if it can look up what became of a call.
- A model provider: a `ModelClient` from `src/models/types.ts`, see [models](models.md).
- A risk check: a name in `RiskCheckId`, and a row in the table of [risk](risk.md). A check can only refuse.
- A venue: a `Venue` from `src/venue/types.ts`. The gate and the tests of the simulator see only that type. This repository has no venue that takes real orders, and a change that adds one will not be merged.
- A module: a directory with the three files above, a line in the layers of `test/layers.test.ts`, one in `src/commands.ts`, and one in the exports of `package.json`. The layers test says what is missing.
