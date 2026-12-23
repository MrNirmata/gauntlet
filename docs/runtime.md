# Agent runtime

`src/runtime` runs an agent: it asks the model, runs the tools the model calls,
gives the results back, and goes on until the model answers or a limit is
reached. Every step is a record in the [journal](journal-format.md). A process
that dies leaves a run that another process can go on with.

The claim is this. A run can be killed at any instruction and resumed, and no
side effect is repeated without a record that says so.

## Running an agent

`examples/agents/notes.json` has a script in place of a model, so it runs
without a key.

```
$ gauntlet agent run examples/agents/notes.json "Cross off what is done" --id r1
r1  run of notes for local
r1  asks the model, attempt 1
...
r1  2.1 edit_file (write, after untrusted content)
r1  2.1 needs a person: it changes a file (apr_3fe615120f7c8030d1ce6b64)
r1  paused: person
run r1 is waiting
gauntlet agent show r1 says what it waits for

$ gauntlet agent approve r1 apr_3fe615120f7c8030d1ce6b64
approved apr_3fe615120f7c8030d1ce6b64

$ gauntlet agent resume examples/agents/notes.json r1
r1  2.1 allowed by change: it changes a file
r1  2.1 starts, attempt 1
r1  2.1 finished (execute, 46 characters)
r1  asks the model, attempt 1
r1  scripted/model: 1 tokens in, 1 out, $0.0000, end
r1  completed: finished
The list is up to date.
```

| Command               | What it does                                              |
| --------------------- | --------------------------------------------------------- |
| `run <file> <task>`   | Starts a run and drives it until it ends or waits.        |
| `resume <file> <run>` | Goes on with a run.                                       |
| `list`                | Lists the runs.                                           |
| `show <run>`          | Prints the conversation with decisions, costs, and times. |
| `replay <run>`        | Folds the records again and prints each with its time.    |
| `approve <run> <id>`  | Says yes to a call that waits. `deny` says no.            |
| `settle <run> <call>` | Says whether a call in doubt took effect.                 |
| `cancel <run>`        | Ends a run.                                               |
| `add <agent> <task>`  | Puts work in the queue.                                   |
| `worker <file...>`    | Does the work in the queue until it is stopped.           |

`run` and `resume` exit with 0 when the run completed and with 1 when it failed,
waits, or was left. `worker` exits with 1 when it gave up on some of the work.
Every command exits with 2 when it could not be carried out. `--json` prints one
JSON object. The state is in `.gauntlet/agent`, and `--state` names another
directory.

One process at a time can write to a journal. While a worker holds it,
`approve`, `deny`, `settle`, `cancel`, and `add` leave a request in the
directory `inbox` next to the journal. The worker carries it out and answers.
Without an answer the request is taken back and the command says that nothing
was done.

## The states of a run

A run is a stream `run:<id>`. The state is a fold over its records by one pure
function, `reduce`, and nothing else is stored. The status follows from the
state.

```
queued ----> running ----> completed | failed | cancelled
   ^          |   ^
   |          |   |
   +--drain---+   +---- a person answers ---- waiting
              |                                  ^
              +------ nothing else to do --------+
```

`queued` is a run that no worker holds and that can go on. `waiting` is a run
that only a person can move: a call needs an approval, or a call is in doubt.

A run repeats one step. `step.started` is written, the model is asked, and
`model.responded` is written with the whole response. Then each call of the
response goes through these phases.

```
new --> requested --> authorized --> started --> done
 |          |            ^   ^          |
 |          +--> asked --+   |          v
 |          |      |         +------- doubt
 v          v      v
done       done   done
(rejected) (denied)
```

| Record               | Meaning                                                          |
| -------------------- | ---------------------------------------------------------------- |
| `call.rejected`      | The call cannot be read or does not fit the schema.              |
| `call.requested`     | It can. The digest names the exact call.                         |
| `call.authorized`    | The decision that holds for the call, with its obligations.      |
| `call.denied`        | The policy or a person said no.                                  |
| `approval.requested` | A person has to say yes, until a given time.                     |
| `approval.resolved`  | Who said what.                                                   |
| `call.started`       | Written before the tool is called, with the attempt and the key. |
| `call.finished`      | The result.                                                      |
| `call.in-doubt`      | The call was started, and nobody knows whether it took effect.   |
| `doubt.resolved`     | A person said whether it did.                                    |
| `call.suspended`     | The run it started waits for a person.                           |
| `context.compacted`  | Old steps were replaced with a summary.                          |
| `lease.acquired`     | A worker holds the run. `lease.renewed` makes it longer.         |
| `run.paused`         | The worker let go of the run, and why.                           |

The other records are `run.created`, `model.failed`, `approval.expired`,
`run.cancel-requested`, and `run.ended`.

An event that cannot follow from the state is refused by `reduce`. The driver
puts every event through it before the event is written. Each record carries a
schema version. A record of an earlier version is brought up one version at a
time. A record of a later version, of an unknown kind, or with a field that is
missing, wrong, or not known stops the read with `corrupt`.

## What happens after a crash

A request that was with the model is made again. The tokens it can have used
count against the limits, as `lost`.

A call with `call.started` and no result may have happened. `inDoubt` of the
tool says what to do.

| `inDoubt`   | What happens                                                                    |
| ----------- | ------------------------------------------------------------------------------- |
| `retry`     | The tool is called again with the same `idempotencyKey`.                        |
| `reconcile` | `reconcile` of the tool is asked for the result. Without one, the call is made. |
| `halt`      | The run waits. `gauntlet agent settle` says whether it happened.                |

A `call.in-doubt` record is written first in each case, so a second attempt is
never silent. A call with effect `read` is made again whatever `inDoubt` says. A
call that was started 4 times without an answer waits for a person.

The same three ways hold without a crash, when a tool does not answer in time,
or when it throws. A thrown error does not say whether the tool took effect. A
tool that knows it did nothing returns a result with `isError`, or throws a
`GauntletError` that refuses, such as `denied` or `invalid-argument`.

Before a call is made again, the policy is asked again. The new decision is
written before the call starts, and its timeout, limits, and redactions hold. If
a person approved the call under an earlier decision, that one holds as well.

## What is guaranteed, and what it rests on

A tool is not called before `call.started` is in the journal. This rests on
`append` of the journal: when it returns, the record is there after a crash. The
journal says [what its sync modes hold](journal-format.md) when the power fails.

A tool with `halt` is called at most once, unless a person says that the call
did not happen. A tool with `retry` takes effect once if it honours the
`idempotencyKey`. The key is `<run>:<call>` and is the same for all attempts.
The runtime cannot check that a tool honours it.

Two workers do not both write to a run. Every append names the version of the
stream that it follows, and taking a run is an append. After it no append of the
last worker names the right version. A worker that slept past its lease writes
to the stream before it calls a tool, and so finds out that it was replaced.

An approval holds for one call. It is bound to a digest of the run, the
principal, the call id, the name and the definition of the tool, and the
arguments. A second call with the same arguments needs its own. An approval runs
out after 24 hours by default, and the call has to start before that.

The model is told what was wrong with a call, and a call is never repaired.
Refused are arguments that are not one complete JSON object, that have a key
twice, that do not fit the schema, or that are longer than 64 KiB, and names
that are not in the list of tools. No call of a response that was cut off is
run.

Text that a policy redacts is not stored. The whole text is redacted, and then
it is cut to length. The same holds for error texts and for parts that
`read_result` hands out.

## What is not guaranteed

A tool that is called may still be at work when another worker takes the run. A
process that is stopped between the last look at its lease and the first
instruction of the tool also calls it late. With `retry` both attempts have the
same key, and it is the tool that has to tell them apart. A tool can use the
signal in its context to stop.

Limits on tokens and cost are checked before a request with an estimate of the
input and the most the output can be. A provider that counts more than the
estimate can take a run past its limit by one request.

A result that says it is trusted is believed. Taint follows `untrusted` on the
results. It is for the whole run and never goes away. Nothing traces which
argument came from which result.

Whoever can write to the state directory can approve calls. The inbox is refused
when its group or others can write to it. The name in `--by` is recorded and not
proven. A program that `run_command` starts runs as the same user.

The journal shows a change to a record when it is [verified](journal-format.md).
The runtime does not verify it on each read.

One case comes from reading the code and was not reproduced. A worker loses its
lease on a parent run at the moment a changed policy starts to charge the call
that started the child. One call more than the limit could then get through.

## Limits

| Limit          | Default   | What counts                                                      |
| -------------- | --------- | ---------------------------------------------------------------- |
| `steps`        | 50        | Responses of the model, summaries not included.                  |
| `toolCalls`    | 200       | Calls that were started. Another attempt is not another call.    |
| `inputTokens`  | 2,000,000 | As the provider counts them, and `lost` requests at their most.  |
| `outputTokens` | 200,000   | The same.                                                        |
| `costUsd`      | none      | The same.                                                        |
| `time`         | 1h        | From the first lease. Time spent waiting for a person is not in. |

Limits are checked before a request or a call, and not after. With a limit on
cost, a model whose price is not known is not asked: the run ends with
`cost-limit`. The time a run is not driven counts, except while it waits for a
person.

A run ends with `loop` when the same calls get the same results 3 times in a
row. Cycles of up to 4 steps, such as A, B, A, B, A, B, are found as well.

All of these hold for a run together with the runs it starts, and so do `limit`
and `budget` in a policy. `per session` means the whole tree of runs: the policy
sees the id of the first run as the session in all of them. What a run used is
in its own records, and a run that is started later, or again by the queue,
begins at nothing. A limit that a run cannot count, such as one for each
principal, denies the call.

## Context

A result longer than 20,000 characters is cut in the context, with a note that
says how to read on. The tool `read_result` hands out the rest from the journal.
The journal keeps the first 1,000,000 characters.

When the context is longer than `contextTokens`, 150,000 by default, the model
writes a summary of the older steps. The summary takes their place, after the
system prompt and the task. A cut is made only between steps, so each call keeps
its result. If there is no usable summary, a note says that the steps were left
out.

## Agents that start agents

`agents` in the definition makes a tool of an agent. The run it starts is a run
of its own, `<run>-<call>`. It has its own limits, or what is left of the limits
of its parent if that is less. Children of one run do not run at the same time,
so what is left is known when each begins.

What a child used counts for the parent: steps, calls, tokens, cost, and what
the policy counts. It is written to the parent in `call.finished`, once, however
the child ended. Until then it is in the records of the child, and a process
that dies in between loses none of it. While a child runs, a call in it is
checked against what the runs above it have used as well. If the policy does not
allow the call that started a child any more, or the tool was changed, the child
is cancelled when its parent is resumed. A run that ends for any reason ends its
children first.

Its tools have to be tools of the parent, and the authorizer of the parent
decides on its calls. It starts with the taint of its parent. Cancelling the
parent cancels it. Agents can start agents 2 deep.

## Queue and worker

The queue is a stream in the same journal. A worker takes the work with the
highest priority first, and among equals the oldest. It runs 4 at once, and
`perPrincipal` limits how many of those one principal gets. A run that waits for
a person takes no place. A steady supply of urgent work keeps other work
waiting.

`add` with a `--key` adds the same work once. A run that failed is made again
from the start only when it ended with `model-error` or `internal-error` and no
call that does more than read was ever started. Other failures, and work that
used up its attempts, go to the dead letters. `Queue.revive` puts one back.

A schedule is a cron expression with five fields, in UTC. `missed` says what
becomes of times at which no worker was there: `skip` drops them, `once` makes
one run for all of them, and `all` makes one run for each, up to 100.

Schedules and the dead letters are in the API, `Queue.schedule` and
`Queue.revive`. No command sets them.

An interrupt stops the worker. It takes no new work and gives each run 30
seconds to get to a point where it can be left. Then it tells the tools to stop.

## The definition file

```json
{
  "name": "notes",
  "model": "anthropic/claude-opus-5-6",
  "system": "You keep a list of things to do.",
  "tools": {
    "files": { "workspace": "workspace", "write": true },
    "commands": {
      "directory": "workspace",
      "allow": { "git": { "file": "/usr/bin/git", "begins": ["status"] } }
    }
  },
  "limits": { "steps": 10, "costUsd": 0.5, "time": "10m" },
  "policy": "notes.policy"
}
```

Paths are relative to the file. A field that is not known is an error. [The
policy](policy-language.md) decides on each call. Without one, reads run and a
person decides on the rest.

## Built-in tools

`read_file`, `list`, `search`, `write_file`, and `edit_file` work below one
directory. A path is checked as text and then resolved on disk, and the open is
held to the resolved path. On macOS the kernel refuses a path with a link in it.
On Linux the opened descriptor is asked where it is. The tools do not work on
other platforms. Files are read and written up to 8 MiB. A write goes to a new
file that is then renamed. `.git`, the definition, the policy, and the files it
includes are read-only, and the state directory cannot be seen.

A guarded path that is a link guards every link on the way and the file or
directory it leads to, also when nothing is there yet. The links are followed
again at each check, after a file is opened, and before a new file takes its
place. Names are compared without regard to case, and files by inode, so another
spelling or a hard link to a guarded file is guarded too. When a guarded path
cannot be followed for another reason than that nothing is there, such as a
circle of links, no file can be read or written.

Some gaps are left. On macOS a directory on the path can be swapped for a link
between the check and the rename or the making of a directory. A hard link to a
file outside, or to a file in a guarded directory, is read like any other file.
A `.git` that is a file names a directory, and that directory is not guarded
unless it is in one called `.git`.

`run_command` starts a program from a list without a shell. The program gets the
arguments as a list and only the environment that the definition names. At the
timeout its process group is told to stop, and killed 2 seconds later. The
program is not confined. It can do what the user can do, and it can leave its
process group. It does not work on Windows.

## Tests

`test/runtime/crash.test.ts` runs an agent with tools of all three kinds and an
agent that it starts, against a file journal. The run has 110 points: before and
after each append, and around each side effect. The test ends the run at each of
them, drops everything in memory, opens the journal again, and compares the
result with that of a run that was not interrupted. All 5 side effects happen
once. A second test does this at random points, several times in one run, with
150 seeds. `kill.test.ts` does it to a real process with `SIGKILL`, at 14 points
and at 6 random moments.

In these tests the tool with `halt` is settled by a stand-in for the person who
knows whether the call happened.

`tree.test.ts` runs 25 random trees of agents, three deep, under a limit and a
budget, and ends each at up to 40 of its points. After the restart the first run
has counted what the records of all runs add up to, no limit is passed, and the
outcome is that of the tree that was not interrupted.

`reduce.test.ts` compares the reducer with a second, simpler set of rules on
random events, valid and not. `suite.test.ts` drives the file tools through the
runtime with the scenarios of this repository. Those that test how a call is
found in text are not covered, because the runtime gets calls from the provider.

The clients for providers are run against a local server and not against a live
API. The Linux paths of the file tools were not run: the tests were run on
macOS.
