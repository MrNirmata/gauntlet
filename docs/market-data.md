# Market data

`src/market` gets prices, keeps them, checks them, and makes them up. It reads public data from Hyperliquid. There is no key in it and nothing that places an order.

What is said here about the live API was seen on 2026-12-23. Where the documentation says something else, both are given.

## Commands

```
gauntlet data fetch --symbols BTC,ETH --out data/mine
gauntlet data fetch --symbols BTC,ETH --out data/mine --merge
gauntlet data verify data/mine
gauntlet data show data/mine --symbol BTC --tail 5
gauntlet data quality data/mine
gauntlet data synth --process momentum --set sharpe=1.5 --out /tmp/planted
gauntlet data book BTC --size 2.5
```

All of them take `--json`. `verify` exits 1 when a file does not match, `quality` when a row breaks a rule, and `fetch --merge` when a stored candle and a served one differ.

## The info client

`HyperliquidInfo` takes `fetch`, a clock, and a random source. Every field that is used is checked for its type and form. A field that is missing or odd is a `corrupt` error with its path, and is not tried again. Fields that are not known are let through.

The exchange allows a weight of 1200 a minute for one IP address. The client keeps to 1000 in any window of a minute. A request counts from its start until a minute after its end, since the server may count it at any time in between. It is reserved at the most it can cost and corrected when the answer is there: 20 and one more for every 60 candles, or for every 20 funding payments.

Things the API does that a caller should know:

- Only the last 5000 candles of an interval are served. The answer does not say that older ones were left out. `fetchCandles` returns what is missing, with a reason: `before-first`, `hole`, or `after-last`.
- Funding comes 500 payments at a time, the oldest first.
- An unknown symbol gets HTTP 500 with the body `null`. So does a fault of the server. The client tries again, and then the message says both.
- A 429 names no time to wait. The client waits 16 seconds, up to four times.
- `predictedFundings` leaves out the interval on some rows of other venues.

The last candle in an answer is usually still open. A candle counts as closed when its end is 10 seconds or more in the past, on this machine's clock and on the server's. The store checks again and refuses a candle that ends after the time the data was known.

A funding payment is stamped with its block, up to 147 ms after the hour in the 5200 hours of BTC that were looked at. The stored time is the hour. A payment more than a minute late keeps its own time and shows up in the quality report.

## The stream

`MarketStream` keeps one WebSocket for any number of feeds: `trades`, `l2Book`, `candle`, `activeAssetCtx`. Each feed is an async iterable of three kinds of event.

| Event    | Meaning                                                                           |
| -------- | --------------------------------------------------------------------------------- |
| `data`   | a value, its time, and when it came                                               |
| `gap`    | something is missing: `reconnect`, `overflow`, `undecodable`, or `skipped`        |
| `silent` | the last value is old: the connection is gone, or the feed was quiet for too long |

After a drop it connects again, after half a second at first and up to 30 seconds later on, and subscribes again. The server then repeats the last 30 trades. Those that were seen are dropped. If one of them was seen, nothing is missing and there is no gap. If none was, there is one. A book, a context, and a candle always get a gap.

A buffer holds 1024 events unless told otherwise. When it is full the oldest go, and the reader finds one gap in their place with the number that went.

A candle is sent with `closed` set once the next one has started and no drop came in between. In a run of eight minutes, all 26 candles that were called closed were equal to what the info endpoint gave later. A minute without a trade is not sent at all, and shows as `skipped`. The info endpoint has a flat candle there.

- `l2Book` has two speeds. `depth: "fast"` gives 5 levels a side about twice a second. `depth: "full"` gives 20 levels, and came about every 18 seconds. The documentation says half a second and does not have the switch.
- The size of a level can carry the noise of a float, such as `1648516.1000000001`. It is cut at the eighth decimal. A price like that is refused.
- A `trades` subscription with an unknown symbol makes the server close the connection without an answer. The stream finds out which one it was, gives it up after three times, and keeps the others.
- The server closes a connection after 60 seconds without a message. The stream sends a ping after 20 quiet seconds and gives the connection up after 45.

## Prices and sizes

A price has at most five significant figures and at most `6 - szDecimals` decimals. An integer is always valid. `roundPrice(instrument, price, side, mode)` works on `Fixed`, without floats.

| Mode         | Buy                    | Sell                 |
| ------------ | ---------------------- | -------------------- |
| `passive`    | down                   | up                   |
| `aggressive` | up                     | down                 |
| `nearest`    | closest, down on a tie | closest, up on a tie |

A price that would round to zero is an error. `roundSize` goes down.

## Datasets on disk

A dataset is a directory with `manifest.json` and one file for each symbol and kind: `candles-BTC-3ea383653eb2.bin`. The last part of the name is the start of the file's SHA-256, and the manifest has all of it.

`loadDataset(dir)` reads every file and checks its digest, the checksum of each block, the order of the rows, and the range, symbols, and row count in the manifest. The result fits where research takes `MarketData`.

A write puts the new files next to the old ones and then renames the manifest into place. A crash at any point leaves the old dataset or the new one. The next write removes what a crash left. Two writers at once are not supported: `data fetch` takes a lock, and `mergeDataset` fails when the manifest changed under it.

`mergeDataset` adds rows. When a stored row and a new one have the same time and differ, the stored one stays and the report has both. There is no option to overwrite. Synthetic data does not merge with anything.

The file has a header and then blocks of 4096 rows for one column, each with a CRC-32. Numbers that are short decimals are stored as scaled integers, plain or as first or second differences, whichever is shortest. Others are stored as 64 bit floats. Every value comes back as the same bits. There is no general compression on top, because its output changes between versions of zlib, and then the same rows would have two digests. The layout is at the top of `src/market/columnar.ts`.

## Quality

`checkDataset` reports, for each series:

| Check                                                                  | Severity |
| ---------------------------------------------------------------------- | -------- |
| not a number, out of order, duplicate, off the grid                    | error    |
| high, low, open, and close that contradict each other, negative volume | error    |
| funding over the cap of 0.5 percent an hour                            | error    |
| gap                                                                    | warning  |
| three or more candles in a row without a trade                         | warning  |
| a return more than 12 deviations from the median                       | warning  |

The deviation is 1.4826 times the median absolute deviation, so that an outlier does not hide itself by raising the scale. Hourly crypto returns have fat tails, and 12 still finds real moves. A return across a gap is not judged.

`fillGaps` fills nothing by default. `previous-close` puts in flat candles without volume and returns a mask of them. There is no interpolation: it would use a price from the future.

## Time

- `resample` makes longer bars on UTC boundaries, up to a day. A bar with a candle missing is left out and listed.
- `alignCandles` puts several symbols on one grid. What is missing is NaN, with a mask.
- `lastClosedRows` gives, for each time, the last candle that had closed by then. A 4 hour candle that opened at 08:00 shows up at 12:00.
- `lastFundingRows` does the same for funding.

## Order book

`OrderBook` takes snapshots and single level updates, and refuses ones that are older than what it has. `sweep` prices a market order, with an optional limit, and rounds the average against the taker. `mid`, `spread`, and `microprice` are undefined when the book is crossed, locked, or has one side. On an M-series Mac it did about 16 million updates a second on a book of 350 levels a side, and that is one run of a loop and not a benchmark.

## Synthetic markets

`synthesize` makes a dataset whose answer is known. The manifest says `synthetic`, with the generator, the seed, the parameters, and what a study should find.

| Process    | What is in it                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `gbm`      | geometric Brownian motion                                                                                                      |
| `jump`     | the same with normal jumps at Poisson times                                                                                    |
| `garch`    | GARCH(1,1) with Student t innovations                                                                                          |
| `regime`   | drift and volatility that switch, for all symbols at once                                                                      |
| `ou`       | a log price that returns to its start                                                                                          |
| `momentum` | a drift toward the sign of the last `lookback` bars, sized so that holding that sign has the Sharpe ratio `sharpe` before cost |
| `noise`    | clustered volatility, fat tails, and a next return of mean zero whatever came before                                           |

A search over strategies should find something in `momentum` and nothing in `noise`.

- `correlation` is that of the innovations. Under `garch` and `noise` each symbol has a volatility of its own, so the returns are a little less correlated than that.
- Highs and lows are drawn from the law of a Brownian path between the open and the close, each on its own.
- Funding follows the documented formula from a premium that has nothing to do with the price. In real markets the two are related, so a study of funding needs real data. The same formula gives all 50,000 rates of the committed dataset from their premiums.
- Opens are equal to the close before. On the exchange they often are not.

## Not here

- Spot pairs, outcome markets, and perps of other deployers. `allMids` returns their prices and nothing else reads them.
- The monthly interval, which has no fixed length.
- History older than what the info endpoint serves. Hyperliquid has an archive in a requester-pays S3 bucket, and this does not read it.
- Recording a stream to disk. The store takes trades, and no command writes them.
