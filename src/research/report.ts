import { isoTime } from "../market/interval.ts";
import { expectedMaxSharpe, normalQuantile } from "../stats/index.ts";
import { equityCurve } from "./backtest.ts";
import type { ForecastRow } from "./forecasts.ts";
import type { StudyResult } from "./study.ts";
import type { EvidenceBundle, StrategyParams } from "./types.ts";

function csv(
  rows: readonly (readonly (string | number | boolean)[])[],
): string {
  return rows
    .map((row) =>
      row
        .map((cell) => {
          const text = String(cell);
          return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
        })
        .join(","),
    )
    .join("\n")
    .concat("\n");
}

export function paramText(params: StrategyParams): string {
  return Object.keys(params)
    .sort()
    .map((name) => `${name}=${params[name]}`)
    .join(" ");
}

export function trialsCsv({ trials }: StudyResult): string {
  return csv([
    [
      "strategy",
      "params",
      "sharpe",
      "gross_sharpe",
      "trades",
      "turnover",
      "chosen",
    ],
    ...trials.map((row) => [
      row.strategy,
      paramText(row.params),
      row.sharpe,
      row.grossSharpe,
      row.trades,
      row.turnover,
      row.chosen,
    ]),
  ]);
}

export function gatesCsv(bundles: readonly EvidenceBundle[]): string {
  return csv([
    ["strategy", "gate", "passed", "observed", "required", "why"],
    ...bundles.flatMap(({ strategy, gates }) =>
      gates.map((verdict) => [
        strategy,
        verdict.gate,
        verdict.passed,
        verdict.observed,
        verdict.required,
        verdict.why,
      ]),
    ),
  ]);
}

// Equity of the chosen configurations over the research part, at the close of
// each bar. The holdout is not in it.
export function equityCsv({ chosen }: StudyResult): string {
  const curves = chosen.map((result) => equityCurve(result.returns));
  const times = chosen[0]?.t ?? new Float64Array();
  return csv([
    ["bar_open", ...chosen.map((result) => result.strategy)],
    ...Array.from(times, (t, row) => [
      isoTime(t),
      ...curves.map((curve) => (curve[row] as number).toFixed(6)),
    ]),
  ]);
}

export function forecastsCsv(rows: readonly ForecastRow[]): string {
  return csv([
    [
      "symbol",
      "model",
      "forecasts",
      "model_qlike",
      "naive_qlike",
      "dm_statistic",
      "p_value",
      "beats_naive",
      "problem",
    ],
    ...rows.map(({ symbol, model, forecasts, result, problem }) => [
      symbol,
      model,
      forecasts,
      result?.modelLoss ?? "",
      result?.naiveLoss ?? "",
      result?.test.statistic ?? "",
      result?.test.pValue ?? "",
      result?.beatsNaive ?? "",
      problem ?? "",
    ]),
  ]);
}

function table(
  head: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const line = (cells: readonly string[]): string =>
    `| ${cells.map((cell) => cell.replaceAll("|", "\\|").replaceAll("\n", " ")).join(" | ")} |`;
  return [line(head), line(head.map(() => "---")), ...rows.map(line)].join(
    "\n",
  );
}

const fixed = (value: number | undefined, digits = 2): string =>
  value === undefined ? "" : value.toFixed(digits);
const percent = (value: number | undefined): string =>
  value === undefined ? "" : `${(value * 100).toFixed(1)}%`;
const day = (time: number): string => isoTime(time).slice(0, 10);

export function failedGates(bundle: EvidenceBundle): string[] {
  return bundle.gates
    .filter((verdict) => !verdict.passed)
    .map((verdict) => verdict.gate);
}

// The yearly Sharpe ratio at which a strategy with normal, independent
// returns gets through the deflated Sharpe gate.
export function neededSharpe(
  bars: number,
  barsPerYear: number,
  trials: number,
  probability: number,
): number {
  const luck = expectedMaxSharpe(trials, 1 / bars);
  return (
    (luck + normalQuantile(probability) / Math.sqrt(bars)) *
    Math.sqrt(barsPerYear)
  );
}

export function reportMarkdown(study: StudyResult): string {
  const { spec, window, symbols, bundles, chosen, forecasts } = study;
  const passed = bundles.filter((bundle) => bundle.passed);
  const [first] = bundles;
  const [best] = chosen;
  if (!first || !best) return "";
  const { dataset } = first;
  const hours = dataset.intervalMs / 3_600_000;
  const bars = window.holdout - window.tested;
  const years = bars / best.barsPerYear;
  const needed = neededSharpe(
    bars,
    best.barsPerYear,
    first.trials,
    spec.gates.deflated.probability,
  );
  const opened = bundles.some(
    (bundle) => (bundle.metrics.holdoutOpening ?? 0) > 0,
  );
  const sections = [
    `# ${spec.name}`,
    passed.length === 0
      ? `None of the ${bundles.length} strategies passed. There is no evidence here for trading any of them.`
      : `${passed.length} of ${bundles.length} strategies passed: ${passed.map((bundle) => bundle.strategy).join(", ")}. That is evidence about the past under the costs assumed below, and no more.`,
    "## Sample",
    [
      `Dataset \`${dataset.name}\` from ${dataset.source}: ${symbols.join(", ")}, candles of ${hours} h, ${day(dataset.from)} to ${day(dataset.to)}.`,
      `The first ${window.tested} bars are for training only. The strategies are judged on ${bars} bars from ${day(window.testedAt)} to ${day(window.holdoutAt)}, which is ${years.toFixed(2)} years. The ${window.end - window.holdout} bars after that are the holdout, and it was ${opened ? "opened" : "not opened"}.`,
      `The ledger counts ${first.trials} trials. Over a sample this long, the best of so many has to show a yearly Sharpe ratio of about ${needed.toFixed(1)} after costs to pass the deflated Sharpe gate. A real effect that is smaller than this cannot be told from luck here, so a rejection does not say that there is no effect.`,
    ].join("\n\n"),
    "## Strategies",
    table(
      [
        "Strategy",
        "Parameters",
        "Sharpe",
        "Before costs",
        "Return a year",
        "Trading cost a year",
        "Funding a year",
        "Drawdown",
        "Trades",
        "Passed",
      ],
      bundles.map((bundle) => [
        bundle.strategy,
        paramText(bundle.params),
        fixed(bundle.metrics.sharpe),
        fixed(bundle.metrics.grossSharpe),
        percent(bundle.metrics.returnPerYear),
        percent(bundle.metrics.costPerYear),
        percent(bundle.metrics.fundingPerYear),
        percent(bundle.metrics.maxDrawdown),
        String(bundle.metrics.trades),
        bundle.passed ? "yes" : "no",
      ]),
    ),
    "Each line is the best configuration of its grid on this same sample, so its Sharpe ratio is too high by the luck of being chosen. Sharpe ratios are yearly, by the square root of time. Funding is what was paid, and is negative when it was received.",
    "## Gates",
    ...bundles.flatMap((bundle) => [
      `### ${bundle.strategy}`,
      `Failed: ${failedGates(bundle).join(", ") || "none"}.`,
      table(
        ["Gate", "", "Observed", "Required", "Why"],
        bundle.gates.map((verdict) => [
          verdict.gate,
          verdict.passed ? "pass" : "FAIL",
          typeof verdict.observed === "number"
            ? fixed(verdict.observed, 3)
            : verdict.observed,
          verdict.required,
          verdict.why,
        ]),
      ),
    ]),
  ];
  if (spec.forecasts && forecasts.length > 0) {
    const { horizon, trainBars, refitBars } = spec.forecasts;
    sections.push(
      "## Volatility forecasts",
      `Mean squared return of the next ${horizon} bars, fitted on the first ${trainBars} bars and again every ${refitBars}, on the research part. The naive forecast is that of the last ${horizon} bars. Loss is QLIKE, lower is better, and the p-value is that of Diebold and Mariano for the model being better, without a correction for the ${forecasts.length} tests in the table.`,
      table(
        ["Symbol", "Model", "Forecasts", "Model loss", "Naive loss", "p", ""],
        forecasts.map(
          ({ symbol, model, forecasts: count, result, problem }) => [
            symbol,
            model,
            String(count),
            fixed(result?.modelLoss, 3),
            fixed(result?.naiveLoss, 3),
            fixed(result?.test.pValue, 4),
            result ? (result.beatsNaive ? "beats naive" : "") : (problem ?? ""),
          ],
        ),
      ),
    );
  }
  const { costs, execution } = spec;
  sections.push(
    "## Limits",
    [
      `- ${years.toFixed(2)} years is one stretch of one market. Nothing here says how the strategies do in another.`,
      ...(dataset.fetchedAt !== undefined && dataset.fetchedAt > dataset.from
        ? [
            `- The list of symbols was made on ${day(dataset.fetchedAt)}, after the period it covers. Coins that were delisted or fell out of favour in between are not in the data, and no gate can see that.`,
          ]
        : []),
      `- Costs are assumed: a fee of ${(costs.takerFee * 1e4).toFixed(1)} basis points, a half spread of ${(costs.halfSpread * 1e4).toFixed(1)} basis points for every symbol, and an impact of ${costs.impact} times the square root of the share of the bar's volume, at an account of ${execution.capital}.`,
      `- Orders fill at the open of the bar, ${execution.delayBars} bar${execution.delayBars === 1 ? "" : "s"} after the decision. Candles do not show what stood in the book.`,
      "- Trials that nobody ran through this ledger are not counted.",
      ...spec.notes.map((note) => `- ${note}`),
    ].join("\n"),
    "## Reproduce",
    table(
      ["Bundle", "Digest"],
      bundles.map((bundle) => [bundle.strategy, `\`${bundle.digest}\``]),
    ),
  );
  return `${sections.join("\n\n")}\n`;
}
