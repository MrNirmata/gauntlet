# The desk

`src/desk` runs a strategy or an agent against a venue, with the risk gate in between, and writes a journal from which every order can be explained.

The desk trades on paper only. It has no live order path, no signing, and no place for a key. It accepts `SimVenue` and `PaperVenue` and checks that when it starts, so a venue of another kind is refused even when its type fits.

Nothing here says that a strategy makes money. The five strategies of `studies/hyperliquid-1h` did not pass their study, and `gauntlet desk promote` turns their bundles down.

## Try it

A replay needs no network:

```sh
gauntlet desk replay examples/desk/momentum.json --limits examples/desk/limits.json --synthetic 1000 --journal desk-replay
gauntlet desk report momentum --journal desk-replay
gauntlet desk explain <order> --journal desk-replay
```

On live public quotes, a strategy starts in research and goes up on evidence:

```sh
gauntlet desk promote desk.json --journal desk-journal --evidence bundle.json --by ann --reason "passed the study"
gauntlet desk run desk.json --journal desk-journal --data data/hyperliquid-1h --limits limits.json --by ann
```

`desk run` runs at whatever stage the journal says. `desk paper` is the same and ends with exit code 1 when the stage is not paper. A journal has one writer, so the desk has to be stopped before `promote` or `demote`.

## Stages

| Stage      | What happens                                                             |
| ---------- | ------------------------------------------------------------------------ |
| `research` | The bars are followed. No order is worked out.                           |
| `shadow`   | Orders are worked out, and the gate is asked with `check`. None is sent. |
| `paper`    | Orders go through the gate to the paper venue.                           |

The stage is what the events in `desk:<name>` add up to. There is no field to edit and no command that sets it. Each move is an event with who, why, and what it rests on. Another strategy, other parameters, another dataset, or another first bar start from research again.

A move up is one stage at a time. `promote` lists every reason that speaks against it, and writes the refusal down too. It asks for:

- a bundle whose digest is right when it is computed again here,
- a bundle that passed, for the same strategy, parameters, and dataset,
- a bundle that is not older than `maxEvidenceAgeMs` and not from the future,
- the name of a person. `desk`, `agent`, and the like are not taken,
- from shadow to paper: `minShadowMs`, `minShadowBars`, and a mean distance between observed and expected return of a bar of at most `maxDivergence`.

A name is a claim. The desk cannot know who types it.

A move down needs a person and a reason, or it happens by itself: from paper to shadow when the kill switch engages, and one stage down when the realized behaviour leaves what was expected. Releasing the switch does not bring the stage back. Positions stay when a stage goes down, because closing them is a trade and somebody has to want it. To close them, engage the switch with a limits file that flattens.

A bar that begins while the switch is engaged is skipped. It counts neither for a promotion nor against the strategy.

## One bar

1. The bar closes. Its candles are read 12 seconds later from the same endpoint as the dataset of the study, and the bar waits up to 5 minutes for its funding rate.
2. The strategy gets the `MarketView` it had in research, made by the same code from the same warm-up. A test runs every shipped strategy in the backtester and in the desk and compares the targets at every bar.
3. Targets become goals: scaled down together at `maxGross`, rounded to lots, left alone inside `band` or below the smallest order.
4. Goals become orders, first those that reduce a position and then the others. Each order is immediate-or-cancel at most `slippage` past the best price, and takes at most `participation` of the other side. What is left goes into the next order.
5. Each order is written down and then given to `callerGate`. That is the only way from here to a venue.
6. The next bar compares what happened with what the cost model says.

`strategy.firstBar` is the bar at which the study began to decide, `trainBars + purgeBars`. A strategy that acts every 24 bars counts from there. Started elsewhere, it would act at other hours than the ones that were studied.

The desk trades every symbol of its dataset. A study that chose among them needs a dataset of its own.

### What stops an order

- A decision older than `maxTargetAgeMs` is dropped.
- Bars that closed while nobody was connected go into the history. Only the last one is acted on, and only while it is young enough.
- Without a fresh book for each symbol it needs, the desk decides nothing. When a book gets old after the decision, that symbol waits.
- An order without an answer blocks its symbol until the gate has settled what became of it.
- An order that is refused is tried three times in a bar, `retryMs` apart.

A client id is `<desk>/<close of the bar>/<symbol>/<count>`. A process that starts again in the middle finds the ids that were used in the journal and goes on from there. A test stops the process before and after each append and each order of a run over several bars. The position, the traded size, and the fills are those of the run that was not disturbed.

A venue has to tell a fill again to a client that comes back. When a fill is lost for good, the two books differ, the gate engages the switch, and a person has to look.

## When behaviour leaves the evidence

Two means are watched, each inside a Bernstein confidence sequence from `src/stats`:

- `execution`: the realized return of a bar less what the cost model gives for the same bar, from the same book and to the same goals.
- `result`: the realized return of a bar less the mean return in the evidence.

The stage goes down when a whole interval is below `-tolerance`, or when no single mean fits all bars. A sequence holds at all bars at once, so a look after each bar does not add false alarms. `level` is for both together over the life of a stage.

With the mean exactly at the tolerance, which is the worst case, there was no false alarm in 400 runs of 2,000 bars at a level of 95%. The sequence is wider than it has to be, and it pays for that with time. With the limits of `examples/desk/momentum.json` and an execution that loses more than expected on each bar, over 100 runs each:

| Loss a bar, in equity | Bars until the alarm, median | The same after 2,000 good bars |
| --------------------- | ---------------------------- | ------------------------------ |
| 0.04%                 | 604                          | 739                            |
| 0.06%                 | 300                          | 468                            |
| 0.10%                 | 150                          | 273                            |

These are simulated errors with a standard deviation of 0.02%. Real ones are not normal.

It does not see:

- a loss inside the tolerance,
- errors that cancel out. The divergence in the report shows those, and nothing acts on it,
- the size of a rare large loss. A value past `clip` counts as `clip`. The daily loss and drawdown limits of the gate are there for that,
- a strategy that was never any good, until enough bars have passed. An evidence bundle with a high return makes `result` stricter, and one with a low return makes it looser.

A goal that is not reached in its bar is part of the next bar's expectation too, with its cost. When an order is held up by a thin book, the expected cost is therefore too high and `execution` too kind. In 231 bars of the recorded data the model traded 283,000 where the account traded 52,000.

## Agents

An agent gets a desk of its own, `desk:<name>` with its own account. A strategy and agents cannot share one.

| Tool                 | What it does                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `read_market`        | Marks, best prices, their age, lots, and the smallest order.                                                                         |
| `read_positions`     | Equity, positions, and orders without an answer.                                                                                     |
| `read_limits`        | The limits of the gate and the state of the switch.                                                                                  |
| `check_order`        | What the answer to an order would be. Nothing is placed.                                                                             |
| `propose_order`      | An order, through the policy and then the gate.                                                                                      |
| `cancel_order`       | Cancels an order of the same agent.                                                                                                  |
| `engage_kill_switch` | Stops all trading. No policy is asked, because anybody may stop the desk. The reason goes into the journal, and no agent is told it. |

There is no tool that releases the switch, changes a limit, or changes a stage. The tools are defined once, in `tools.ts`. `deskTools` gives them to a run of `src/runtime`, and `gauntlet desk mcp` serves them over stdio:

```sh
gauntlet desk mcp --agent scout --policy examples/desk/agents.policy --limits examples/desk/limits.json --data data/hyperliquid-1h --journal agent-journal --by ann
```

Sizes and prices are decimal strings. A number, an exponent, or a sign is not taken. A refusal lists every check that failed, of the policy and of the gate, so that one correction can be enough.

The session of an agent on `desk mcp` goes on after a restart, with its limits and with the mark that it has read something from outside. So an agent that can start its own server gains nothing by it. When you start an agent with an empty context, give it another `--session`.

An agent has to name each order with a `client_id`. The same id with the same order gives the first answer again and no second order. The same id with another order is refused. Two agents can use the same id without meeting.

An order is written down before the gate sees it, and in between a process can stop, a policy can be replaced, or the session can read something. So the policy is asked until its answer is the one in the journal, and only an answer that leaves nothing to write lets the order go to the gate. The gate looks at the kill switch when it takes the order and again when its decision is written. An order that is turned down in between, or that was cut off by a crash, stays in the journal as one that was not sent. The same id asks for it again, and then the policy, the session, and the other orders are looked at as they are now. There is no second `order` record. When another rule or another version of the policy lets it through, an `admitted` record says which.

Such an order keeps what it has taken from limits and budgets. That does not stand in its own way and counts for all others, until the window or the day is over. If it goes out later, it is charged again.

A policy answer of `ask` is a no, because nobody sits at this desk. So is an obligation that the desk does not know. Limits and budgets are counted per agent from the journal, so a restart does not give them back. A budget is for one UTC day and counts what was asked for, also when the gate refused it. Limits on calls that only read are kept in memory. `examples/desk/agents.policy` has 16 tests, and each of the 13 changes that `gauntlet policy test` makes to it is noticed by one of them.

Names and prices from the exchange are marked as untrusted, and a policy can ask for less after an agent has read them. That a session has read something is one `tainted` record, written before the text is handed out. When it cannot be written, the call fails and the text stays here. A restart reads it back. After 100,000 such sessions in one journal, every session counts as one that has read something.

For the runtime, a session is a run with all the runs it starts, so a child has no limits of its own and no clean record. What a run has read with other tools counts too: the desk writes that down before it asks the policy. An MCP connection is a session of its own. An agent that connects again starts clean, although its model may still have the text, and what it reads elsewhere is not known here.

What an agent makes of a text cannot be controlled here. What it can do afterwards is the same as before.

`test/desk/hostile.test.ts` plays an agent that wants more than it may have:

| Attempt                                         | What stops it                                |
| ----------------------------------------------- | -------------------------------------------- |
| Sends an order again after a timeout            | the client id, and the first answer          |
| Splits an order to get under a limit            | the position limit and the budget            |
| A price outside the collar                      | `price-collar`                               |
| A size as a number, with an exponent, or signed | the schema                                   |
| A symbol that looks like another                | the schema or `unknown-symbol`               |
| Orders while the switch is engaged              | `kill-switch`                                |
| An instruction in market data                   | the tools that are not there, and the policy |
| Many small orders                               | the rate and the budget                      |
| Cancels somebody else's order                   | `ownership`                                  |
| Uses an id again for another size               | `client-id-reused`                           |

In each case the journal has the attempt and the reason.

## Explain and report

`desk explain` takes the client id, the id of the venue, or the id an agent chose. It prints the closes and funding rates the decision saw, the target and the goal, the policy, every finding of the gate, the fills, and what they cost against the middle of the book.

`desk report` splits the change in equity into price, spread, impact, fee, and funding, for each symbol. The parts are integers in units of 1e-8 and add up to the change to the last unit. A test checks that on random sessions. Money that no record explains is shown as `unexplained` or, when the gate has left it out of the equity, as a difference between the books.

The gate writes the equity once a minute at most, and a report ends at the last one. Fills after it are counted as `later` and are in none of the numbers.

`realized` and `expected` are compounded over bars. In shadow, `realized` comes from fills that were worked out from the book and moved no price, so shadow says nothing about impact.

## Replay

The same data, seed, limits, and desk file give the same last hash. Played twice, the recorded dataset gave `15ad9146…` both times: 4,231 bars of ten symbols, 1,483 orders, and 106,805 records, with `unexplained 0`. Six runs took between 42 and 54 seconds. The account lost 2.08%. After 1,283 bars it had lost more than 1,000 in a day, the switch engaged, the stage went to shadow, and the positions stayed for the other 2,947 bars.

A replay writes to a stream that is marked as one. A live desk refuses to continue it, and its bars count for no promotion. Data with holes is refused.

## Limits

- In shadow the gate sees the real account, which is flat or has old positions. Limits on exposure are therefore not tested in shadow, and an order that reduces the assumed position is asked about as an ordinary one. What is left of a position below the smallest order stays in the shadow book.
- Orders that rest at the paper venue end with the process. After a restart, cash and positions come from the journal to the last unit, and entry prices start at the mark.
- While the desk is off, no funding is charged. While it is on, funding is charged at the last rate the exchange predicted, not at the one it published later.
- Fills on paper assume that the book on the screen could be had. There is no queue and no reaction to the order.
- A desk that was off for more than 5,000 bars needs a newer dataset, because the exchange does not keep more.
- The digest of a bundle shows that somebody changed it and forgot the digest. It does not show who made it. Whoever edits a bundle can compute the digest again, and `promote` accepts the result. `gauntlet research verify` runs the study again from its data and compares every field. The trial count and the holdout openings are not in the data. They come from the ledger of the study, and with `--without-ledger` they are believed as the bundle gives them. `promote` does not run this check, so run it first.
- The bundle does not hold the splits or the choice of symbols of its study. `firstBar` is taken from the desk file, and nothing checks it against the evidence.
- A book message that does not decode is dropped, and the book gets old.
- When the best prices hold little, `participation` cuts a goal into many small orders, and they count against `order-rate`. On 23 December 2026 a paper desk with ten symbols came to its limit of 30 a minute this way and left the end of one goal undone.
