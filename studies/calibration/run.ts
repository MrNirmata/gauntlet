// Measures the false positive rate and the power of the gates over many
// markets, and writes the tables beside this file. Takes minutes:
//   node studies/calibration/run.ts
import { mkdir } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { parentPort, Worker } from "node:worker_threads";
import { atomicWriteFile } from "../../src/base/files.ts";
import {
  type Calibration,
  SCENARIOS,
  type SeedOutcome,
  studySeed,
  summarizeSeeds,
} from "../../src/research/calibration.ts";
import {
  type Catch,
  catchMistake,
  mistakes,
} from "../../src/research/mistakes.ts";

const NOISE_SEEDS = 1000;
const POWER_SEEDS = 300;
const MISTAKE_SEEDS = 100;

type Job =
  | {
      readonly kind: "seed";
      readonly scenario: number;
      readonly seed: number;
    }
  | { readonly kind: "mistake"; readonly index: number };
type Answer = SeedOutcome | Catch;

async function answer(job: Job): Promise<Answer> {
  if (job.kind === "seed") {
    const scenario = SCENARIOS[job.scenario];
    if (!scenario) throw new Error(`no scenario ${job.scenario}`);
    return studySeed(scenario, job.seed);
  }
  const mistake = mistakes()[job.index];
  if (!mistake) throw new Error(`no mistake ${job.index}`);
  return catchMistake(mistake, { seeds: MISTAKE_SEEDS });
}

// Each worker asks for the next job when it is done with one. The order in
// which they finish does not matter, as an answer goes to the place of its
// job.
async function runAll(jobs: readonly Job[]): Promise<Answer[]> {
  const answers = new Array<Answer>(jobs.length);
  let next = 0;
  const work = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url));
      let at = -1;
      const send = (): void => {
        at = next;
        next += 1;
        if (at < jobs.length) worker.postMessage(jobs[at]);
        else void worker.terminate().then(() => resolve());
      };
      worker.on("error", reject);
      worker.on("message", (value: Answer) => {
        answers[at] = value;
        send();
      });
      send();
    });
  const workers = Math.max(1, availableParallelism() - 3);
  await Promise.all(Array.from({ length: workers }, work));
  return answers;
}

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;

function markdown(rows: readonly (readonly string[])[]): string {
  const [head = [], ...body] = rows;
  return [head, head.map(() => "---"), ...body]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");
}

function table(rows: readonly Calibration[], caught: readonly Catch[]): string {
  const gates = rows[0]?.gates.map((item) => item.gate) ?? [];
  return `${[
    "# Calibration of the gates",
    `Made by \`node studies/calibration/run.ts\`. Every line is that many markets with other seeds, each with its own study: four strategies with six configurations each, 4000 bars of four hours, six symbols, default thresholds. The market named noise-models has the one strategy that fits models, with four configurations.`,
    markdown([
      [
        "Market",
        "Studies",
        "A strategy passed",
        "Rate",
        "95% interval",
        "Looked good alone",
        "Median best Sharpe",
      ],
      ...rows.map((row) => [
        row.scenario,
        String(row.studies),
        String(row.passed),
        percent(row.rate),
        `${percent(row.low)} to ${percent(row.high)}`,
        percent(row.tempting / row.studies),
        row.medianSharpe.toFixed(2),
      ]),
    ]),
    SCENARIOS.map((item) => `- ${item.name}: ${item.describe}`).join("\n"),
    "Looked good alone: the best configuration of some strategy has a Sharpe ratio above zero at 95%, without a correction for how many were tried. Sharpe ratios are yearly and after costs.",
    "## Share of candidates each gate failed",
    "In brackets, the share that failed no other gate. The holdout counts only where it was opened.",
    markdown([
      ["Gate", ...rows.map((row) => row.scenario)],
      ...gates.map((gate, index) => [
        gate,
        ...rows.map((row) => {
          const found = row.gates[index];
          return found
            ? `${percent(found.failed / row.candidates)} (${percent(found.alone / row.candidates)})`
            : "";
        }),
      ]),
    ]),
    "## Planted mistakes",
    `Each mistake over ${MISTAKE_SEEDS} seeds. Caught: the gate that is there for it failed. Rejected: some gate failed.`,
    markdown([
      ["Mistake", "", "Gate", "Caught", "Rejected", "Median Sharpe"],
      ...caught.map((row) => [
        row.mistake,
        row.describe,
        row.gate,
        `${row.caught} of ${row.studies}`,
        `${row.rejected} of ${row.studies}`,
        row.medianSharpe.toFixed(2),
      ]),
    ]),
  ].join("\n\n")}\n`;
}

if (parentPort) {
  const port = parentPort;
  port.on("message", (job: Job) => {
    answer(job).then(
      (value) => port.postMessage(value),
      // Thrown outside the promise, so that the main thread hears of it.
      (error: unknown) =>
        setImmediate(() => {
          throw error;
        }),
    );
  });
} else {
  const seeds = SCENARIOS.map(({ edge, name }) =>
    edge || name === "noise-models" ? POWER_SEEDS : NOISE_SEEDS,
  );
  const jobs: Job[] = [
    ...mistakes().map((_, index): Job => ({ kind: "mistake", index })),
    ...seeds.flatMap((count, scenario) =>
      Array.from(
        { length: count },
        (_, index): Job => ({ kind: "seed", scenario, seed: index + 1 }),
      ),
    ),
  ];
  const answers = await runAll(jobs);
  const caught: Catch[] = [];
  const outcomes = SCENARIOS.map((): SeedOutcome[] => []);
  answers.forEach((value, index) => {
    const job = jobs[index];
    if ("mistake" in value) caught.push(value);
    else if (job?.kind === "seed") outcomes[job.scenario]?.push(value);
  });
  const rows = SCENARIOS.map((scenario, index) =>
    summarizeSeeds(scenario, outcomes[index] ?? []),
  );
  const dir = path.join(import.meta.dirname, "results");
  await mkdir(dir, { recursive: true });
  const text = table(rows, caught);
  await atomicWriteFile(path.join(dir, "calibration.md"), text);
  await atomicWriteFile(
    path.join(dir, "calibration.json"),
    `${JSON.stringify({ scenarios: rows, mistakes: caught }, null, 2)}\n`,
  );
  process.stdout.write(text);
}
