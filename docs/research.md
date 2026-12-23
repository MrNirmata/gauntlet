# Research

`src/research` decides whether a backtest is evidence. Its main job is to say no. A study is a JSON file. Running it tries every configuration of every strategy, writes them all to a ledger, takes the best of each strategy, and puts it through 16 gates. The answer is one `EvidenceBundle` per strategy, with what each gate observed, what it required, and why.

```
gauntlet research run studies/hyperliquid-1h/study.json
gauntlet research verify studies/hyperliquid-1h/study.json
gauntlet research report studies/hyperliquid-1h/results --strategy xs-momentum
gauntlet research leakage studies/hyperliquid-1h/study.json
gauntlet research calibrate --scenario noise-0.5 --seeds 100
gauntlet research trials studies/ledger
```

`run` exits 0 when a strategy passed and 1 when none did. `verify` computes the bundles again from the data and exits 1 when anything differs. The same study on the same data gives the same bytes.

## How often it is wrong

`studies/calibration/run.ts` runs the pipeline on markets whose truth is known. Each line is that many markets with their own seed and their own study: 4000 bars of four hours, six symbols, four strategies with six configurations each. The full table is in `studies/calibration/results/calibration.md`.

| Market                                                            | Studies | A strategy passed | 95% interval   | Looked good without the gates |
| ----------------------------------------------------------------- | ------- | ----------------- | -------------- | ----------------------------- |
| Noise with volatility clusters and fat tails, symbols independent | 1000    | 0                 | 0% to 0.4%     | 13.8%                         |
| The same, correlation 0.5                                         | 1000    | 0                 | 0% to 0.4%     | 12.3%                         |
| The same, for the strategy that fits models                       | 300     | 0                 | 0% to 1.2%     | 2.3%                          |
| Every symbol drifts up 100% a year                                | 1000    | 0                 | 0% to 0.4%     | 16.3%                         |
| Momentum with a Sharpe ratio of 0.5 per symbol                    | 300     | 0                 | 0% to 1.2%     | 44.7%                         |
| Momentum with 1                                                   | 300     | 12                | 2.1% to 6.9%   | 76.7%                         |
| Momentum with 1.5                                                 | 300     | 74                | 19.9% to 29.9% | 97.7%                         |
| Momentum with 2                                                   | 300     | 197               | 60.0% to 71.0% | 100%                          |
| Momentum with 3                                                   | 300     | 293               | 95.3% to 99.1% | 100%                          |

A market counts as looking good when the best configuration of some strategy has a Sharpe ratio above zero at 95% and nobody asks how many were tried.

No study of a market without an effect passed, in 3300. For each market of 1000 studies that puts the false positive rate of a whole study under 0.4% at 95%. The price is power. The momentum in the table is a yearly Sharpe ratio before costs for one symbol held on the right side at every bar. After costs and across six symbols, the best backtest of a study had a median ratio of 2.0 in the market with 1, and of 3.9 in the market with 2. The effect was real in both. In the first, 96% of the studies were turned away, and in the second 34%. A rejection says that the evidence is not there. It does not say that the effect is not there.

These rates hold for these markets, this length, and these grids. They are not a property of the gates alone. The noise has no changes of regime and no days on which all symbols fall together more than usual.

## The gates

All thresholds are in `DEFAULT_GATES` in `src/research/gates.ts`. A study file can change them, and each verdict carries what was required. All gates run, also after one has failed. A gate that cannot be computed is a failure, with the error as its reason.

| Gate              | Catches                                            | Requires                                                                                                                |
| ----------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `observations`    | a ratio from a handful of bars                     | 2000 bars and 100 trades                                                                                                |
| `leakage`         | look-ahead anywhere                                | the same decisions when only the future is altered, after 8 bars                                                        |
| `costs`           | a study that trades for free                       | a fee of 4.5 basis points, a half spread of 1, impact of 0.001, funding paid, or more                                   |
| `net-positive`    | an edge smaller than its costs                     | a Sharpe ratio above 0 after costs                                                                                      |
| `stress`          | a result that needs perfect execution              | the same with twice the costs and one more bar of delay                                                                 |
| `plateau`         | a parameter that works at one value only           | the median neighbour in the grid keeps half of the Sharpe ratio                                                         |
| `deflated-sharpe` | the best of many tries                             | 95% that the ratio is above what the best of all trials in the ledger shows by luck                                     |
| `overfitting`     | a way of choosing that picks past winners          | a probability of backtest overfitting of 20% or less, by CSCV over all configurations of the study                      |
| `snooping`        | a grid searched until something worked             | p of 0.05 in Hansen's SPA test of the strategy's grid against cash, times the number of strategies                      |
| `periods`         | one lucky stretch                                  | half of 4 periods positive, a profit without the best one, and 80% of the combinatorial cross-validation paths positive |
| `symbols`         | one coin that made all the money                   | half of the traded symbols positive, and a profit without the best one                                                  |
| `universe`        | symbols picked because they survived               | half of the Sharpe ratio left on every symbol of the dataset                                                            |
| `capacity`        | profits on volume that is not there                | 5% of a bar's volume or less in 99 of 100 trades, and a profit at 5 times the size                                      |
| `tail`            | steady gains and one large loss                    | a drawdown of 30% or less, and 6% or less lost on the worst hundredth of days                                           |
| `market`          | a long position in Bitcoin under another name      | a correlation with BTC between -0.6 and 0.6                                                                             |
| `holdout`         | everything the research part taught the researcher | a positive Sharpe ratio, a quarter of that before, over 500 bars or more that nobody has opened                         |

Most of the work is done by a few of them. In the markets without an effect, `deflated-sharpe` failed 12,299 of 12,300 candidates and `snooping` over 99%. Without `deflated-sharpe`, 31 candidates would have got as far as the holdout. The one that did get there was in a market that drifts up, and the holdout turned it away. The other gates are there for mistakes that noise does not make.

### Leakage

`MarketView` throws `denied` when a strategy reads past the last closed candle. That stops the honest accident and nothing else: a strategy can still be made from a column that somebody computed over the whole file. So the leakage gate runs the strategy again on histories that are the same up to a bar and differ after it. The future is mirrored, mirrored with noise, or cut off. Every decision up to that bar has to come out the same, to the last bit. This covers how the strategy is made, what it fits, and what it computes beforehand. Features and labels have the same test in `featureLeakage` and `labelLeakage`.

The test samples 8 bars. A leak that shows in every bar is found at the first of them. One that shows in one bar out of thousands is found by luck, and `--cuts` raises the luck.

### Trials

The count in the deflated Sharpe ratio is that of the ledger and not of the study. The ledger is a journal, so a trial that is written stays written. A trial is a strategy, its parameters, the data, and the settings of the study. The same one run again is not another. The first time a study is judged, the ledger writes down how many trials it holds, and that is the count the study gets, also when it is run again later. So every study that shares the directory raises the bar for the next one, and a new study with only the winner of an old grid is judged against all that was tried.

The published recipe takes the variance of the Sharpe ratios of all trials. Here it is one over the number of observations, which is the variance of the ratio of a worthless trial. With the variance of the trials, strategies that lose to costs made the bar so high that the momentum market with 3 did not pass once in five studies, although its strategies had shown a Sharpe ratio of about 6. Many copies of one configuration would have made it too low. This was changed on synthetic markets, before the study on real data was run. The number of observations is reduced when returns follow each other.

### Holdout

The last fifth of the data is cut off before anything runs, and strategies get a copy that ends there. It is opened only for strategies that pass the other 15 gates. The opening is written to the ledger before the data is handed out. A second study that opens a holdout with one of the same symbols over some of the same time gets opening number 2, and fails, whatever its dataset is called. A holdout of other symbols counts as new, although coins move together and a look at one says something about the rest. Running the same study again is the same look.

Nothing stops a person from reading the file. The record is about looks through this pipeline.

### Mistakes made on purpose

`src/research/mistakes.ts` makes each classic mistake, and the calibration checks that the gate that is there for it says so. 100 seeds each:

| Mistake               |                                                                     | Gate              | Caught     | Median Sharpe ratio |
| --------------------- | ------------------------------------------------------------------- | ----------------- | ---------- | ------------------- |
| `look-ahead`          | A signal column that is off by one bar.                             | `leakage`         | 100 of 100 | 20.76               |
| `whole-sample-zscore` | A normalisation over the whole sample.                              | `leakage`         | 100 of 100 | 2.29                |
| `survivors`           | A universe of the symbols that are still listed today.              | `universe`        | 99 of 100  | 0.89                |
| `free-trading`        | A real effect of one bar, traded for free.                          | `costs`           | 100 of 100 | 5.04                |
| `ignored-costs`       | A weaker effect of one bar with costs, which are larger than it is. | `net-positive`    | 99 of 100  | -1.96               |
| `searched-grid`       | The best of 200 strategies that hold random signs.                  | `deflated-sharpe` | 100 of 100 | 2.14                |
| `bull-market`         | Holding everything in a bull market.                                | `market`          | 100 of 100 | 3.48                |
| `one-winner`          | One symbol that went up four hundred times while the others halved. | `symbols`         | 100 of 100 | 1.37                |
| `too-large`           | A fortune put through a market of small trades.                     | `capacity`        | 100 of 100 | 6.32                |

All 900 studies were rejected by some gate. The markets for `ignored-costs` and `one-winner` were adjusted until the mistake stood out from the noise, so the table shows that each gate notices a clear case. It is not a rate for faint ones.

In 14 of the first 30 seeds of `free-trading`, `costs` was the only gate that failed apart from the holdout, which stays closed. No statistical test can object to that one, because the effect is real and only the assumption is false. For `whole-sample-zscore`, `leakage` stood alone in 3 of 30.

## The backtester

A decision at the close of bar t trades at the open of bar t + 1, or later with `delayBars`. Costs are the taker fee, half the spread, and an impact that grows with the square root of the share of the bar's volume. Funding is paid at its own timestamps on what is held at that moment: a stamp at the open meets the position from before the trade. Targets above the largest exposure are scaled down together. A trade takes at most a tenth of a bar's volume, and the rest waits. A symbol without a candle is not traded and keeps its position. After 48 bars without one it is closed at its last price, with a fee. An account that loses everything stays at zero.

`replayThroughVenue` trades the same targets as orders on the exchange in `src/venue`, which has its own ledger in integers, its own matching, and its own funding. Nothing is shared but the targets and the data. The two have to agree at every bar within a bound that follows from lot and tick sizes. Impact is left out, because the exchange model of candles has none. On random targets over 150 bars the gap stays under 0.5% of the account, and tests show that a wrong fee, a wrong spread, or funding with the wrong sign breaks the bound. On the 3231 research bars of the Hyperliquid data the largest gap was 0.04% of the starting equity for time-series momentum, 0.41% for cross-sectional momentum, and 0.75% for reversal. Over that length the bound adds up to more than the account for the last two, so there it is the gap that says something and not the bound.

## Splits, features, labels

`walkForward` makes anchored or rolling folds whose test parts follow each other without a gap. `purgedKFold` and `combinatorialPurged` take out training samples whose label overlaps the test part, with an embargo after it. The second gives whole paths, so the result of choosing a configuration is a distribution.

Features are columns known at the close of each bar: returns, momentum, reversal, five volatility estimators, funding carry, relative volume, trailing z-scores, cross-sectional ranks, and fractional differences. There is no z-score over a whole column. Rolling moments are updated in constant time and checked against the window computed from nothing. Labels are a fixed horizon from the next open, or a triple barrier, with weights by uniqueness.

## Models

Each does one job, fits from a seed, and saves to JSON with a digest. Each has a test in which it has to beat a naive forecast out of sample by the test of Diebold and Mariano.

| Model                                          | Forecasts                                      | Beats, in the tests                     |
| ---------------------------------------------- | ---------------------------------------------- | --------------------------------------- |
| `HarVariance`, `GarchVariance`, `EwmaVariance` | variance over the next bars                    | the variance of the last bars, by QLIKE |
| `fitRidge`, `fitElasticNet`                    | a number, by a line                            | the mean                                |
| `LogisticModel`                                | a probability, calibrated by Platt or isotonic | the base rate                           |
| `BoostedTrees`                                 | a number or a probability, monotone if asked   | a line, on data with an interaction     |
| `GaussianHmm`                                  | the regime, from the past only                 | one normal distribution                 |
| `KalmanFilter`                                 | a level or a beta that moves                   | one beta for all time                   |

The hidden Markov model does not offer smoothed probabilities, because they know what came later.

## The study on Hyperliquid

`studies/hyperliquid-1h` runs five strategies with 38 configurations over ten perps, hourly, from 2026-05-28 to 2026-12-23. All five were rejected.

| Strategy        | Sharpe ratio, best of its grid | Before costs | Gates failed, without the holdout |
| --------------- | ------------------------------ | ------------ | --------------------------------- |
| `xs-momentum`   | 2.92                           | 3.99         | 3                                 |
| `ts-momentum`   | 1.92                           | 2.30         | 3                                 |
| `ml-ranker`     | -0.78                          | 0.27         | 8                                 |
| `funding-carry` | -1.80                          | -0.54        | 9                                 |
| `reversal`      | -7.74                          | -1.89        | 9                                 |

A Sharpe ratio of 2.92 after costs is what gets a strategy traded. The sample it comes from is 3231 hours, or 0.37 years. The best of 38 worthless configurations is expected to show about 3.6 over such a stretch, and it would have taken about 6.3 to pass. The dataset is too short to accept any strategy that is not extraordinary. Both momentum strategies did best with the longest lookback of their grid. A longer one was not tried, because the grid was fixed before. The holdout is still locked.

The volatility forecasts did better. Over 104 days per symbol, GARCH beat the naive forecast on 9 of 10 symbols, EWMA on 10, and HAR on 5, each at 5% and without a correction for 30 tests. HAR was far worse on XRP, where its loss was five times that of the naive forecast.

Two things weaken this study. The list of symbols was drawn up in December 2026, after the period, so coins that failed in between are missing. And while the code was written, two configurations of each strategy were run once over all of the data, the holdout included. All ten lost money, and no grid, strategy, or threshold was changed because of it, but they are not in the ledger and somebody has seen that part.

## Limits

- The ledger counts what goes through it. An idea tried in a notebook, or read in a paper that was written because it worked, is a trial that nobody counts.
- `overfitting` compares all configurations of a study. Strategies that lose every time make it easy: a winner over them in one half is a winner in the other. On the Hyperliquid study it passed at 7.5% for this reason, also for the strategies that lost. With configurations that are nearly alike, which one is best in a half is a coin toss, and the gate says little.
- `universe` sees only symbols that are in the dataset. It passes by default when the study takes all of them.
- `deflated-sharpe` counts trials as independent, and `snooping` does so between strategies. Neighbours in a grid are not independent, so the bar is too high rather than too low.
- Orders fill at the open of a bar. There is no order book behind it, and no order that waits for a better price. The maker fee of the cost model is not used.
- Impact is a coefficient that somebody chose: 0.01, about the daily volatility of 5% over the square root of 24 hours. It was not measured.
- The half spread is the same for every symbol.
- Results are the same on one version of Node. `Math.exp` and `Math.log` may differ in the last bit on another, and then `verify` reports differences.
