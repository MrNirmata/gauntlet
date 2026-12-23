# The simulated exchange

`src/venue` is a perpetual futures exchange that runs in memory. It follows the public rules of Hyperliquid where they are written down. It sends nothing anywhere: the module opens no socket and has no signing code, and a test reads its source for both. Everything runs on a `Clock` and a `Prng` that the caller passes in.

## Parts

- `Exchange` takes the commands of all accounts and holds the book, the balances, and the clock work. A command runs to its end before the next one starts.
- `SimVenue` is one account's view of an exchange, behind delays, limits, and faults. Several of them on one exchange trade with each other.
- `PaperVenue` is a `SimVenue` on an exchange of its own, whose only other participant is a live market that somebody pushes in.
- `QuoteFeed` puts an outside market into the book: live quotes, a recorded tape, or candles.
- `CandleMarket` and `playTape` drive a feed from history. `AgentMarket` is a market that needs no history.
- `Replica` rebuilds the state from the event log.

## Money

Balances, sizes, and prices are integers in units of 1e-8. Size and price of an instrument have at most six decimals together, so the notional of a trade is exact. A position is stored as a size and a cost, and an average price is only computed to be shown.

Closing a part of a position takes the same part out of the cost, rounded. What the trade brought in, less that part, is the realized result, so the rounding stays in the position and comes back when it closes.

A fee is rounded up and a rebate down, once, and the fee account gets the number the trader pays.

Funding is the one place with dust. Whoever pays is rounded up and whoever receives is rounded down. The difference, less than one unit for each account, goes to the insurance fund in the same event.

After every event, all balances, isolated margins, unrealized results, and fees add up to deposits less withdrawals, to the last unit, and the positions in each market add up to zero. The insurance fund is the balance of an account named `vault` and is counted like any other.

## Rules and where they come from

All pages were read on 23 December 2026, under `https://hyperliquid.gitbook.io/hyperliquid-docs/`. They carry no date of their own.

| Rule                                                                                                                                                                           | Page                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| At most five significant figures and 6 less the size decimals, integers always allowed                                                                                         | `for-developers/api/tick-and-lot-size`           |
| Price-time priority, margin checked at placement and again for the resting side at each match                                                                                  | `hypercore/order-book`                           |
| The resting order is cancelled when an account meets itself, without a fee                                                                                                     | `trading/self-trade-prevention`                  |
| Triggers on the mark price                                                                                                                                                     | `trading/take-profit-and-stop-loss-orders-tp-sl` |
| Scheduled cancel at least 5 seconds ahead, 10 a day, reset at 00:00 UTC                                                                                                        | `for-developers/api/exchange-endpoint`           |
| Initial margin of notional over leverage, transfers leave the larger of that and a tenth of the notional                                                                       | `trading/margining`                              |
| Tiers, maintenance at half the initial margin of the tier, and the deduction                                                                                                   | `trading/margin-tiers`                           |
| Funding of `P + clamp(0.01% - P, -0.05%, 0.05%)` for eight hours, an eighth of it paid each hour, on the oracle price, premium sampled every 5 seconds, capped at 0.5% an hour | `trading/funding`                                |
| Impact notional of 20000 for BTC and ETH, 6000 for the rest                                                                                                                    | `trading/contract-specifications`                |
| Mark price as a median of three inputs                                                                                                                                         | `trading/robust-price-indices`                   |
| Fee tiers over 14 days, set at the end of the UTC day, rebates by share of maker volume                                                                                        | `trading/fees`                                   |
| Liquidation through the book, a fifth first above 100000, 30 seconds of cooldown, backstop below two thirds of maintenance, no extra fee                                       | `trading/liquidations`                           |
| Auto-deleveraging at the previous mark price, ranked by profit and leverage                                                                                                    | `trading/auto-deleveraging`                      |
| 1200 requests a minute, 10000 requests and one more per unit traded for an address, 1000 to 5000 open orders                                                                   | `for-developers/api/rate-limits-and-user-limits` |
| Minimum order of 10, no order too far from the oracle                                                                                                                          | `for-developers/api/error-responses`             |

The size decimals of `BTC`, `ETH`, and `SOL` in `rules.ts` are not on these pages. The exchange lists them in its API. The distance of 95% from the oracle is not on them either. It is the default here, and `priceBand` changes it.

## When an account runs short

Cross positions share one balance. An isolated position has its own margin, and its losses stop there. Each is checked after every mark price, funding payment, and trade that touches it.

1. Below maintenance, the open orders in those markets are cancelled and the position goes to the book as an immediate order. The order has a limit: the price at which closing everything, fee included, uses up the collateral. What the book cannot do at that price stays open.
2. Below two thirds of maintenance, the vault takes the position at the mark price together with the collateral, if it can carry it. It then sells a fifth every five seconds, within 1% of the mark.
3. With less than nothing left, or a vault that cannot take it, traders on the other side are closed against the position at the mark price before the last one.

If the account is still below zero after that, the vault pays. The insurance fund can go below zero. It then says how much the exchange owes and does not have.

No single trade can take an account below zero. A trade that adds to a position needs the initial margin after it, and one that only closes must leave zero or more. Without the second rule an account could sell its position to a friend far below the mark and leave the loss with everybody else.

## Where it differs

- Commands run one by one in the order they arrive. There are no blocks, and cancels do not go ahead of orders.
- A market order is an `ioc` order with a limit chosen by the caller. There are no attached stop orders, TWAP, scale, trailing, or chase orders, no spot, no sub-accounts, no referrals, no staking discounts, and no open interest caps.
- The largest order value per market is not enforced.
- `modify` keeps the place in the queue when only the size goes down. The documentation does not say what the exchange does.
- A reduce-only order that rests is cut when the position gets smaller than the order. The size that was cut does not come back when the position grows.
- Orders with a trigger that is already met are rejected with `bad-price`. At one mark price, liquidations run before triggers.
- The minimum order value does not apply to reduce-only orders.
- An order fills up to the first level it has no margin for, and the rest is cancelled.
- A liquidation in the book pays the taker fee of the account and nothing on top. The page says only that there is no clearance fee.
- The vault is one account with one rule for getting out. The real one trades as it likes.
- The rank for auto-deleveraging uses entry over mark for shorts. The page gives only mark over entry, which would put losing shorts first. Traders without a profit come after all others, because somebody has to be on the other side.
- Raising the leverage of an isolated position frees no margin by itself. `transferMargin` does that.
- The rate limiter counts requests and not weights, and a limited request is an error and not a rejected order.
- A halt holds back triggers and liquidations in that market until the first mark price after it.
- The mark price uses floating point and is then rounded to the decimals of the instrument. `Math.exp` and `Math.log` may differ in the last bit between JavaScript engines, so equal logs are promised on one version of Node and not across all.

## Delays and faults

A request takes a drawn time to the exchange and another one back. The delay is a floor and a lognormal tail. The fault generator draws from its own stream, so adding a fault does not change the delays.

| Fault                               | Carried out          | The caller sees                               |
| ----------------------------------- | -------------------- | --------------------------------------------- |
| `lose-request`                      | no                   | `timeout`                                     |
| `lose-response`                     | yes                  | `timeout`                                     |
| `refuse`                            | no                   | `unavailable`                                 |
| Answer slower than the timeout      | yes, when it arrives | `timeout`                                     |
| `outage` window for some operations | no                   | `unavailable` for those, answers for the rest |
| `stale-data` window                 |                      | the last book and mark, with their old time   |
| `halt` on the exchange              | rejected             | an order rejected as `halted`                 |

After a timeout nobody can tell the first two apart from the error. `order(clientId)` can, and so can sending the order again: the same client id with the same request is the same order. The same id with a different request is refused as a `conflict`. An account's last 50000 finished orders are remembered. Older ids are free again.

`account`, `order`, and `openOrders` read the exchange as it is, without a delay.

## Outside markets

The quotes of an outside market stand in the book as orders of an account named `street`, which has no limits. Our orders trade with them under the same rules as with anyone.

An order that comes to rest stands behind the size the last snapshot showed at its price. A trade print takes from the front of that queue. When a snapshot shows less size than before, the difference is taken from behind our order, and new size goes behind it too. The estimate of our place is therefore late and never early. A level that comes into view for the first time goes ahead of an order that was already resting there.

When the market moves through a resting order, the order fills at its own price, for as much as the crossing levels show.

Size that our order takes from a level stays gone for `replenishMs`, 10 seconds by default, although the recording goes on showing it. Beyond that our orders have no effect on the recorded market. A result with orders large enough to move the price means little.

`PaperVenue` halts a market when its last book is older than `maxQuoteAgeMs`. The age is judged when an order arrives. No order, trigger, or liquidation fills until a fresh book comes, and a book that is too old when it gets here does not count. Neither does one that is as far ahead of the clock.

## Candles

A candle says how far the price went. It does not say in what order, or what stood in the book. `CandleMarket` makes both up, against whoever trades.

The middle of the book goes from the open to one extreme, to the other, and to the close, in straight lines with four points each. With `against` set to an account, the extreme that hurts its position comes first, so a bar that holds the stop and the target hits the stop. Without a position, a bar that rose goes to its low first and one that fell to its high.

The best quotes stand half a spread away from the middle, 2 basis points by default. The middle does reach the low, so the lowest ask is above it, and a buy order at the low is not filled. The price has to trade through an order by half a spread.

Each side of the book shows a tenth of the bar's volume, spread over the points of the path and five levels. A bar without volume shows no book. The spread and the depth are assumptions and not measurements, and any result should be checked against worse ones.

## The market of agents

A value that nobody sees follows a random walk with jumps. The oracle publishes it three seconds late. Two informed traders see the value itself, two makers quote around the oracle, two momentum traders follow the last minutes with stops, and twelve noise traders trade for no reason. It exists to give the desk a market that answers back. Its parameters were not fitted to any real market, and a strategy that makes money in it has shown nothing.

## Commands

```
gauntlet venue sim --minutes 60 --seed 1
gauntlet venue bench
```

`sim` runs the market of agents, applies every event as text to a `Replica`, and exits 1 when the two states differ or the money does not add up. The same seed prints the same digest.

`bench` on an Apple M5 with Node 25.9.0, 300000 orders and about as many cancels, about one in eight crossing. Lowest and highest of ten runs, on a machine that was also doing other work:

| Layer                                                                  | Operations per second |
| ---------------------------------------------------------------------- | --------------------- |
| Matching alone                                                         | 9 to 21 million       |
| Exchange with margin, fees, and clearing for 20 accounts in one market | 439000 to 853000      |
| The same with every event written as canonical JSON and hashed         | 144000 to 184000      |

The first line is measured over some 30 milliseconds and is the least certain. Margin is counted over all markets at every check, so more markets make the exchange slower.

## What the tests check

Fees, results, liquidation prices, funding, tiers, and each stage of a liquidation are checked against numbers worked out by hand in the test. The book and the exchange are compared with a list that is searched from end to end.

Forty random runs of 1500 operations by five accounts in two markets check the sums after every event. A failing run is cut down to the operations that are needed to fail. A longer run outside the suite, 500 seeds of 3000 operations and 1926657 events, found no difference.
