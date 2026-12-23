# Risk

`src/risk` stands between whatever wants an order and the venue. It does not
know who asks or why. It sees the order, the account, and the market, and it
holds when the caller is wrong or hostile.

```ts
import {
  callerGate,
  loadRiskConfig,
  openRiskGate,
  runMonitor,
} from "@mrnirmata/gauntlet/risk";

const config = await loadRiskConfig("examples/risk/limits.json");
const gate = await openRiskGate({ venue, journal, clock, config, by: "ann" });
const watching = runMonitor(gate, { clock, intervalMs: 1000, signal });

const caller = callerGate(gate); // for the strategy or the agent
const { decision, order } = await caller.submit(request);
```

`callerGate` can ask, place, cancel, and engage the kill switch. It cannot
release the switch or change a limit, and it does not hand out the venue. Give
nothing else to a strategy.

An approved decision without an `order` means that the venue did not answer.
The order may exist. Nothing sends it again.

## What a decision is made from

All of it is read in one turn, with no wait in it. The approval reserves the
size of the order in the same turn, so of two orders that come at once the
second one sees the first. Then the decision goes to the journal. Only when it
is durable, the switch is still released, the limits are the same, and the
decision is younger than `maxMarketAgeMs`, the order goes to the venue.

Every check runs, also after one has failed. A check that cannot get what it
needs, or that throws, says no.

Exposure is the worst case. Nobody knows which open orders will fill, so each
symbol has a range:

```text
high = max(venue position, position by the fills) * mark + value of all open buys
low  = min(venue position, position by the fills) * mark - value of all open sells
worst = max(|high|, |low|)
```

An open order is one that is approved, sent, unanswered, resting, or waiting
for its trigger, and also any order at the venue that nobody here approved. The
value of an order is what is left of its size times the highest of its price,
the mark, and its trigger price. The order that is asked about is in the range.

`equity after costs` is the equity, less what all open orders and this one lose
when they fill at their own price, less `feeRate` on their value. The equity is
the lower one of the two when the venue and the fills disagree.

## The checks

Amounts are in quote currency. Fractions are 0 to 1. A check passes at its limit
unless the table says otherwise.

| Check                  | What is measured                                                                                              | Limit                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `kill-switch`          | the switch is released                                                                                        |                                    |
| `stale-market`         | \|now - time of the book\| in ms, for the symbol and everything held or open; mark against book               | `maxMarketAgeMs`, `priceCollar`    |
| `stale-account`        | \|now - time of the account\| in ms                                                                           | `maxAccountAgeMs`                  |
| `unknown-symbol`       | the venue lists exactly this name                                                                             |                                    |
| `malformed-order`      | types, ranges, unknown fields, price and size grid, smallest notional                                         |                                    |
| `duplicate-order`      | the client id is new to the gate and to the venue                                                             |                                    |
| `price-collar`         | \|price - from\| / from, where from is the trigger price or the mark; a trigger that would fire at once fails | `priceCollar`                      |
| `order-notional`       | size \* max(price, mark, trigger)                                                                             | `maxOrderNotional`                 |
| `order-participation`  | (size + size in flight on this side) / size on the other side within the collar                               | `maxParticipation`                 |
| `order-rate`           | approved orders in the last 60 s, with this one                                                               | `maxOrdersPerMinute`               |
| `position-notional`    | worst of the symbol; a reduce-only order also has to fit into the position                                    | `maxPositionNotional`              |
| `gross-exposure`       | sum of worst over all symbols                                                                                 | `maxGrossExposure`                 |
| `net-exposure`         | max(\|sum of high\|, \|sum of low\|)                                                                          | `maxNetExposure`                   |
| `leverage`             | gross exposure / equity after costs                                                                           | `maxLeverage`                      |
| `concentration`        | worst of the symbol / max(`concentrationFloor`, that + the least the other symbols can come to)               | `maxConcentration`                 |
| `daily-loss`           | equity at 00:00 UTC - equity after costs; fails when reached                                                  | `maxDailyLoss`                     |
| `drawdown`             | (peak - equity after costs) / peak; fails when reached                                                        | `maxDrawdown`                      |
| `portfolio-var`        | one-day 99% loss of the worst portfolio / equity after costs                                                  | `maxVar`                           |
| `liquidation-distance` | smallest move, as a fraction of the mark, that takes the equity to the maintenance margin                     | `minLiquidationDistance`, at least |
| `open-orders`          | open orders, with this one                                                                                    | `maxOpenOrders`                    |
| `reconciliation`       | the two books agree                                                                                           |                                    |

A concentration limit without a floor refuses the first position of every
account, because one position is all of the exposure. `concentrationFloor` is
the gross exposure below which the share is taken of that amount instead.

### Liquidation distance

The venue asks for a maintenance margin of half the initial margin at the
highest leverage of the instrument, so `m = |value| / (2 * maxLeverage)`. The
spare equity is the equity after costs less the margin of all symbols at their
worst. Three kinds of move are tried: each symbol alone against its position,
all prices down, all prices up. The distance is the spare equity over what the
account loses per unit of the move, the change of the margin included. The
liquidation price that the venue names for a position counts too when it is
nearer.

### Value at risk

The gate takes the larger of two methods, over the corners of the ranges above.
With more than four symbols that have open orders it adds the symbols up with
no offset, which is never less.

| Method              | How                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Parametric          | the larger variance of an EWMA and a Ledoit-Wolf covariance, with a Cornish-Fisher quantile that is never below the normal one |
| Filtered historical | the past results of today's portfolio, each scaled from the volatility of its day to that of now                               |

Steps shorter than a day are scaled by the square root of time.

A symbol without a usable history loses `assumedMove`, added to the rest with no
offset. A history is not usable with fewer than `minReturns` returns, when it
ends more than `maxHistoryAgeMs` ago, and when it ends in the future. The
smallest `minReturns` that is accepted is 100. The finding says which symbols
were assumed.

The test of the coverage takes 2,000 days of two correlated symbols with
clustered volatility and heavy tails. 20 losses past a 99% value at risk are
expected. There are 28 past the filtered one, 3 past the parametric one, and 3
past the larger. On heavy daily tails the parametric method is far too high. The
gate prefers that side of the error.

`backtestVar` gives the tests of Kupiec and Christoffersen for a series of your
own.

## An order that strictly reduces

An order strictly reduces when all of this holds:

- It is well formed and marked reduce-only.
- It is against the position.
- Its size and that of every open order on its side are together no larger than
  the position.
- That is so for the position by the venue and for the position by the fills.

However the fills fall, the position then ends between zero and where it is
now. Such an order passes `position-notional`, `gross-exposure`, `leverage`,
`concentration`, `daily-loss`, `drawdown`, and `liquidation-distance` when the
account is over them. It passes `net-exposure` and `portfolio-var` over the
limit when it does not raise them: closing one leg of a hedge can. It passes
`open-orders` when it is `ioc`.

It is still held to everything about itself: notional, collar, participation,
rate, fresh data, and a new client id.

A reduce-only order that does not fit is refused. A stop and a take-profit that
are each as large as the position do not both fit.

## The kill switch

```text
              a cause, or a person
   released ------------------------> engaged
      ^                                 | cancel all, look, flatten if declared,
      |                                 | look again, until the venue shows
      |                                 | that nothing is left
      +---------------------------------+
        release(by), and no cause holds,
        and no order is open or in doubt
```

| Cause            | When                                                                                                 |
| ---------------- | ---------------------------------------------------------------------------------------------------- |
| `person`         | `kill(reason, by)`, the command line, or a caller                                                    |
| `drawdown`       | `maxDrawdown` is reached                                                                             |
| `daily-loss`     | `maxDailyLoss` is reached                                                                            |
| `reconciliation` | an order or a fill that nobody here approved, at once; any other difference after `reconcileGraceMs` |
| `stale-data`     | no fresh price, or no readable account, for `staleKillMs` while something is held or open            |
| `venue-errors`   | `maxVenueErrors` failed calls within `venueErrorWindowMs`                                            |
| `liquidation`    | the venue liquidated something                                                                       |
| `journal`        | an append failed; this one holds until the gate is opened again                                      |

The switch holds in memory before the record is written. The record makes it
survive a restart, and a gate that opens on it goes on cancelling.

An order that was approved and not sent when the switch engages is not sent. One
that was already on its way is cancelled when it arrives. The attempts go on
with pauses from 1 s to 30 s. Each time the picture changes, a `wind-down`
record says which orders and positions are left and what went wrong.

Positions stay open unless `flattenOnKill` is set or a person calls
`flatten(by)`. Flattening is the one way to trade under an engaged switch. The
gate makes those orders itself. They are reduce-only and `ioc`, no further from
the mark than `flattenSlippage`, and they go through the same checks and the
same journal. Only the rate limit and the disagreement of the books do not hold
them back. When there is nobody to trade with inside that distance, the position
stays and the record says so.

Cancelling takes the stop orders too. With `flattenOnKill` off, an engaged
switch leaves positions without their stops.

`release` needs the name of a person. A drawdown does not go away on a flat
account, so `acceptDrawdown(by, approvedBy)` starts a new peak, and that takes
two people.

## Equity

The peak and the equity at the start of the UTC day are in the journal. The
equity of the day before and the first one of the new day are both estimates of
the value at midnight, and the higher one counts.

A deposit or a withdrawal shows up as a difference between the books, and new
orders wait until `recordTransfer(amount, by)` explains it to the last unit.
Until then a deposit raises no peak and a withdrawal counts as a loss. A
recorded transfer leaves the loss of the day at the same amount and the drawdown
at the same fraction.

## Reconciliation

The gate keeps a second book from the fills and funding payments it hears, and
compares it with the account of the venue each time it looks. There is no
tolerance.

| Difference          | Meaning                                                                                    | Kill switch              |
| ------------------- | ------------------------------------------------------------------------------------------ | ------------------------ |
| `missing-fill`      | the venue has filled more or less of an order than was heard                               | after `reconcileGraceMs` |
| `unknown-order`     | an order or a fill that nobody here approved, or another order under an approved client id | at once                  |
| `position-mismatch` | the sizes differ by more than missing fills explain                                        | after `reconcileGraceMs` |
| `balance-drift`     | the sizes agree and the money does not                                                     | after `reconcileGraceMs` |

Any of them holds back new orders at once.

`adopt(by, reason)` takes the account of the venue for the truth, under an
engaged switch and with no open orders. Money that is there without a reason
counts as a transfer, and money that is missing as a loss. Fills that happened
while no gate was running need this, because a venue does not send them again.

## Orders without an answer

After a timeout, or any other error, the reservation stays. The gate looks the
order up by its client id each time it looks at the venue. It gives the order up
when the venue has not shown it for `orderSettleMs`. An order that turns up
later than that is an `unknown-order`.

## Limits

[`examples/risk/limits.json`](../examples/risk/limits.json) is a file for an
account of 100,000. Comments are allowed. Unknown fields, missing fields, and
variables from the environment are refused. So are limits that contradict each
other: order, position, net, and gross have to rise in that order, for instance.

The digest of the file is in every decision. A change goes through
`proposeLimits`, also when a gate opens with another file than the last one.
What is tighter holds at once. What is looser waits for `looseningDelayMs` or for
`approveLimits(digest, by)` from a second person. There is one proposal at a
time, and a new one replaces it.

## The journal

Everything is in the stream `risk:main`, or `risk:<name>`. Each decision has the
order, all inputs, the findings, and the digests of the limits and the return
history. `replayDecisions(journal)` takes every decision again and reports each
finding that comes out differently. The limits, the history, and the state of the
switch come from their own records.

Two gates on one stream would each count only their own orders. The second one to
write is refused, and stops.

## The monitor

`runMonitor` looks at the account once per interval, between orders. It engages
the switch, applies limits that are due, and writes a `breach` record when the
market has taken the account over a limit. A breach alone cancels nothing. With
`killFile` it also looks for a request next to the journal.

`openRiskGate({ metrics })` fills a `MetricRegistry`. The names start with
`gauntlet_risk_`.

## Stress and size

`runStress` puts positions through the scenarios of the file. Two more are always
there: every symbol makes its own worst day in one direction, and every position
is on the wrong side. Neither relies on a correlation.

`volatilityTarget`, `fractionalKelly`, and `sizeOfShare` propose a size to the
layer above. `fractionalKelly` multiplies the stake by `t^2 / (1 + t^2)`, where
`t` is the mean over its standard error, then by the fraction, and then caps it.
The gate does not know them.

## Command line

```text
gauntlet risk check-limits <file> [--journal <dir>]
gauntlet risk status  <dir> [--limits <file>]
gauntlet risk kill    <dir> --by <person> --reason <text>
gauntlet risk release <dir> --by <person> [--accept-drawdown-with <person>]
gauntlet risk stress  <dir> [--limits <file>]
gauntlet risk replay  <dir>
```

All of them take `--name` and `--json`. They exit with 0 for yes, 1 for no, and 2
for a question that could not be asked.

A running desk holds the lock on its journal. `kill` then leaves `<dir>.kill`,
which the monitor picks up. A desk without a monitor on that file does not see
it. `release` works only on a desk that is not running, from what the journal
says. The next gate looks at the venue and engages again if it has to.

## What this layer cannot do

- It believes the venue. A venue that lies about the mark, the book, and the
  account at the same time is not found out. A mark that leaves the book is.
- It cannot take back a fill. A price that jumps past a limit is a loss past the
  limit, and the drawdown at which the switch engages is not the one at which the
  account ends.
- It relies on the venue to keep a reduce-only order from opening a position.
- The contract gives the mark price no time. Only the age of the book is checked.
- It sees the highest leverage of an instrument and not its margin tiers. The
  extra margin of a tier that the account is already in is counted. A tier that
  the next order enters is not.
- An order that arrives after `orderSettleMs` has given its room away. It is found
  as an `unknown-order` and cancelled, and it may have filled by then.
- Client ids are remembered for the last 50,000 finished orders.
- A name is a claim. Whoever can call `release` can type any name. Two people are
  two different names and nothing more.
- Anyone who holds the venue object or the account keys goes around it. It notices
  afterwards.
- Refused orders and dry runs are written too. A caller that floods the gate fills
  the disk, and a full disk engages the switch.
- Without `runMonitor` nothing looks at the account between orders.
- Whoever can write the journal without breaking its hashes, or can restart the
  process with another journal, decides what the peak and the limits are.

## What was tested

`pnpm exec vitest run test/risk` runs all of it. An adversary makes 2,000
sequences of 25 steps against the simulated exchange: bursts of orders, prices
that move, restarts, lost requests, lost answers, and orders that arrive after
their timeout. A second implementation in floats, which reads the exchange
itself, judges each approval in the same turn. In the last run it saw 16,150
approvals and found none over a limit on orders, exposure, leverage, or count. It
does not judge value at risk, concentration, or liquidation distance.

Another test kills the process before and after each append of a session with 12
steps, and opens a new gate on what is left.

No test runs against a real exchange.
