# Data

## hyperliquid-1h

Hourly candles and hourly funding of ten perpetuals on Hyperliquid mainnet: BTC, ETH, ZEC, HYPE, SOL, NEAR, XRP, PUMP, STRK, ONDO.

|         |                                                                                                |
| ------- | ---------------------------------------------------------------------------------------------- |
| Source  | `POST https://api.hyperliquid.xyz/info`, `candleSnapshot` and `fundingHistory`, public, no key |
| Fetched | 2026-12-23 01:52 UTC                                                                           |
| Window  | 2026-05-28 18:00 to 2026-12-23 01:00 UTC                                                       |
| Rows    | 4999 candles and 5000 funding payments a symbol, 99990 in all                                  |
| Size    | 1.0 MB, 20 files and a manifest                                                                |

Candles have open, high, low, close, volume in the base asset, and the number of trades. Funding has the rate for the hour and the premium it was made from. `manifest.json` has the SHA-256 of every file. The format is in [docs/market-data.md](../docs/market-data.md).

Check it:

```
gauntlet data verify data/hyperliquid-1h
gauntlet data quality data/hyperliquid-1h
```

There are no gaps, no duplicates, and no impossible candles. Eight symbols have hours that moved more than 12 deviations from the median, as the quality report measures them. Those are listed as warnings. They look like real moves: the first one of BTC, of ETH, of SOL, and of XRP is the same hour, 2026-06-25 13:00.

Fetch it again:

```
gauntlet data fetch --symbols BTC,ETH,ZEC,HYPE,SOL,NEAR,XRP,PUMP,STRK,ONDO \
  --interval 1h --name hyperliquid-1h --out data/hyperliquid-1h
```

Move the old directory away first, or add `--merge` to put new hours after the ones that are here. It takes about five minutes, nearly all of it waiting for the rate limit.

## What it is not

- It is not reproducible from the source. The API serves the last 5000 candles of an interval, so the first hours of this window were already gone an hour after the fetch. The files here are the record.
- The symbols were chosen on the last day of the window: the ten with the largest 24 hour volume on 2026-12-23. A symbol that was large in June and dead by December is not in it, and one that is in it may be there because it went up. A strategy that is long all ten has part of its result from that choice. 58 of the 235 perpetuals the exchange listed that day are delisted, and none of them is here.
- It is seven months of one market. BTC fell by 35 percent in it.
- There is no order book and no spread. A candle does not say what a trade would have cost.
- The open of a candle is its first trade and not the close before it. The two differ in 53 percent of the hours of BTC and 95 percent of those of ONDO.
