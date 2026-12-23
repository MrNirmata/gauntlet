# Statistics

`src/stats` answers two questions. Is agent B better than agent A, given repeated trials? Can this trading strategy be told apart from luck? This page says which method goes with which question, what the method assumes, and how the code was checked. It has no dependency outside `src/base`.

Every function that compares two groups takes the baseline first and the candidate second. A positive difference, and the alternative `"greater"`, mean the candidate is the larger one. Random methods take a `Prng`, so a result can be computed again. Input that has no answer throws `invalid-argument`. A NaN is never returned as a p-value.

## Comparing agents

| Question                                      | Function                                                       | Notes                                                                  |
| --------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------- |
| What is the pass rate?                        | `wilson`                                                       | On average it covers at its level.                                     |
| Does the pass rate clear a gate, at worst?    | `clopperPearson`                                               | Never covers less than its level. Wider.                               |
| Rate of B minus rate of A, independent trials | `newcombe`, `twoProportionTest`                                | With under 5 expected passes or failures in a group use `fisherExact`. |
| The same task and seed under both agents      | `mcnemarExact`                                                 | Only the pairs that disagree count.                                    |
| Many trials on each of many tasks             | `pairedClusterBootstrap`                                       | The default for a suite.                                               |
| The same, as a p-value                        | `pairedPermutationTest` on the per-task rates                  | Exact up to 13 tasks with the default 9999 resamples.                  |
| Scores, tokens, or time                       | `welchT`, `pairedT`, `mannWhitney`, `wilcoxonSignedRank`       | The rank tests do not care about outliers.                             |
| Several metrics or several agents at once     | `holm`, `benjaminiHochberg`                                    | See below.                                                             |
| Can the run stop now?                         | `BettingSequence`, `Sprt`                                      | See below.                                                             |
| How many trials are needed?                   | `proportionSampleSize`, `proportionDetectable`, `designEffect` |                                                                        |
| Which tasks are weak?                         | `shrinkRates`                                                  | Not the raw rates.                                                     |
| Do two graders agree?                         | `cohenKappa`, `krippendorffAlpha`                              |                                                                        |
| Does a confidence mean what it says?          | `brierScore`, `expectedCalibrationError`, `rocAuc`             |                                                                        |

### Trials are nested in tasks

Eight trials on each of 30 tasks are not 240 independent trials. In a simulation where half of the tasks pass 90% of the time and the others 30%, a 95% Wilson interval over the pooled trials held the true rate in 68% of 4000 runs. The cluster bootstrap, over 2000 runs each:

| Tasks | Trials each | Draw tasks and trials | Draw tasks only |
| ----- | ----------- | --------------------- | --------------- |
| 8     | 8           | 93.0%                 | 90.9%           |
| 15    | 8           | 94.6%                 | 92.7%           |
| 30    | 8           | 94.8%                 | 93.9%           |
| 30    | 2           | 97.7%                 | 95.2%           |
| 60    | 8           | 94.8%                 | 95.8%           |

Drawing trials as well counts the noise inside a task a second time, so it is too wide when there are two trials per task. It is the default because its error is on the safe side. `trials: "keep"` is the other one. What is estimated is the mean over tasks, with each task counted once. More trials per task do not make up for few tasks: `designEffect` gives the exchange rate.

### Watching a run

A confidence interval is good for one look. A 95% Wilson interval on a fair coin, looked at after every trial from 10 to 1000, missed the true rate at some look in 46% of 1000 runs. The posterior probability that B beats A has the same problem.

`BettingSequence` and `BernsteinSequence` hold at every look at once. The share of 1000 runs in which the 95% sequence missed the true rate at any of 1000 looks:

| True rate | Betting | Bernstein |
| --------- | ------- | --------- |
| 0.05      | 1.0%    | 1.1%      |
| 0.5       | 4.1%    | 1.2%      |
| 0.93      | 1.2%    | 1.2%      |

The price is width. The mean width over 60 runs at a true rate of 0.9:

| Trials | Betting | Bernstein | Wilson, one look |
| ------ | ------- | --------- | ---------------- |
| 30     | 0.309   | 0.383     | 0.214            |
| 100    | 0.163   | 0.196     | 0.115            |
| 300    | 0.104   | 0.117     | 0.067            |
| 1000   | 0.065   | 0.066     | 0.037            |
| 3000   | 0.045   | 0.043     | 0.022            |

To compare two agents, run both on the same task and seed, push the difference, and set the bounds to -1 and 1. The run is over when the interval leaves 0. Each value needs the same mean given the ones before it, so the order of the tasks has to be random. A suite run in order breaks this. When the values cannot share one mean the sequence sets `contradicted`.

`Sprt` is for a choice between two fixed pass rates. It needs fewer trials than a fixed sample for the same error rates when one of the two is true. When the rate is between them it can run for a long time, so it needs a cap, and reaching the cap is not a decision.

### Many comparisons

`holm` bounds the chance of a single false finding, whatever the dependence between the tests. Use it for a release decision. `benjaminiHochberg` bounds the expected share of false ones among the findings, for independent or positively dependent tests. Use it to pick what to look at next. `benjaminiYekutieli` needs no such condition and is stricter. `romanoWolf` is for statistics that move together, and needs their joint bootstrap distribution.

### Small samples

A bootstrap cannot show a tail the sample did not. The 95% intervals for the mean of exponential values held it this often, over 1500 runs:

| Values | Percentile | BCa   |
| ------ | ---------- | ----- |
| 10     | 85.5%      | 87.5% |
| 20     | 91.4%      | 90.2% |
| 50     | 92.7%      | 93.5% |
| 100    | 93.4%      | 94.5% |

`expectedCalibrationError` is above 0 for a perfect forecaster: 0.176 on average with 30 forecasts in 10 bins, 0.100 with 100, and 0.031 with 1000. Compare it only at the same count and bins.

## Judging a strategy

| Question                                           | Function                                             |
| -------------------------------------------------- | ---------------------------------------------------- |
| How large is the Sharpe ratio, and how sure is it? | `sharpeRatio`, `annualizedSharpe`                    |
| Is it above a benchmark, with these tails?         | `probabilisticSharpe`, `minimumTrackRecord`          |
| Is it more than the best of everything tried?      | `deflatedSharpe`, `hansenSpa`                        |
| Does choosing by backtest work at all here?        | `backtestOverfitting`                                |
| Is a mean return different from 0?                 | `neweyWestMean`, `stationaryBootstrap`               |
| Does the series revert, or trend?                  | `augmentedDickeyFuller` with `kpss`, `varianceRatio` |
| Is one forecast better than another?               | `dieboldMariano`                                     |
| Is a coefficient real?                             | `ols` with `hc3`, or `{ hacLag }` for a time series  |

Sharpe ratios are per period everywhere except in `annualizedSharpe`. A yearly ratio passed to `probabilisticSharpe` along with a count of days gives a number near 1 that means nothing.

The best of many is good by luck. In 300 simulated searches over 50 strategies that were pure noise, 500 returns each, the winner had a probabilistic Sharpe ratio over 0.95 in 92% of them. The deflated ratio was over 0.95 in 0.3%. That holds only if `trials` counts everything that was tried, the discarded variants too. The formula cannot see what it was not told.

The methods ask different things, and passing one is not passing the others. `deflatedSharpe` needs only the winner and the spread of the trials, and assumes independent returns. `hansenSpa` needs the whole table of returns and keeps the dependence over time and between strategies. `backtestOverfitting` judges the selection and not the winner: a grid of equally good strategies also scores about 0.5.

`realityCheck` is White's original test, here for comparison. Clearly bad strategies in the table weaken it. `hansenSpa` does not have that fault.

`augmentedDickeyFuller` has a unit root as its null and `kpss` has stationarity. When both reject, or neither does, the data do not settle it. The p-value of `kpss` comes from a table that runs from 0.01 to 0.1, and `bound` says when the real one is outside.

`jarqueBera` uses the limit distribution. At a nominal 5% it rejected normal samples 2.6% of the time at 30 values, 4.0% at 100, and 5.1% at 1000, over 4000 runs each.

The block length of the stationary bootstrap is chosen from the data. It assumes the series is stationary. Resampling blocks from two regimes describes neither.

None of this corrects for a backtest that saw the future, left out costs, or used only assets that survived.

## Numerics

The upper tail is computed as itself and not as 1 minus the lower one, so a p-value of 1e-80 keeps 12 digits and does not become 0. `quantile(1 - p)` has already lost a small p. Use `upperQuantile(p)`.

The normal functions are rational approximations by Cody and Wichura. The other distributions rest on the incomplete beta and gamma functions, with Loader's form of the binomial mass in front. Quantiles are Newton steps on the logarithm of the tail inside a bracket.

Approximations, and where they start:

- `mannWhitney` and `wilcoxonSignedRank` are exact up to 50 values, ties included, and use a corrected normal limit above that.
- `kolmogorovSmirnov` is exact to 1000 values. Above that the relative error against scipy was under 1e-4 on a scan of n = 1001, 1500, 5000, and 50000.
- `kolmogorovSmirnovTwoSample` is exact while the product of the sample sizes is at most 4 million.
- `twoProportionTest`, `proportionPower`, `cohenKappa`, `rocAuc`, `ljungBox`, `jarqueBera`, and the time series tests use limit distributions.
- `meanPower` is exact for normal values.

A spread that is only rounding counts as none. If every task gains 0.1, the differences vary in the 17th digit, and a t test on them would give a p-value of 0. It throws.

## How it was checked

`test/stats/fixtures/generate.py` writes the reference values and names the version of each library.

| What                                                                                                             | Checked against                                                                  |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Special functions, tails, quantiles                                                                              | mpmath, 60 digits                                                                |
| Intervals, t tests, adjusted p-values, regression, power, ADF, KPSS, Ljung-Box                                   | statsmodels, scipy                                                               |
| Block length, variance ratio                                                                                     | arch                                                                             |
| Kappa, average precision, Brier score                                                                            | scikit-learn, statsmodels                                                        |
| Rank, permutation, and two-sample KS tests with ties                                                             | a listing of every arrangement                                                   |
| Newey-West                                                                                                       | statsmodels                                                                      |
| Krippendorff's alpha, deflated Sharpe ratio, minimum track record                                                | the worked examples in the papers                                                |
| PBO, reality check, SPA, Romano-Wolf, Diebold-Mariano, DeLong, confidence sequences                              | a second version in Python that follows the published formulas without shortcuts |
| Confidence sequences, SPRT, cluster and block bootstrap, Sharpe intervals, ADF and variance ratio size, SPA size | simulation with fixed seeds                                                      |

In four places the reference was the one that was off. The F quantile in scipy 1.18.1 is off by 6e-6 at an upper tail of 1e-12. Its `wilcoxon` takes tied differences as distinct with `method="exact"`, and with `method="asymptotic"` it ranks the rounding noise of differences that tie on paper. Its Kolmogorov distribution is an approximation above n = 140, good to 7 digits. The fixtures use 60-digit roots, a full listing, rounded differences, and the exact routine in those places.

The second versions in Python share an author with the code. They catch a slip in a shortcut and not a misread formula. That is what the simulations and the published examples are for. The worked examples and the two confidence sequence theorems were read in the papers themselves.

## Sources

- Bailey, Borwein, Lopez de Prado, Zhu (2017). The probability of backtest overfitting. Journal of Computational Finance 20(4).
- Bailey, Lopez de Prado (2012). The Sharpe ratio efficient frontier. Journal of Risk 15(2).
- Bailey, Lopez de Prado (2014). The deflated Sharpe ratio. Journal of Portfolio Management 40(5).
- Benjamini, Hochberg (1995). Controlling the false discovery rate. JRSS B 57(1).
- Benjamini, Yekutieli (2001). The control of the false discovery rate in multiple testing under dependency. Annals of Statistics 29(4).
- Clopper, Pearson (1934). The use of confidence or fiducial limits illustrated in the case of the binomial. Biometrika 26(4).
- Cody (1969). Rational Chebyshev approximations for the error function. Mathematics of Computation 23.
- Davison, Hinkley (1997). Bootstrap Methods and their Application, section 3.8.
- DeLong, DeLong, Clarke-Pearson (1988). Comparing the areas under two or more correlated ROC curves. Biometrics 44(3).
- Diebold, Mariano (1995). Comparing predictive accuracy. JBES 13(3).
- DiDonato, Morris (1992). Algorithm 708. ACM TOMS 18(3).
- Efron (1987). Better bootstrap confidence intervals. JASA 82(397).
- Fleiss, Cohen, Everitt (1969). Large sample standard errors of kappa and weighted kappa. Psychological Bulletin 72(5).
- Hansen (2005). A test for superior predictive ability. JBES 23(4).
- Harvey, Leybourne, Newbold (1997). Testing the equality of prediction mean squared errors. International Journal of Forecasting 13(2).
- Hobijn, Franses, Ooms (2004). Generalizations of the KPSS-test for stationarity. Statistica Neerlandica 58(4).
- Holm (1979). A simple sequentially rejective multiple test procedure. Scandinavian Journal of Statistics 6(2).
- Krippendorff (2011). Computing Krippendorff's alpha-reliability.
- Kwiatkowski, Phillips, Schmidt, Shin (1992). Testing the null hypothesis of stationarity. Journal of Econometrics 54.
- Lo (2002). The statistics of Sharpe ratios. Financial Analysts Journal 58(4).
- Lo, MacKinlay (1988). Stock market prices do not follow random walks. Review of Financial Studies 1(1).
- Loader (2000). Fast and accurate computation of binomial probabilities.
- MacKinnon (1994). Approximate asymptotic distribution functions for unit-root and cointegration tests. JBES 12(2). Critical values from the 2010 revision, Queen's Economics Department working paper 1227.
- Marsaglia, Tsang, Wang (2003). Evaluating Kolmogorov's distribution. Journal of Statistical Software 8(18).
- Mertens (2002). Comments on variance of the IID estimator in Lo.
- Murphy (1973). A new vector partition of the probability score. Journal of Applied Meteorology 12(4).
- Newcombe (1998). Interval estimation for the difference between independent proportions. Statistics in Medicine 17(8).
- Newcombe (2006). Confidence intervals for an effect size measure based on the Mann-Whitney statistic, part 2. Statistics in Medicine 25(4).
- Newey, West (1987). A simple, positive semi-definite, heteroskedasticity and autocorrelation consistent covariance matrix. Econometrica 55(3).
- Patton, Politis, White (2009). Correction to "Automatic block-length selection for the dependent bootstrap". Econometric Reviews 28(4).
- Phipson, Smyth (2010). Permutation p-values should never be zero. Statistical Applications in Genetics and Molecular Biology 9(1).
- Politis, Romano (1994). The stationary bootstrap. JASA 89(428).
- Politis, White (2004). Automatic block-length selection for the dependent bootstrap. Econometric Reviews 23(1).
- Romano, Wolf (2005). Exact and approximate stepdown methods for multiple hypothesis testing. JASA 100(469).
- Stephenson, Coelho, Jolliffe (2008). Two extra components in the Brier score decomposition. Weather and Forecasting 23(4).
- Streitberg, Rohmel (1986). Exact distributions for permutation and rank tests. Statistical Software Newsletter 12.
- Sun, Xu (2014). Fast implementation of DeLong's algorithm. IEEE Signal Processing Letters 21(11).
- Vrbik (2018). Small-sample corrections to Kolmogorov-Smirnov test statistic. Pioneer Journal of Theoretical and Applied Statistics 15.
- Wald (1945). Sequential tests of statistical hypotheses. Annals of Mathematical Statistics 16(2).
- Waudby-Smith, Ramdas (2024). Estimating means of bounded random variables by betting. JRSS B 86(1).
- White (2000). A reality check for data snooping. Econometrica 68(5).
- Wichura (1988). Algorithm AS 241. Applied Statistics 37(3).
- Wilson (1927). Probable inference, the law of succession, and statistical inference. JASA 22(158).
