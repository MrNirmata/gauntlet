# Calibration of the gates

Made by `node studies/calibration/run.ts`. Every line is that many markets with other seeds, each with its own study: four strategies with six configurations each, 4000 bars of four hours, six symbols, default thresholds. The market named noise-models has the one strategy that fits models, with four configurations.

| Market | Studies | A strategy passed | Rate | 95% interval | Looked good alone | Median best Sharpe |
| --- | --- | --- | --- | --- | --- | --- |
| noise-0 | 1000 | 0 | 0.0% | 0.0% to 0.4% | 13.8% | 0.77 |
| noise-0.5 | 1000 | 0 | 0.0% | 0.0% to 0.4% | 12.3% | 0.68 |
| noise-models | 300 | 0 | 0.0% | 0.0% to 1.2% | 2.3% | 0.00 |
| drift-1 | 1000 | 0 | 0.0% | 0.0% to 0.4% | 16.3% | 0.75 |
| momentum-0.5 | 300 | 0 | 0.0% | 0.0% to 1.2% | 44.7% | 1.26 |
| momentum-1 | 300 | 12 | 4.0% | 2.1% to 6.9% | 76.7% | 2.00 |
| momentum-1.5 | 300 | 74 | 24.7% | 19.9% to 29.9% | 97.7% | 2.86 |
| momentum-2 | 300 | 197 | 65.7% | 60.0% to 71.0% | 100.0% | 3.91 |
| momentum-3 | 300 | 293 | 97.7% | 95.3% to 99.1% | 100.0% | 6.00 |

- noise-0: No return can be forecast. Volatility clusters, tails are fat, and the symbols have a correlation of 0.
- noise-0.5: No return can be forecast. Volatility clusters, tails are fat, and the symbols have a correlation of 0.5.
- noise-models: The same noise for the strategy that fits a model again in each fold.
- drift-1: Every symbol drifts up by 100% a year and nothing else can be forecast.
- momentum-0.5: Each symbol leans toward the sign of its last 42 bars, with a yearly Sharpe ratio of 0.5 before costs.
- momentum-1: Each symbol leans toward the sign of its last 42 bars, with a yearly Sharpe ratio of 1 before costs.
- momentum-1.5: Each symbol leans toward the sign of its last 42 bars, with a yearly Sharpe ratio of 1.5 before costs.
- momentum-2: Each symbol leans toward the sign of its last 42 bars, with a yearly Sharpe ratio of 2 before costs.
- momentum-3: Each symbol leans toward the sign of its last 42 bars, with a yearly Sharpe ratio of 3 before costs.

Looked good alone: the best configuration of some strategy has a Sharpe ratio above zero at 95%, without a correction for how many were tried. Sharpe ratios are yearly and after costs.

## Share of candidates each gate failed

In brackets, the share that failed no other gate. The holdout counts only where it was opened.

| Gate | noise-0 | noise-0.5 | noise-models | drift-1 | momentum-0.5 | momentum-1 | momentum-1.5 | momentum-2 | momentum-3 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| observations | 0.0% (0.0%) | 0.0% (0.0%) | 34.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) |
| leakage | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) |
| costs | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) |
| net-positive | 48.5% (0.0%) | 55.6% (0.0%) | 50.3% (0.0%) | 58.8% (0.0%) | 33.4% (0.0%) | 31.0% (0.0%) | 32.7% (0.0%) | 33.0% (0.0%) | 34.1% (0.0%) |
| stress | 75.9% (0.0%) | 80.5% (0.0%) | 77.0% (0.0%) | 79.2% (0.0%) | 55.5% (0.0%) | 45.3% (0.0%) | 41.1% (0.0%) | 40.8% (0.0%) | 40.5% (0.0%) |
| plateau | 90.5% (0.0%) | 90.3% (0.0%) | 99.0% (0.0%) | 87.9% (0.0%) | 76.2% (0.1%) | 64.8% (0.4%) | 56.8% (1.8%) | 49.9% (2.2%) | 46.3% (0.9%) |
| deflated-sharpe | 100.0% (0.2%) | 100.0% (0.2%) | 100.0% (0.0%) | 100.0% (0.4%) | 99.8% (1.0%) | 97.9% (5.1%) | 88.3% (10.2%) | 71.8% (9.9%) | 52.3% (1.6%) |
| overfitting | 88.8% (0.0%) | 84.7% (0.0%) | 82.3% (0.0%) | 78.9% (0.0%) | 79.7% (0.1%) | 51.7% (0.1%) | 18.7% (0.2%) | 4.0% (0.1%) | 0.3% (0.1%) |
| snooping | 99.7% (0.0%) | 99.8% (0.0%) | 100.0% (0.0%) | 99.5% (0.0%) | 98.3% (0.0%) | 89.3% (0.0%) | 73.0% (0.0%) | 58.8% (0.0%) | 49.8% (0.0%) |
| periods | 83.7% (0.0%) | 87.0% (0.0%) | 92.7% (0.0%) | 85.8% (0.0%) | 69.1% (0.0%) | 55.3% (0.0%) | 46.5% (0.0%) | 44.5% (0.0%) | 44.3% (0.0%) |
| symbols | 74.3% (0.0%) | 80.5% (0.0%) | 85.0% (0.0%) | 80.6% (0.0%) | 58.7% (0.0%) | 46.2% (0.0%) | 42.8% (0.0%) | 42.3% (0.0%) | 42.2% (0.0%) |
| universe | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) |
| capacity | 61.9% (0.0%) | 69.5% (0.0%) | 66.0% (0.0%) | 71.1% (0.0%) | 44.6% (0.0%) | 38.0% (0.0%) | 37.0% (0.0%) | 36.8% (0.0%) | 40.1% (3.3%) |
| tail | 68.3% (0.0%) | 52.1% (0.0%) | 15.7% (0.0%) | 38.5% (0.0%) | 63.0% (0.0%) | 58.8% (0.0%) | 54.8% (0.2%) | 52.8% (1.0%) | 49.6% (1.2%) |
| market | 0.0% (0.0%) | 0.0% (0.0%) | 32.3% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) |
| holdout | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.0% (0.0%) | 0.4% (0.4%) | 2.3% (2.3%) | 3.5% (3.5%) | 1.3% (1.3%) |

## Planted mistakes

Each mistake over 100 seeds. Caught: the gate that is there for it failed. Rejected: some gate failed.

| Mistake |  | Gate | Caught | Rejected | Median Sharpe |
| --- | --- | --- | --- | --- | --- |
| look-ahead | A signal column that is off by one bar. | leakage | 100 of 100 | 100 of 100 | 20.76 |
| whole-sample-zscore | A normalisation over the whole sample. | leakage | 100 of 100 | 100 of 100 | 2.29 |
| survivors | A universe of the symbols that are still listed today. | universe | 99 of 100 | 100 of 100 | 0.89 |
| free-trading | A real effect of one bar, traded for free. | costs | 100 of 100 | 100 of 100 | 5.04 |
| ignored-costs | A weaker effect of one bar with costs, which are larger than it is. | net-positive | 99 of 100 | 100 of 100 | -1.96 |
| searched-grid | The best of 200 strategies that hold random signs. | deflated-sharpe | 100 of 100 | 100 of 100 | 2.14 |
| bull-market | Holding everything in a bull market. | market | 100 of 100 | 100 of 100 | 3.48 |
| one-winner | One symbol that went up four hundred times while the others halved. | symbols | 100 of 100 | 100 of 100 | 1.37 |
| too-large | A fortune put through a market of small trades. | capacity | 100 of 100 | 100 of 100 | 6.32 |
