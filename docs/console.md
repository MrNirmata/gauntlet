# The console

`gauntlet console` serves a page on your own machine over the journals of the other modules. A person sees there what agents, guards and desks did, answers what waits for an answer, and stops things.

The journals stay the record. The console keeps nothing of its own on disk, and what is done from the page goes into the same journal, by the same code, as from the command line.

The code is in `src/console`, and the contract between the server and the page in `src/console/types.ts`.

## Start

```sh
gauntlet console
gauntlet console --state .gauntlet --state ~/.local/state/gauntlet/guard
```

It looks for journals under each `--state`, which is `.gauntlet` when left out, and prints a link. The link works once. The browser that opens it stays signed in for 12 hours, until you sign out, or until the console ends. For a second browser, or after that, start the console again.

| Option         | Without it               | What it does                                                                    |
| -------------- | ------------------------ | ------------------------------------------------------------------------------- |
| `--state`      | `.gauntlet`              | Where to look for journals. Can be given more than once.                        |
| `--port`       | 7433                     | 0 takes a free one.                                                             |
| `--by`         | the user of this machine | The name that goes on record with each action. The page cannot change it.       |
| `--public-key` | none                     | Keys whose checkpoints count when a journal is verified.                        |
| `--host`       | 127.0.0.1                | Any address that is not this machine alone needs `--expose` too.                |
| `--expose`     | off                      | Says that others may reach it. The page and the link are then sent unencrypted. |
| `--allow-host` | none                     | More names a browser may use for it, for a proxy or a name in your own network. |

To look around without an agent of your own:

```sh
gauntlet console demo
gauntlet console --state .gauntlet-demo
```

The demo runs a scripted agent, two scripted evals and a desk over made-up prices through the real modules, and the page says on every view that it is a demo. No model is asked. An answer you give there goes on record, and the run does not go on, because no worker runs behind it.

## What it shows

| Page     | What is there                                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Waiting  | Calls that wait for approval, calls in doubt, principals that are locked out, and desks whose switch is engaged.               |
| Runs     | All runs. One run is a timeline of its model calls, tool calls, decisions with rule and reason, approvals, tokens and cost.    |
| Guard    | Each call that came to a guard, what was decided and by which rule, and what became of it.                                     |
| Evals    | Reports with their intervals, and two compared.                                                                                |
| Research | Studies, what was rejected and by which gate, and the ledger of all trials.                                                    |
| Desks    | Stage, equity, drawdown, positions, limits in force, findings, the switch, and for each order the chain from decision to fill. |
| Journals | Each journal, its head and state, its records, and a check of its chain when you ask for one.                                  |

Every view has an address, so it can be opened again or kept as a bookmark. New records arrive while you look. When the connection breaks, the page goes on from the last event it had. When it was away for more than 1,000 records it loads the view again.

A chart has a table under it, with up to 60 of its points. States have a word and a sign, and the color only repeats them.

A study is shown with what it is: how many trials were made, that the best of them was chosen on the same sample, and which gates it failed. A bundle whose digest does not match, or that says it passed while a gate in it failed, does not count as passed. The page does not compute the study again. `gauntlet research verify` does.

### An approval

What the page shows before the button of a guarded call is what `gauntlet guard approve` prints. It comes from the same code: the arguments, the answers given to the server, the digests of the definition of the tool and of the policy. A part that the guard did not write down, because it was too large or a secret, is named with its size and digest, and the page says that you cannot see all of what you approve.

A yes is for what was on the page. If the call has changed since, it is refused, and the page shows the new one.

While a guard still holds the call, its rule and its effect are not in the journal. The page says "not on record yet" until they are. The reason is there from the start.

## What can be done from it

| Action                 | The same on the command line                    |
| ---------------------- | ----------------------------------------------- |
| Approve or deny a call | `gauntlet agent approve`, `gauntlet agent deny` |
| The same for a guard   | `gauntlet guard approve`, `gauntlet guard deny` |
| Settle a call in doubt | `gauntlet agent settle`                         |
| Cancel a run           | `gauntlet agent cancel`                         |
| Engage the kill switch | `gauntlet risk kill`                            |

Each one runs that command inside the console, with the checks it has there. Sent twice, it is done once.

A process that is running holds the lock on its journal. An action then goes to that process as a request, and without one it is written to the journal at once. For the kill switch the page says which of the two it was. A desk that runs without a monitor on its kill file never picks the request up, and the page goes on showing the switch as not engaged.

What cannot be done from the page:

| Not here                   | Where                                                                            |
| -------------------------- | -------------------------------------------------------------------------------- |
| Release the kill switch    | `gauntlet risk release`, see [risk](risk.md#the-kill-switch)                     |
| Change a limit             | The limits file of the desk, see [risk](risk.md#limits)                          |
| Change the stage of a desk | The command line of the [desk](desk.md)                                          |
| Lift a lockout             | `gauntlet guard unlock <principal> --yes`, see [guard](guard.md#planted-secrets) |

These are the steps that let something go on that was stopped. A stolen session can stop your work and can say yes to a call that waits. It cannot undo a stop.

## What it holds against

A page of another site, open in the same browser. The session cookie is `HttpOnly` and `SameSite=Strict`. Every request of the page also carries a second secret in a header, which no other site can send. A write has to name the console as its origin, and a request that the browser marks as coming from elsewhere is refused, a read too.

A name that is pointed at 127.0.0.1 after the page was loaded, known as DNS rebinding. The `Host` header has to be one of the names of the console.

Someone who finds the link later. The token stands behind the `#`, so it is not sent in a request line, and the page takes it out of the address. It works once. The server keeps digests of its secrets and compares them in constant time.

Text in a journal that was written to deceive. Models, tools, servers and reports write what the page shows, down to the names of tools and principals. The page builds elements from a fixed list and puts text in as text. The content policy allows no inline script, no other origin and no way from a string to markup. Control characters, characters that change the direction of text and characters that show nothing are shown as their numbers.

Secrets in a journal. What looks like a key, or stands under a name such as `password`, is taken out of everything the server sends, by the rules the logs use.

A client that sends too much, too slowly, or does not read. These are the limits:

| Limit                                    | Value              |
| ---------------------------------------- | ------------------ |
| URL                                      | 4,096 characters   |
| Headers                                  | 16 KiB             |
| Body                                     | 64 KiB             |
| Time for headers, and for a request      | 10 s, 15 s         |
| A connection on which nothing moves      | 60 s               |
| Connections, and pages with live updates | 64, 16             |
| A page that does not read its updates    | dropped after 10 s |
| Journals in one console                  | 64                 |

These rules have tests that attack them. 46 of them were also taken out in a copy, one at a time, and a test failed for each. The limit on the number of journals has no test.

## What it does not hold against

- Another program of yours. Whatever runs as you can read the journals, the memory of the console and the profile of the browser, and can run the commands without the page.
- Whoever sees the link before you open it, on your screen or in the scrollback of the terminal. If the link says that it was used before and it was not you, stop the console.
- The network, with `--expose`. There is no encryption. Whoever can read the traffic has your session. A tunnel such as `ssh -L` to a console on 127.0.0.1 is the better way.
- An extension of the browser that may read the page.
- A person who does not read. The page shows the call and cannot know whether it is a good idea. A name in letters that look like others is shown as it is.
- A secret that looks like none. The rules know shapes and names. A password in the middle of a sentence is shown.
- Someone who writes to a journal. The console shows what it says. Verify it, with a key if the checkpoints are signed. A chain without a signature shows damage, and not a rewrite of the whole.
- More than one person. There is one session and one name. Who `--by` is, nobody checks.

## Limits

A page of a list has 50 rows. A run is shown up to 50,000 records, and 200 steps of it at a time. Up to 100 questions are shown, and the page says when there are more.

The records of one stream are listed from the first, because a journal has no way to read a stream from its end.

The list of held calls comes from the guard and can be 2 seconds old on the page. An answer looks again first.

The console reads a journal once when it starts and keeps places in memory, not contents. On an Apple M5 with Node 25.9, over a journal of 1,000,010 records in 90,910 runs, 458 MB on disk, asked over HTTP by one client, in three starts:

|                                 | Median | Slowest |
| ------------------------------- | ------ | ------- |
| From the start to a full index  | 2.5 s  | 2.5 s   |
| The newest runs                 | 1.7 ms | 19.6 ms |
| A page of runs from anywhere    | 6.9 ms | 16.7 ms |
| One run                         | 0.9 ms | 8.7 ms  |
| A page of records from anywhere | 1.1 ms | 8.2 ms  |
| One record                      | 0.5 ms | 2.8 ms  |
| Verify the whole journal        | 4.2 s  | 4.2 s   |

The heap was 87 MB with the index and 19 MB before it. The runs were short, 11 records each. The pages of the guard, the evals and the desks were not measured at this size.

## What was tested

The tests are in `test/console` and use a real socket. The page runs in them against a small stand-in for the document of a browser, so they cover what it shows and sends, and not how it looks. An approval, a denial, a settlement and a cancellation go to a real worker, and the switch to a real gate.

Layout, light and dark, a width of 375 pixels and the keyboard were looked at by hand in one browser with the engine of Chromium. No screen reader was used, and neither Firefox nor Safari was tried.
