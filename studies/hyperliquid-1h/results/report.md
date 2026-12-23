# hyperliquid-1h

None of the 5 strategies passed. There is no evidence here for trading any of them.

## Sample

Dataset `hyperliquid-1h` from hyperliquid mainnet, api.hyperliquid.xyz/info: BTC, ETH, ZEC, HYPE, SOL, NEAR, XRP, PUMP, STRK, ONDO, candles of 1 h, 2026-05-28 to 2026-12-23.

The first 768 bars are for training only. The strategies are judged on 3231 bars from 2026-06-29 to 2026-11-11, which is 0.37 years. The 1000 bars after that are the holdout, and it was not opened.

The ledger counts 38 trials. Over a sample this long, the best of so many has to show a yearly Sharpe ratio of about 6.3 after costs to pass the deflated Sharpe gate. A real effect that is smaller than this cannot be told from luck here, so a rejection does not say that there is no effect.

## Strategies

| Strategy | Parameters | Sharpe | Before costs | Return a year | Trading cost a year | Funding a year | Drawdown | Trades | Passed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ts-momentum | every=24 lookback=336 target=0.002 volatilityWindow=168 | 1.92 | 2.30 | 21.9% | 3.8% | 0.5% | 5.9% | 243 | no |
| xs-momentum | every=24 lookback=336 skip=12 volatilityWindow=168 | 2.92 | 3.99 | 89.6% | 31.2% | 1.3% | 9.9% | 1077 | no |
| reversal | every=8 lookback=24 volatilityWindow=168 | -7.74 | -1.89 | -214.3% | 163.9% | -1.3% | 55.4% | 3842 | no |
| funding-carry | every=24 halfLife=8 volatilityWindow=168 | -1.80 | -0.54 | -52.2% | 40.1% | -3.6% | 33.9% | 1333 | no |
| ml-ranker | horizon=24 model=0 | -0.78 | 0.27 | -8.3% | 11.3% | -0.1% | 8.9% | 293 | no |

Each line is the best configuration of its grid on this same sample, so its Sharpe ratio is too high by the luck of being chosen. Sharpe ratios are yearly, by the square root of time. Funding is what was paid, and is negative when it was received.

## Gates

### ts-momentum

Failed: deflated-sharpe, snooping, capacity, holdout.

| Gate |  | Observed | Required | Why |
| --- | --- | --- | --- | --- |
| observations | pass | 3231 bars, 243 trades | at least 2000 bars and 100 trades | With few observations every ratio is wide enough to hold zero and a fortune. |
| leakage | pass | 0 runs differ | the same decisions with the future altered after 8 bars | 414870 decisions came out the same on histories that share only the past. |
| costs | pass | fee 0.00045, half spread 0.0002, impact 0.01, funding paid | fee 0.00045, half spread 0.0001, impact 0.001, or more, and funding paid | The assumed costs are ones a small taker gets. |
| net-positive | pass | 1.923 | a yearly Sharpe ratio above 0 after costs | Before costs it made 9.7% of equity, and costs with funding took 1.6%. |
| stress | pass | 1.425 | a Sharpe ratio above 0 with 2 times the costs and 1 more bar of delay | It was 1.92 under the assumed costs. |
| plateau | pass | 1.170 | a Sharpe ratio above 0, and 50.0% of it or more for the median neighbour | The chosen one has 1.92, and its 2 neighbours run from 0.78 to 1.56. |
| deflated-sharpe | FAIL | 0.159 | a probability of 0.95 or more that the Sharpe ratio is above what luck gives | The best of 38 worthless trials is expected to show 3.57, and this one shows 1.92 over 3231 independent bars. |
| overfitting | pass | 0.075 | a probability of backtest overfitting of 0.2 or less | In 7.5% of 924 splits the best of 38 configurations on one half was in the lower half on the other. |
| snooping | FAIL | 1.000 | a p-value of 0.05 or less | Hansen's test over the 8 configurations of the strategy against holding cash, times the 5 strategies of the study. |
| periods | pass | 75.0% of periods and 100.0% of paths positive, 0.4% without the best period | 50.0% of 4 periods, 80.0% of the cross-validation paths, and a profit without the best period | By period: -4.5%, 7.6%, 1.0%, 3.9%. Choosing again on purged training parts gave Sharpe ratios from 0.46 to 1.56. |
| symbols | pass | 80.0% of symbols positive, 6.1% without the best one | 50.0% of the symbols, and a profit without the best one | PUMP brought in 2.0% of 8.1%. |
| universe | pass | every symbol of the dataset | a universe that was not picked by hand | What the dataset itself leaves out cannot be seen from inside it. |
| capacity | FAIL | 10.0% of a bar's volume, Sharpe ratio 1.82 at 5 times the size | 5.0% or less in 99 of 100 trades, and a profit at 5 times the size | The size of the study is the least it has to carry. |
| tail | pass | drawdown 5.9%, worst days 1.1% | a drawdown of 30.0% or less, and 6.0% or less lost on the worst hundredth of days | A risk limit would have ended the strategy before the backtest did. |
| market | pass | 0.082 | a correlation with holding BTC between -0.6 and 0.6 | What moves with the market can be had for the price of one trade. |
| holdout | FAIL | not opened | a Sharpe ratio of 0.48 or more over at least 500 bars nobody has looked at | Another gate had already failed, so the holdout stays locked for a study that needs it. |

### xs-momentum

Failed: deflated-sharpe, snooping, capacity, holdout.

| Gate |  | Observed | Required | Why |
| --- | --- | --- | --- | --- |
| observations | pass | 3231 bars, 1077 trades | at least 2000 bars and 100 trades | With few observations every ratio is wide enough to hold zero and a fortune. |
| leakage | pass | 0 runs differ | the same decisions with the future altered after 8 bars | 431760 decisions came out the same on histories that share only the past. |
| costs | pass | fee 0.00045, half spread 0.0002, impact 0.01, funding paid | fee 0.00045, half spread 0.0001, impact 0.001, or more, and funding paid | The assumed costs are ones a small taker gets. |
| net-positive | pass | 2.919 | a yearly Sharpe ratio above 0 after costs | Before costs it made 45.0% of equity, and costs with funding took 12.0%. |
| stress | pass | 2.018 | a Sharpe ratio above 0 with 2 times the costs and 1 more bar of delay | It was 2.92 under the assumed costs. |
| plateau | pass | 2.277 | a Sharpe ratio above 0, and 50.0% of it or more for the median neighbour | The chosen one has 2.92, and its 2 neighbours run from 2.01 to 2.54. |
| deflated-sharpe | FAIL | 0.328 | a probability of 0.95 or more that the Sharpe ratio is above what luck gives | The best of 38 worthless trials is expected to show 3.67, and this one shows 2.92 over 3063 independent bars. |
| overfitting | pass | 0.075 | a probability of backtest overfitting of 0.2 or less | In 7.5% of 924 splits the best of 38 configurations on one half was in the lower half on the other. |
| snooping | FAIL | 0.774 | a p-value of 0.05 or less | Hansen's test over the 8 configurations of the strategy against holding cash, times the 5 strategies of the study. |
| periods | pass | 75.0% of periods and 100.0% of paths positive, 8.0% without the best period | 50.0% of 4 periods, 80.0% of the cross-validation paths, and a profit without the best period | By period: -3.0%, 9.2%, 25.1%, 1.8%. Choosing again on purged training parts gave Sharpe ratios from 0.20 to 2.28. |
| symbols | pass | 60.0% of symbols positive, 15.6% without the best one | 50.0% of the symbols, and a profit without the best one | STRK brought in 17.5% of 33.0%. |
| universe | pass | every symbol of the dataset | a universe that was not picked by hand | What the dataset itself leaves out cannot be seen from inside it. |
| capacity | FAIL | 10.0% of a bar's volume, Sharpe ratio 2.71 at 5 times the size | 5.0% or less in 99 of 100 trades, and a profit at 5 times the size | The size of the study is the least it has to carry. |
| tail | pass | drawdown 9.9%, worst days 4.2% | a drawdown of 30.0% or less, and 6.0% or less lost on the worst hundredth of days | A risk limit would have ended the strategy before the backtest did. |
| market | pass | 0.041 | a correlation with holding BTC between -0.6 and 0.6 | What moves with the market can be had for the price of one trade. |
| holdout | FAIL | not opened | a Sharpe ratio of 0.73 or more over at least 500 bars nobody has looked at | Another gate had already failed, so the holdout stays locked for a study that needs it. |

### reversal

Failed: net-positive, stress, plateau, deflated-sharpe, snooping, periods, symbols, capacity, tail, holdout.

| Gate |  | Observed | Required | Why |
| --- | --- | --- | --- | --- |
| observations | pass | 3231 bars, 3842 trades | at least 2000 bars and 100 trades | With few observations every ratio is wide enough to hold zero and a fortune. |
| leakage | pass | 0 runs differ | the same decisions with the future altered after 8 bars | 419520 decisions came out the same on histories that share only the past. |
| costs | pass | fee 0.00045, half spread 0.0002, impact 0.01, funding paid | fee 0.00045, half spread 0.0001, impact 0.001, or more, and funding paid | The assumed costs are ones a small taker gets. |
| net-positive | FAIL | -7.738 | a yearly Sharpe ratio above 0 after costs | Before costs it made -19.1% of equity, and costs with funding took 59.9%. |
| stress | FAIL | -12.077 | a Sharpe ratio above 0 with 2 times the costs and 1 more bar of delay | It was -7.74 under the assumed costs. |
| plateau | FAIL | -11.702 | a Sharpe ratio above 0, and 50.0% of it or more for the median neighbour | The chosen one has -7.74, and its 2 neighbours run from -11.92 to -11.48. |
| deflated-sharpe | FAIL | 0.000 | a probability of 0.95 or more that the Sharpe ratio is above what luck gives | The best of 38 worthless trials is expected to show 3.57, and this one shows -7.74 over 3231 independent bars. |
| overfitting | pass | 0.075 | a probability of backtest overfitting of 0.2 or less | In 7.5% of 924 splits the best of 38 configurations on one half was in the lower half on the other. |
| snooping | FAIL | 1.000 | a p-value of 0.05 or less | Hansen's test over the 8 configurations of the strategy against holding cash, times the 5 strategies of the study. |
| periods | FAIL | 0.0% of periods and 0.0% of paths positive, -64.2% without the best period | 50.0% of 4 periods, 80.0% of the cross-validation paths, and a profit without the best period | By period: -23.3%, -14.9%, -22.6%, -18.3%. Choosing again on purged training parts gave Sharpe ratios from -9.38 to -7.74. |
| symbols | FAIL | 0.0% of symbols positive, -77.1% without the best one | 50.0% of the symbols, and a profit without the best one | ZEC brought in -2.0% of -79.0%. |
| universe | pass | every symbol of the dataset | a universe that was not picked by hand | What the dataset itself leaves out cannot be seen from inside it. |
| capacity | FAIL | 10.0% of a bar's volume, Sharpe ratio -9.32 at 5 times the size | 5.0% or less in 99 of 100 trades, and a profit at 5 times the size | The size of the study is the least it has to carry. |
| tail | FAIL | drawdown 55.4%, worst days 6.2% | a drawdown of 30.0% or less, and 6.0% or less lost on the worst hundredth of days | A risk limit would have ended the strategy before the backtest did. |
| market | pass | -0.107 | a correlation with holding BTC between -0.6 and 0.6 | What moves with the market can be had for the price of one trade. |
| holdout | FAIL | not opened | a Sharpe ratio of 0.00 or more over at least 500 bars nobody has looked at | Another gate had already failed, so the holdout stays locked for a study that needs it. |

### funding-carry

Failed: net-positive, stress, plateau, deflated-sharpe, snooping, periods, symbols, capacity, tail, holdout.

| Gate |  | Observed | Required | Why |
| --- | --- | --- | --- | --- |
| observations | pass | 3231 bars, 1333 trades | at least 2000 bars and 100 trades | With few observations every ratio is wide enough to hold zero and a fortune. |
| leakage | pass | 0 runs differ | the same decisions with the future altered after 8 bars | 414630 decisions came out the same on histories that share only the past. |
| costs | pass | fee 0.00045, half spread 0.0002, impact 0.01, funding paid | fee 0.00045, half spread 0.0001, impact 0.001, or more, and funding paid | The assumed costs are ones a small taker gets. |
| net-positive | FAIL | -1.804 | a yearly Sharpe ratio above 0 after costs | Before costs it made -5.8% of equity, and costs with funding took 13.5%. |
| stress | FAIL | -3.531 | a Sharpe ratio above 0 with 2 times the costs and 1 more bar of delay | It was -1.80 under the assumed costs. |
| plateau | FAIL | -2.933 | a Sharpe ratio above 0, and 50.0% of it or more for the median neighbour | The chosen one has -1.80, and its 2 neighbours run from -3.04 to -2.83. |
| deflated-sharpe | FAIL | 0.001 | a probability of 0.95 or more that the Sharpe ratio is above what luck gives | The best of 38 worthless trials is expected to show 3.66, and this one shows -1.80 over 3081 independent bars. |
| overfitting | pass | 0.075 | a probability of backtest overfitting of 0.2 or less | In 7.5% of 924 splits the best of 38 configurations on one half was in the lower half on the other. |
| snooping | FAIL | 1.000 | a p-value of 0.05 or less | Hansen's test over the 8 configurations of the strategy against holding cash, times the 5 strategies of the study. |
| periods | FAIL | 50.0% of periods and 0.0% of paths positive, -25.7% without the best period | 50.0% of 4 periods, 80.0% of the cross-validation paths, and a profit without the best period | By period: 0.2%, -9.3%, -16.5%, 6.4%. Choosing again on purged training parts gave Sharpe ratios from -3.28 to -1.92. |
| symbols | FAIL | 20.0% of symbols positive, -26.3% without the best one | 50.0% of the symbols, and a profit without the best one | XRP brought in 7.1% of -19.2%. |
| universe | pass | every symbol of the dataset | a universe that was not picked by hand | What the dataset itself leaves out cannot be seen from inside it. |
| capacity | FAIL | 10.0% of a bar's volume, Sharpe ratio -2.57 at 5 times the size | 5.0% or less in 99 of 100 trades, and a profit at 5 times the size | The size of the study is the least it has to carry. |
| tail | FAIL | drawdown 33.9%, worst days 6.1% | a drawdown of 30.0% or less, and 6.0% or less lost on the worst hundredth of days | A risk limit would have ended the strategy before the backtest did. |
| market | pass | -0.149 | a correlation with holding BTC between -0.6 and 0.6 | What moves with the market can be had for the price of one trade. |
| holdout | FAIL | not opened | a Sharpe ratio of 0.00 or more over at least 500 bars nobody has looked at | Another gate had already failed, so the holdout stays locked for a study that needs it. |

### ml-ranker

Failed: net-positive, stress, plateau, deflated-sharpe, snooping, periods, symbols, capacity, holdout.

| Gate |  | Observed | Required | Why |
| --- | --- | --- | --- | --- |
| observations | pass | 3231 bars, 293 trades | at least 2000 bars and 100 trades | With few observations every ratio is wide enough to hold zero and a fortune. |
| leakage | pass | 0 runs differ | the same decisions with the future altered after 8 bars | 430200 decisions came out the same on histories that share only the past. |
| costs | pass | fee 0.00045, half spread 0.0002, impact 0.01, funding paid | fee 0.00045, half spread 0.0001, impact 0.001, or more, and funding paid | The assumed costs are ones a small taker gets. |
| net-positive | FAIL | -0.779 | a yearly Sharpe ratio above 0 after costs | Before costs it made 1.1% of equity, and costs with funding took 4.1%. |
| stress | FAIL | -1.778 | a Sharpe ratio above 0 with 2 times the costs and 1 more bar of delay | It was -0.78 under the assumed costs. |
| plateau | FAIL | -4.457 | a Sharpe ratio above 0, and 50.0% of it or more for the median neighbour | The chosen one has -0.78, and its 3 neighbours run from -5.42 to -1.14. |
| deflated-sharpe | FAIL | 0.004 | a probability of 0.95 or more that the Sharpe ratio is above what luck gives | The best of 38 worthless trials is expected to show 3.57, and this one shows -0.78 over 3231 independent bars. |
| overfitting | pass | 0.075 | a probability of backtest overfitting of 0.2 or less | In 7.5% of 924 splits the best of 38 configurations on one half was in the lower half on the other. |
| snooping | FAIL | 1.000 | a p-value of 0.05 or less | Hansen's test over the 6 configurations of the strategy against holding cash, times the 5 strategies of the study. |
| periods | FAIL | 0.0% of periods and 0.0% of paths positive, -3.0% without the best period | 50.0% of 4 periods, 80.0% of the cross-validation paths, and a profit without the best period | By period: 0.0%, -2.3%, -0.7%, 0.0%. Choosing again on purged training parts gave Sharpe ratios from -2.80 to -1.38. |
| symbols | FAIL | 50.0% of symbols positive, -5.6% without the best one | 50.0% of the symbols, and a profit without the best one | ONDO brought in 2.5% of -3.0%. |
| universe | pass | every symbol of the dataset | a universe that was not picked by hand | What the dataset itself leaves out cannot be seen from inside it. |
| capacity | FAIL | 10.0% of a bar's volume, Sharpe ratio -1.39 at 5 times the size | 5.0% or less in 99 of 100 trades, and a profit at 5 times the size | The size of the study is the least it has to carry. |
| tail | pass | drawdown 8.9%, worst days 3.9% | a drawdown of 30.0% or less, and 6.0% or less lost on the worst hundredth of days | A risk limit would have ended the strategy before the backtest did. |
| market | pass | -0.001 | a correlation with holding BTC between -0.6 and 0.6 | What moves with the market can be had for the price of one trade. |
| holdout | FAIL | not opened | a Sharpe ratio of 0.00 or more over at least 500 bars nobody has looked at | Another gate had already failed, so the holdout stays locked for a study that needs it. |

## Volatility forecasts

Mean squared return of the next 24 bars, fitted on the first 1500 bars and again every 504, on the research part. The naive forecast is that of the last 24 bars. Loss is QLIKE, lower is better, and the p-value is that of Diebold and Mariano for the model being better, without a correction for the 30 tests in the table.

| Symbol | Model | Forecasts | Model loss | Naive loss | p |  |
| --- | --- | --- | --- | --- | --- | --- |
| BTC | har | 104 | 0.469 | 1.111 | 0.0040 | beats naive |
| BTC | garch | 104 | 0.460 | 1.111 | 0.0036 | beats naive |
| BTC | ewma | 104 | 0.770 | 1.111 | 0.0118 | beats naive |
| ETH | har | 104 | 0.541 | 1.644 | 0.0165 | beats naive |
| ETH | garch | 104 | 0.576 | 1.644 | 0.0177 | beats naive |
| ETH | ewma | 104 | 0.989 | 1.644 | 0.0175 | beats naive |
| ZEC | har | 104 | 0.394 | 0.472 | 0.2277 |  |
| ZEC | garch | 104 | 0.303 | 0.472 | 0.0147 | beats naive |
| ZEC | ewma | 104 | 0.341 | 0.472 | 0.0123 | beats naive |
| HYPE | har | 104 | 0.420 | 0.706 | 0.0050 | beats naive |
| HYPE | garch | 104 | 0.420 | 0.706 | 0.0101 | beats naive |
| HYPE | ewma | 104 | 0.626 | 0.706 | 0.0500 | beats naive |
| SOL | har | 104 | 0.386 | 0.628 | 0.0157 | beats naive |
| SOL | garch | 104 | 0.356 | 0.628 | 0.0025 | beats naive |
| SOL | ewma | 104 | 0.434 | 0.628 | 0.0042 | beats naive |
| NEAR | har | 104 | 0.533 | 0.434 | 0.8419 |  |
| NEAR | garch | 104 | 0.305 | 0.434 | 0.0008 | beats naive |
| NEAR | ewma | 104 | 0.307 | 0.434 | 0.0020 | beats naive |
| XRP | har | 104 | 5.593 | 1.019 | 0.9878 |  |
| XRP | garch | 104 | 0.462 | 1.019 | 0.0579 |  |
| XRP | ewma | 104 | 0.713 | 1.019 | 0.0214 | beats naive |
| PUMP | har | 104 | 0.204 | 0.319 | 0.0111 | beats naive |
| PUMP | garch | 104 | 0.197 | 0.319 | 0.0019 | beats naive |
| PUMP | ewma | 104 | 0.221 | 0.319 | 0.0047 | beats naive |
| STRK | har | 104 | 0.740 | 0.717 | 0.5626 |  |
| STRK | garch | 104 | 0.561 | 0.717 | 0.0066 | beats naive |
| STRK | ewma | 104 | 0.587 | 0.717 | 0.0192 | beats naive |
| ONDO | har | 104 | 0.547 | 0.677 | 0.0615 |  |
| ONDO | garch | 104 | 0.395 | 0.677 | 0.0199 | beats naive |
| ONDO | ewma | 104 | 0.473 | 0.677 | 0.0142 | beats naive |

## Limits

- 0.37 years is one stretch of one market. Nothing here says how the strategies do in another.
- The list of symbols was made on 2026-12-23, after the period it covers. Coins that were delisted or fell out of favour in between are not in the data, and no gate can see that.
- Costs are assumed: a fee of 4.5 basis points, a half spread of 2.0 basis points for every symbol, and an impact of 0.01 times the square root of the share of the bar's volume, at an account of 100000.
- Orders fill at the open of the bar, 1 bar after the decision. Candles do not show what stood in the book.
- Trials that nobody ran through this ledger are not counted.
- While the code was written, the first two configurations of each strategy were run once over the whole dataset, the holdout included, with other splits. All ten lost money. They are not in the ledger. No grid, strategy, or threshold was changed because of them, but the holdout is not one that nobody has ever seen.

## Reproduce

| Bundle | Digest |
| --- | --- |
| ts-momentum | `1ac40f466b9b5178324db2f318f17b1b11914c66d582361e3986e39fe6aa23a6` |
| xs-momentum | `5c6718570f72760a5639845523a15ab8ec8bac7d9fc024161cd73d5e4d35d2ce` |
| reversal | `ba22689e76626f9b002cef06069b5b16d0b017cdb054f8785028882c87627f26` |
| funding-carry | `da414f428fb80de3cb19b1adcbf852566a4e9f1168f16758f4e9b16e6e6ed1d2` |
| ml-ranker | `d08fffb57a444b0b1f218daef6299930702472ba49a8afd6e33f67930528d9fb` |
