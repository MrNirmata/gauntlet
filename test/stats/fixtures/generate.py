"""Writes the reference values the tests in test/stats compare against.

    uv venv statsref
    uv pip install --python statsref/bin/python \
        numpy==2.5.5 scipy==1.18.1 statsmodels==0.15.0 scikit-learn==1.10.0 \
        pandas==3.1.2 mpmath==1.4.1 arch==9.0.0
    statsref/bin/python test/stats/fixtures/generate.py
    pnpm exec biome check --write test/stats/fixtures

Values come from those libraries. Where a function here starts with naive_,
no library in the list has the method, or the library's version is not exact,
and the published formula is written out as directly as possible, without the
shortcuts the TypeScript takes.
"""

import itertools
import json
import math
import warnings
from pathlib import Path

import mpmath as mp
import numpy as np
import pandas as pd
import scipy.optimize
import scipy.stats as st
import sklearn.metrics as skm
import statsmodels.api as sm
import statsmodels.stats.power as smp
from arch.bootstrap import optimal_block_length
from arch.unitroot import VarianceRatio
from scipy.stats._ksstats import _kolmogn_DMTW
from statsmodels.stats.contingency_tables import mcnemar
from statsmodels.stats.diagnostic import acorr_ljungbox
from statsmodels.stats.inter_rater import cohens_kappa, fleiss_kappa
from statsmodels.stats.multitest import multipletests
from statsmodels.stats.proportion import (
    confint_proportions_2indep,
    power_proportions_2indep,
    proportion_confint,
    proportions_ztest,
    samplesize_proportions_2indep_onetail,
)
from statsmodels.tsa.stattools import adfuller, kpss

warnings.filterwarnings("ignore")
mp.mp.dps = 60
HERE = Path(__file__).parent
rng = np.random.default_rng(20260101)


def plain(value):
    if isinstance(value, dict):
        return {str(key): plain(entry) for key, entry in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(entry) for entry in value]
    if isinstance(value, np.ndarray):
        return plain(value.tolist())
    if isinstance(value, (bool, np.bool_)):
        return bool(value)
    if isinstance(value, (int, np.integer)):
        return int(value)
    if value is None or isinstance(value, str):
        return value
    return float(value)


def save(name, data):
    (HERE / f"{name}.json").write_text(json.dumps(plain(data), allow_nan=False) + "\n")


# Special functions and distributions, from 60-digit arithmetic.


def beta_tails(a, b, x):
    x = mp.mpf(x)
    return (
        mp.betainc(a, b, 0, x, regularized=True),
        mp.betainc(a, b, x, 1, regularized=True),
    )


def gamma_tails(a, x):
    return (
        mp.gammainc(a, 0, mp.mpf(x), regularized=True),
        mp.gammainc(a, mp.mpf(x), mp.inf, regularized=True),
    )


def normal_quantile(p):
    p = mp.mpf(p)
    if p > mp.mpf("1e-20"):
        return mp.sqrt(2) * mp.erfinv(2 * p - 1)
    log_tail = lambda z: mp.log(mp.erfc(-z / mp.sqrt(2)) / 2) - mp.log(p)
    return mp.findroot(log_tail, -mp.sqrt(-2 * mp.log(p)))


def special():
    log_gamma = [1e-300, 1e-10, 0.1, 0.4999, 0.5, 0.77, 0.999999, 1.0000001, 1.3]
    log_gamma += [1.5, 1.99999, 2.00001, 2.4, 2.5, 3.7, 9.99, 10, 11.5, 100, 1e5, 1e12]
    log_beta = [(0.5, 0.5), (3, 12), (0.01, 30), (50, 80), (1e4, 2), (1e6, 1e6), (5, 1e8)]
    erf = [-6, -1, -0.47, -0.3, 1e-20, 0.1, 0.46, 0.47, 1, 2, 3.99, 4.01, 10, 20.123456, 26]
    sf = [-20.7, -3, -0.66, 0, 0.3, 0.67, 1.96, 5, 12.34567, 30.1, 37.5]
    quantile = [1e-307, 1e-200, 1e-50, 1e-15, 1e-5, 0.02, 0.07, 0.08, 0.3, 0.6, 0.95, 0.999]
    beta = [(0.5, 0.5, 0.3), (0.5, 500, 0.05), (2, 3, 0.9), (50, 60, 0.2), (50, 60, 0.7)]
    beta += [(1000, 1200, 0.4), (0.01, 0.02, 0.5), (300, 2, 0.5), (1e4, 1e4, 0.48)]
    beta += [(5, 1e5, 1e-3), (20, 1, 0.999)]
    gamma = [(0.5, 0.1), (0.5, 50), (3, 1e-5), (10, 11), (10, 12), (100, 40), (100, 300)]
    gamma += [(1e4, 1.1e4), (1e4, 9000), (1e6, 1.005e6), (0.05, 2)]
    return {
        "logGamma": [[x, mp.loggamma(mp.mpf(x))] for x in log_gamma],
        "logBeta": [[a, b, mp.log(mp.beta(mp.mpf(a), mp.mpf(b)))] for a, b in log_beta],
        "erf": [[x, mp.erf(mp.mpf(x)), mp.erfc(mp.mpf(x))] for x in erf],
        "normalSf": [[z, mp.erfc(mp.mpf(z) / mp.sqrt(2)) / 2] for z in sf],
        "normalQuantile": [[p, normal_quantile(p)] for p in quantile],
        "incompleteBeta": [[a, b, x, *beta_tails(a, b, x)] for a, b, x in beta],
        "incompleteGamma": [[a, x, *gamma_tails(a, x)] for a, x in gamma],
    }


def t_sf(t, n):
    t, n = mp.mpf(t), mp.mpf(n)
    return mp.betainc(n / 2, 0.5, 0, n / (n + t * t), regularized=True) / 2


def f_sf(x, a, b):
    a, b = mp.mpf(a), mp.mpf(b)
    return mp.betainc(b / 2, a / 2, 0, b / (b + a * mp.mpf(x)), regularized=True)


def distributions():
    t = [(n, x) for n in [0.3, 1, 2.5, 9, 40, 1e4, 1e6] for x in [1e-3, 1, 2.3263, 8, 37]]
    f = [(3, 7, 2.2), (1, 1e6, 4), (1e6, 1, 4), (1000, 0.5, 3), (40, 60, 9)]
    chi = [(1, 3.84), (1, 200), (5, 0.01), (30, 90), (500, 400)]
    binomial = [(10, 0.3, 4), (10, 0.3, 0), (1000, 0.01, 40), (1000, 0.999, 950), (7, 0.5, 6)]
    poisson = [(3.5, 0), (3.5, 12), (400, 300), (400, 520), (0.01, 3)]
    levels = [1e-12, 1e-8, 0.01, 0.3, 0.8, 0.999]
    half = mp.mpf(1) / 2
    named = [
        ("t", [n], st.t(n), lambda x, n=n: (1 - t_sf(x, n), t_sf(x, n)) if x > 0 else (t_sf(x, n), 1 - t_sf(x, n)))
        for n in [1, 2.5, 30, 1e6]
    ]
    named += [("chiSquare", [n], st.chi2(n), lambda x, n=n: gamma_tails(n * half, x / 2)) for n in [0.4, 1, 7, 300]]
    named += [
        ("f", [a, b], st.f(a, b), lambda x, a=a, b=b: (1 - f_sf(x, a, b), f_sf(x, a, b)))
        for a, b in [(3, 7), (1, 40), (200, 5)]
    ]
    named += [("beta", [a, b], st.beta(a, b), lambda x, a=a, b=b: beta_tails(a, b, x)) for a, b in [(0.5, 0.5), (3, 19), (400, 300)]]

    def refined(tail, p, guess):
        """scipy's answer is only the start: at 1e-12 its F quantile is off by 6e-6."""
        if guess in (0, 1):
            return guess
        solve = lambda x: mp.log(tail(x)) - mp.log(mp.mpf(p))
        # A step that stays inside (0, 1) for the beta distribution.
        nearby = mp.mpf(guess) - mp.mpf("1e-7") * min(abs(guess), abs(1 - guess))
        return mp.findroot(solve, (mp.mpf(guess), nearby), tol=1e-25)

    def binomial_row(n, p, k):
        q = mp.mpf(p)
        mass = [mp.binomial(n, i) * q**i * (1 - q) ** (n - i) for i in range(n + 1)]
        return [n, p, k, mass[k], mp.fsum(mass[: k + 1]), mp.fsum(mass[k + 1 :])]

    def poisson_row(mean, k):
        upper, lower = gamma_tails(k + 1, mean)
        return [mean, k, mp.exp(-mp.mpf(mean)) * mp.mpf(mean) ** k / mp.factorial(k), lower, upper]

    return {
        "tSf": [[n, x, t_sf(x, n)] for n, x in t],
        "fSf": [[a, b, x, f_sf(x, a, b)] for a, b, x in f],
        "chiSquareSf": [[n, x, gamma_tails(mp.mpf(n) / 2, mp.mpf(x) / 2)[1]] for n, x in chi],
        "binomial": [binomial_row(*row) for row in binomial],
        "poisson": [poisson_row(*row) for row in poisson],
        "quantiles": [
            {
                "name": name,
                "shape": shape,
                "p": levels,
                "quantile": [refined(lambda x: tails(x)[0], p, d.ppf(p)) for p in levels],
                "upperQuantile": [refined(lambda x: tails(x)[1], p, d.isf(p)) for p in levels],
                "pdf": d.pdf(d.ppf(0.3)),
            }
            for name, shape, d, tails in named
        ],
    }


# Classical tests.


def naive_two_sided(values, observed):
    values = np.asarray(values)
    low = np.mean(values <= observed + 1e-9)
    high = np.mean(values >= observed - 1e-9)
    return {"less": low, "greater": high, "two-sided": min(1, 2 * min(low, high))}


def naive_rank_sum(a, b):
    ranks = st.rankdata(np.concatenate([a, b]))
    correction = len(b) * (len(b) + 1) / 2
    every = [
        sum(ranks[list(chosen)]) - correction
        for chosen in itertools.combinations(range(len(ranks)), len(b))
    ]
    observed = ranks[len(a) :].sum() - correction
    return {"statistic": observed, **naive_two_sided(every, observed)}


def naive_signed_rank(a, b):
    gaps = np.round(np.asarray(b) - np.asarray(a), 9)
    gaps = gaps[gaps != 0]
    ranks = st.rankdata(np.abs(gaps))
    every = [
        float(np.dot(signs, ranks)) for signs in itertools.product([0, 1], repeat=len(gaps))
    ]
    observed = ranks[gaps > 0].sum()
    return {"statistic": observed, **naive_two_sided(every, observed)}


def naive_permutation(a, b):
    pooled = np.concatenate([a, b])
    every = []
    for chosen in itertools.combinations(range(len(pooled)), len(a)):
        mask = np.zeros(len(pooled), bool)
        mask[list(chosen)] = True
        every.append(pooled[~mask].mean() - pooled[mask].mean())
    observed = np.mean(b) - np.mean(a)
    return {"statistic": observed, **naive_two_sided(every, observed)}


def naive_two_sample_ks(a, b):
    pooled = np.sort(np.concatenate([a, b]))
    points = np.unique(pooled)

    def distance(x, y):
        return max(abs(np.mean(x <= v) - np.mean(y <= v)) for v in points)

    observed = distance(np.asarray(a), np.asarray(b))
    hits = total = 0
    for chosen in itertools.combinations(range(len(pooled)), len(a)):
        mask = np.zeros(len(pooled), bool)
        mask[list(chosen)] = True
        total += 1
        hits += distance(pooled[mask], pooled[~mask]) >= observed - 1e-12
    return {"statistic": observed, "pValue": hits / total}


def kolmogorov_sf(d, n):
    # kstwo switches to an expansion above n = 140 that is good to 7 digits.
    if n > 1000 or n * d * d > 4:
        return st.kstwo.sf(d, n)
    return 1 - _kolmogn_DMTW(n, d)


def classical():
    a = np.round(rng.normal(10, 2, 9), 3)
    b = np.round(rng.normal(12, 4, 7), 3)
    pair = np.round(a + rng.normal(0.8, 1.5, 9), 3)
    tied_a = np.array([1, 2, 2, 3, 3, 3, 5, 4.0])
    tied_b = np.array([2, 3, 4, 4, 5, 6, 6.0])
    tied_pair = np.array([2, 2, 4, 3, 5, 1, 7, 6.0])
    big_a = np.round(rng.normal(0, 1, 60), 1)
    big_b = np.round(rng.normal(0.4, 1.3, 55), 1)
    big_pair = np.round(big_a + rng.normal(0.2, 1, 60), 1)
    sides = {"two-sided": "two-sided", "greater": "less", "less": "greater"}

    def by_side(test):
        return {ours: test(theirs) for ours, theirs in sides.items()}

    welch = st.ttest_ind(b, a, equal_var=False)
    paired = st.ttest_rel(pair, a)
    counts = [(3, 40, 12, 38), (0, 10, 4, 12), (90, 100, 97, 100), (5, 9, 5, 9), (450, 1000, 520, 1000)]
    p_values = np.round(np.concatenate([rng.uniform(0, 0.02, 6), rng.uniform(0, 1, 9)]), 5)
    observed = np.array([3.1, 0.4, 2.2, 1.9, -0.5])
    factor = rng.normal(size=(200, 1))
    null = np.round(0.7 * factor + 0.7 * rng.normal(size=(200, 5)), 4)

    def naive_romano_wolf():
        order = np.argsort(-observed)
        adjusted, floor = np.zeros(5), 0.0
        for place in range(5):
            rest = order[place:]
            p = (1 + np.sum(null[:, rest].max(axis=1) >= observed[order[place]])) / 201
            floor = max(floor, p)
            adjusted[order[place]] = floor
        return adjusted

    return {
        "a": a, "b": b, "pair": pair,
        "tiedA": tied_a, "tiedB": tied_b, "tiedPair": tied_pair,
        "bigA": big_a, "bigB": big_b, "bigPair": big_pair,
        "welch": {
            "statistic": welch.statistic, "freedom": welch.df,
            "p": by_side(lambda side: st.ttest_ind(a, b, equal_var=False, alternative=side).pvalue),
            "interval": list(welch.confidence_interval(0.9)),
        },
        "paired": {
            "statistic": paired.statistic, "p": paired.pvalue,
            "interval": list(paired.confidence_interval(0.95)),
        },
        "mannWhitneyExact": {
            "statistic": st.mannwhitneyu(b, a).statistic,
            "p": by_side(lambda side: st.mannwhitneyu(a, b, alternative=side, method="exact").pvalue),
        },
        "mannWhitneyTied": naive_rank_sum(tied_a, tied_b),
        "mannWhitneyLarge": {
            "statistic": st.mannwhitneyu(big_b, big_a).statistic,
            "p": by_side(lambda side: st.mannwhitneyu(big_a, big_b, alternative=side, method="asymptotic").pvalue),
        },
        # Not scipy's exact method: two of these differences tie, and it takes
        # them as distinct.
        "wilcoxonExact": naive_signed_rank(a, pair),
        "wilcoxonTied": naive_signed_rank(tied_a, tied_pair),
        "wilcoxonLarge": {
            # Rounded, or scipy ranks the rounding noise of tied differences.
            "p": {side: st.wilcoxon(np.round(big_pair - big_a, 9), alternative=side, method="asymptotic", correction=True).pvalue for side in sides},
        },
        "permutation": naive_permutation(a, b),
        "permutationTied": naive_permutation(tied_a, tied_b),
        "proportions": [
            {
                "baseline": {"successes": x, "trials": n},
                "candidate": {"successes": y, "trials": m},
                "wilson": proportion_confint(y, m, 0.05, "wilson"),
                "clopperPearson": proportion_confint(y, m, 0.05, "beta"),
                "newcombe": confint_proportions_2indep(y, m, x, n, method="newcomb"),
                "z": proportions_ztest([y, x], [m, n]),
                "fisher": {
                    side: st.fisher_exact([[y, m - y], [x, n - x]], alternative=side)[1]
                    for side in sides
                },
            }
            for x, n, y, m in counts
        ],
        "mcnemar": [[b_, c, mcnemar([[0, b_], [c, 0]], exact=True).pvalue] for b_, c in [(3, 12), (0, 6), (5, 5), (40, 71)]],
        "pValues": p_values,
        "adjusted": {
            name: multipletests(p_values, method=method)[1]
            for name, method in [("bonferroni", "bonferroni"), ("holm", "holm"), ("bh", "fdr_bh"), ("by", "fdr_by")]
        },
        "romanoWolf": {"observed": observed, "null": null, "adjusted": naive_romano_wolf()},
        "ks": {
            "oneSample": [st.kstest(a, st.norm(10, 2).cdf).statistic, st.kstest(a, st.norm(10, 2).cdf, method="exact").pvalue],
            "sf": [[d, n, kolmogorov_sf(d, n)] for d, n in [
                (0.6, 1), (0.05, 5), (0.15, 10), (0.4, 10), (0.7, 10), (0.99, 10), (0.08, 100),
                (0.19, 100), (0.21, 100), (0.5, 100), (0.03, 900), (0.02, 1500), (0.029, 1500), (0.035, 1500), (0.01, 20000),
            ]],
            "twoSample": [st.ks_2samp(a, b).statistic, st.ks_2samp(a, b, method="exact").pvalue],
            "twoSampleTied": naive_two_sample_ks(tied_a, tied_b),
        },
        "chiSquare": [[12, 30, 25, 18, 15], [20, 20, 20, 20, 20], *st.chisquare([12, 30, 25, 18, 15])],
    }


def bootstrap():
    # Spatial test A of Efron and Tibshirani (1993, table 14.1).
    x = [48, 36, 20, 29, 42, 42, 20, 42, 22, 41, 45, 14, 6, 0, 33, 28, 34, 4, 32, 24, 47, 41, 24, 26, 30, 41]
    limits = {
        name: list(st.bootstrap((x,), np.var, n_resamples=200_000, confidence_level=0.9, method=method, rng=1).confidence_interval)
        for name, method in [("percentile", "percentile"), ("bca", "BCa")]
    }
    return {"values": x, **limits}


def power():
    def means(test, d, n, alternative):
        return test.power(d, n, 0.05, alternative=alternative)

    two, one = smp.TTestIndPower(), smp.TTestPower()
    return {
        "twoSample": [[d, n, two.power(d, n, 0.05), two.power(d, n, 0.05, alternative="larger")] for d, n in [(0.5, 64), (0.2, 20), (1.5, 5), (3, 3), (0.05, 4000)]],
        "oneSample": [[d, n, one.power(d, n, 0.05), one.power(d, n, 0.05, alternative="larger")] for d, n in [(0.5, 34), (0.2, 10), (2, 4)]],
        "twoSampleSize": [[d, p, two.solve_power(d, None, 0.05, p)] for d, p in [(0.5, 0.8), (0.2, 0.9), (0.8, 0.8)]],
        "detectable": [[n, two.solve_power(None, n, 0.05, 0.8)] for n in [10, 64, 500]],
        "proportion": [
            [p, q, n, power_proportions_2indep(q - p, p, n, 1, 0.05, alternative="larger").power,
             samplesize_proportions_2indep_onetail(q - p, p, 0.8, 1, 0.05, alternative="larger")]
            for p, q, n in [(0.6, 0.75, 100), (0.9, 0.95, 400), (0.05, 0.2, 60)]
        ],
    }


# Description, linear algebra, regression.


def describe():
    x = np.round(st.skewnorm(5).rvs(40, random_state=rng) * 3, 3)
    y = np.round(0.4 * x + rng.normal(size=40), 3)
    return {
        "x": x, "y": y,
        "mean": x.mean(), "variance": x.var(ddof=1),
        "skewness": st.skew(x), "kurtosis": st.kurtosis(x, fisher=False),
        "quantiles": [[p, np.quantile(x, p)] for p in [0, 0.05, 0.31, 0.5, 0.975, 1]],
        "covariance": np.cov(x, y)[0, 1], "correlation": np.corrcoef(x, y)[0, 1],
        "spearman": st.spearmanr(np.round(x), np.round(y)).statistic,
        "ewma": pd.Series(x).ewm(alpha=0.2).mean().to_numpy(),
        "autocorrelations": sm.tsa.acf(x, nlags=6, fft=False),
        "jarqueBera": list(st.jarque_bera(x)),
    }


def regression():
    n = 45
    first = np.round(rng.normal(size=n), 4)
    second = np.round(0.6 * first + rng.normal(size=n) * 2, 4)
    noise = np.zeros(n)
    for t in range(n):
        noise[t] = 0.5 * noise[t - 1] + rng.normal() * (1 + abs(first[t]))
    y = np.round(2 + 1.5 * first - 0.3 * second + noise, 4)
    x = np.column_stack([np.ones(n), first, second])
    model = sm.OLS(y, x)
    plain_fit = model.fit()
    kinds = {"classic": plain_fit}
    for kind in ["HC0", "HC1", "HC2", "HC3"]:
        kinds[kind.lower()] = model.fit(cov_type=kind, use_t=True)
    kinds["hac"] = model.fit(cov_type="HAC", cov_kwds={"maxlags": 4, "use_correction": False}, use_t=True)
    random = np.round(rng.normal(size=(7, 5)), 3)
    spd = random.T @ random
    return {
        "x": x, "y": y, "coefficients": plain_fit.params, "rSquared": plain_fit.rsquared,
        "logLikelihood": plain_fit.llf,
        "kinds": {name: {"standardErrors": fit.bse, "pValues": fit.pvalues} for name, fit in kinds.items()},
        "spd": spd, "eigenvalues": np.linalg.eigvalsh(spd)[::-1],
        "right": [1, -2, 0.5, 3, 1], "solution": np.linalg.solve(spd, [1, -2, 0.5, 3, 1]),
    }


# Time series.


def autoregression(n, phi, scale=1.0):
    x = np.zeros(n)
    for t in range(1, n):
        x[t] = phi * x[t - 1] + rng.normal() * scale
    return np.round(x, 4)


def naive_diebold_mariano(a, b, h):
    d = np.asarray(a) - np.asarray(b)
    n = len(d)
    gamma = [np.sum((d[k:] - d.mean()) * (d[: n - k] - d.mean())) / n for k in range(h)]
    statistic = d.mean() / math.sqrt((gamma[0] + 2 * sum(gamma[1:])) / n)
    statistic *= math.sqrt((n + 1 - 2 * h + h * (h - 1) / n) / n)
    return [h, statistic, 2 * st.t(n - 1).sf(abs(statistic))]


def timeseries():
    mild, slow, white = autoregression(200, 0.4), autoregression(300, 0.9), autoregression(250, 0.0)
    walk = np.round(np.cumsum(rng.normal(size=150)), 4)
    drift = np.round(0.05 * np.arange(120) + autoregression(120, 0.5), 4)
    loss_a = np.round(rng.normal(size=60) ** 2, 4)
    loss_b = np.round(0.5 * loss_a + 0.4 * rng.normal(size=60) ** 2, 4)
    series = {"mild": mild, "slow": slow, "white": white, "walk": walk, "drift": drift}

    def adf(name, trend, lags):
        code = {"none": "n", "constant": "c", "trend": "ct"}[trend]
        if isinstance(lags, str):
            r = adfuller(series[name], regression=code, autolag=lags.upper(), result_object=False)
        else:
            r = adfuller(series[name], maxlag=lags, regression=code, autolag=None, result_object=False)
        return {"series": name, "trend": trend, "lags": lags, "statistic": r[0], "p": r[1], "used": r[2], "n": r[3],
                "critical": [r[4]["1%"], r[4]["5%"], r[4]["10%"]]}

    def stationarity(name, trend, lags):
        code = {"constant": "c", "trend": "ct"}[trend]
        r = kpss(series[name], regression=code, nlags="auto" if lags is None else lags, result_object=False)
        return {"series": name, "trend": trend, "lags": lags, "statistic": r[0], "p": r[1], "used": r[2]}

    def ratio(name, q, robust):
        test = VarianceRatio(np.concatenate([[0], np.cumsum(series[name])]), q, robust=robust)
        return {"series": name, "q": q, "robust": robust, "ratio": test.vr, "statistic": test.stat, "p": test.pvalue}

    hac = sm.OLS(mild, np.ones(200)).fit(cov_type="HAC", cov_kwds={"maxlags": 4, "use_correction": False})
    box = acorr_ljungbox(mild, lags=[1, 10])
    return {
        "series": series,
        "blockLength": [[name, optimal_block_length(x)["stationary"].iloc[0]] for name, x in series.items()],
        "neweyWest": {"lag": 4, "standardError": hac.bse[0]},
        "ljungBox": [[k, box.lb_stat[k], box.lb_pvalue[k]] for k in [1, 10]],
        "adf": [adf(*row) for row in [
            ("mild", "constant", 2), ("slow", "constant", "aic"), ("slow", "none", "bic"), ("walk", "constant", "aic"),
            ("walk", "none", 1), ("walk", "trend", "bic"), ("drift", "trend", "aic"), ("drift", "constant", 3),
        ]],
        "kpss": [stationarity(*row) for row in [
            ("mild", "constant", None), ("slow", "constant", None), ("walk", "constant", 3), ("walk", "trend", None),
            ("drift", "constant", None), ("drift", "trend", None), ("slow", "trend", 2),
        ]],
        "varianceRatio": [ratio(*row) for row in [("mild", 2, True), ("mild", 8, True), ("white", 5, True), ("slow", 4, False)]],
        "lossA": loss_a, "lossB": loss_b,
        "dieboldMariano": [naive_diebold_mariano(loss_a, loss_b, h) for h in [1, 3]],
    }


# Raters and forecasts.


def naive_delong(scores, outcomes):
    x, y = scores[outcomes], scores[~outcomes]
    psi = (x[:, None] > y[None, :]) + 0.5 * (x[:, None] == y[None, :])
    auc = psi.mean()
    return auc, math.sqrt(psi.mean(axis=1).var(ddof=1) / len(x) + psi.mean(axis=0).var(ddof=1) / len(y))


def raters():
    first = rng.integers(0, 4, 60)
    second = np.where(rng.uniform(size=60) < 0.6, first, rng.integers(0, 4, 60))
    table = skm.confusion_matrix(first, second)
    fleiss = np.array([[0, 0, 0, 0, 14], [0, 2, 6, 4, 2], [0, 0, 3, 5, 6], [0, 3, 9, 2, 0], [2, 2, 8, 1, 1],
                       [7, 7, 0, 0, 0], [3, 2, 6, 3, 0], [2, 5, 3, 2, 2], [6, 5, 2, 1, 0], [0, 2, 2, 3, 7]])
    outcomes = rng.uniform(size=80) < 0.4
    scores = np.round(np.clip(0.4 + 0.2 * outcomes + rng.normal(size=80) * 0.2, 0.01, 0.99), 2)
    edges = np.clip(np.floor(scores * 10), 0, 9)
    calibration = sum(
        abs(scores[edges == k].mean() - outcomes[edges == k].mean()) * np.mean(edges == k) for k in np.unique(edges)
    )
    precision, recall, _ = skm.precision_recall_curve(outcomes, scores)
    return {
        "first": first, "second": second, "table": table,
        "kappa": {
            name: {"value": skm.cohen_kappa_score(first, second, weights=weights),
                   "standardError": cohens_kappa(table, wt=weights).std_kappa}
            for name, weights in [("none", None), ("linear", "linear"), ("quadratic", "quadratic")]
        },
        "fleissCounts": fleiss, "fleiss": fleiss_kappa(fleiss),
        "scores": scores, "outcomes": outcomes,
        "auc": naive_delong(scores, outcomes),
        "averagePrecision": skm.average_precision_score(outcomes, scores),
        "curve": [precision[:-1][::-1], recall[:-1][::-1]],
        "brier": skm.brier_score_loss(outcomes, scores),
        "calibrationError": calibration,
    }


# Bayesian comparison and sequential intervals.


def exact_greater(a, b, c, d):
    """P(Y > X), X ~ Beta(a, b), Y ~ Beta(c, d), c a whole number (Miller)."""
    a, b, d = mp.mpf(a), mp.mpf(b), mp.mpf(d)
    return mp.fsum(
        mp.beta(a + i, b + d) / ((d + i) * mp.beta(1 + i, d) * mp.beta(a, b)) for i in range(int(c))
    )


def naive_shrinkage(tasks):
    s, n = np.array(tasks).T

    def loss(theta):
        mean, size = 1 / (1 + np.exp(-theta[0])), np.exp(theta[1])
        return -np.sum(st.betabinom(n, mean * size, (1 - mean) * size).logpmf(s))

    fit = scipy.optimize.minimize(loss, [0.0, 1.0], method="Nelder-Mead", options={"xatol": 1e-10, "fatol": 1e-13, "maxiter": 5000})
    mean, size = 1 / (1 + np.exp(-fit.x[0])), np.exp(fit.x[1])
    return {"tasks": tasks, "alpha": mean * size, "beta": (1 - mean) * size}


def naive_bets(values, alpha):
    squares, total = 0.25, 0.5
    for t, x in enumerate(values, start=1):
        yield total / t, math.sqrt(2 * math.log(2 / alpha) / (squares / t * t * math.log(t + 1)))
        total += x
        squares += (x - total / (t + 1)) ** 2


def naive_bernstein(values, alpha):
    low, high, rows = 0.0, 1.0, []
    weights, weighted, penalty = 0.0, 0.0, 0.0
    for x, (guess, bet) in zip(values, naive_bets(values, alpha)):
        bet = min(bet, 0.5)
        weights += bet
        weighted += bet * x
        penalty += 4 * (x - guess) ** 2 * (-math.log(1 - bet) - bet) / 4
        reach = (math.log(2 / alpha) + penalty) / weights
        low, high = max(low, weighted / weights - reach), min(high, weighted / weights + reach)
        rows.append([low, high])
    return rows


def naive_betting(values, alpha, grid):
    """The capital of every mean on the grid at every step, nothing skipped."""
    means = np.arange(grid + 1) / grid
    up, down = np.ones(grid + 1), np.ones(grid + 1)
    alive, rows = np.ones(grid + 1, bool), []
    for x, (_, bet) in zip(values, naive_bets(values, alpha)):
        with np.errstate(divide="ignore"):
            up *= 1 + np.minimum(bet, 0.5 / means) * (x - means)
            down *= 1 - np.minimum(bet, 0.5 / (1 - means)) * (x - means)
        alive &= np.maximum(up, down) / 2 < 1 / alpha
        inside = np.flatnonzero(alive)
        rows.append([means[max(0, inside[0] - 1)], means[min(grid, inside[-1] + 1)]])
    return rows


def bayes_and_sequences():
    passes = (rng.uniform(size=150) < 0.8).astype(float)
    shares = np.round(rng.beta(2, 5, 150), 3)
    return {
        "greater": [[a, b, c, d, exact_greater(a, b, c, d)] for a, b, c, d in [
            (1, 1, 1, 1), (8, 4, 11, 2), (61, 41, 76, 26), (900, 102, 780, 222), (0.5, 0.5, 9, 1.5), (3000, 7000, 3200, 6800), (2, 90, 400, 3),
        ]],
        "shrinkage": naive_shrinkage([[5, 5], [0, 5], [3, 5], [4, 5], [5, 10], [9, 10], [2, 8], [7, 7], [1, 6], [6, 9]]),
        "sequences": [
            {"values": values, "level": level, "grid": 100,
             "bernstein": naive_bernstein(values, 1 - level), "betting": naive_betting(values, 1 - level, 100)}
            for values, level in [(passes, 0.95), (shares, 0.9)]
        ],
    }


# Data snooping.


def naive_overfitting(returns, blocks):
    size = len(returns) // blocks
    parts = np.array_split(returns[len(returns) - size * blocks :], blocks)
    sharpe = lambda rows: rows.mean(axis=0) / rows.std(axis=0)
    logits, losses = [], 0
    for chosen in itertools.combinations(range(blocks), blocks // 2):
        inside = sharpe(np.vstack([parts[k] for k in chosen]))
        outside = sharpe(np.vstack([parts[k] for k in range(blocks) if k not in chosen]))
        winner = np.argmax(inside)
        share = st.rankdata(outside)[winner] / (returns.shape[1] + 1)
        logits.append(math.log(share / (1 - share)))
        losses += outside[winner] < 0
    return {"blocks": blocks, "logits": logits, "probability": np.mean(np.array(logits) <= 0), "loss": losses / len(logits)}


def naive_snooping(d, mean_block, draws):
    """White (2000) and Hansen (2005), with the kernel summed over all lags."""
    n, k = d.shape
    q = 1 / mean_block
    centre = d.mean(axis=0)
    e = d - centre
    omega = (e**2).mean(axis=0)
    for i in range(1, n):
        weight = (n - i) / n * (1 - q) ** i + i / n * (1 - q) ** (n - i)
        omega += 2 * weight * (e[i:] * e[: n - i]).sum(axis=0) / n
    omega = np.sqrt(omega)
    centres = {
        "liberal": np.maximum(centre, 0),
        "consistent": centre * (math.sqrt(n) * centre / omega >= -math.sqrt(2 * math.log(math.log(n)))),
        "conservative": centre,
    }
    statistic = max(0, (math.sqrt(n) * centre / omega).max())
    counts = dict.fromkeys(centres, 0)
    white = 0
    for _ in range(draws):
        starts, fresh = rng.integers(0, n, n), rng.uniform(size=n) < q
        rows = np.zeros(n, int)
        for t in range(n):
            rows[t] = starts[t] if t == 0 or fresh[t] else (rows[t - 1] + 1) % n
        drawn = d[rows].mean(axis=0)
        white += (drawn - centre).max() >= centre.max()
        for name, g in centres.items():
            counts[name] += max(0, (math.sqrt(n) * (drawn - g) / omega).max()) >= statistic
    return {"meanBlock": mean_block, "draws": draws, "statistic": statistic, "white": white / draws,
            **{name: count / draws for name, count in counts.items()}}


def snooping():
    returns = np.round(rng.normal(size=(62, 7)) + np.linspace(-0.1, 0.25, 7), 4)
    # Eight clearly bad columns, so that the three versions of Hansen's p-value
    # come apart.
    d = np.zeros((120, 12))
    for t in range(1, 120):
        d[t] = 0.3 * d[t - 1] + rng.normal(size=12) * ([1] * 4 + [2] * 8)
    d = np.round(d - d.mean(axis=0) + np.array([0.3, 0.1, -0.1, 0.05] + [-1.5] * 8), 3)
    return {"returns": returns, "overfitting": naive_overfitting(returns, 6),
            "performance": d, "tests": naive_snooping(d, 4, 40000)}


for name, make in {
    "special": special,
    "distributions": distributions,
    "classical": classical,
    "power": power,
    "bootstrap": bootstrap,
    "describe": describe,
    "regression": regression,
    "timeseries": timeseries,
    "raters": raters,
    "sequential": bayes_and_sequences,
    "snooping": snooping,
}.items():
    save(name, make())
    print(name, (HERE / f"{name}.json").stat().st_size)
