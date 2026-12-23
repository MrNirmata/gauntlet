import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { decoders as d, tryDecode } from "../base/decode.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { digest } from "../base/json.ts";
import { type EvidenceBundle, GATES, readBundles } from "../research/index.ts";
import { recordAt } from "./guard-view.ts";
import { newestFirst } from "./paging.ts";
import {
  findDirectories,
  idOfPath,
  type Sources,
  shownPath,
} from "./sources.ts";
import type {
  Page,
  StrategyRow,
  StudyRow,
  StudyView,
  TrialLedgerRow,
  TrialRow,
} from "./types.ts";

// What was studied, and why it was turned away. Nothing is computed again
// here: gauntlet research verify does that, from the data. What this can see
// without the data it says: a bundle that is not what its digest is of, and
// one that claims a pass that its own gates do not give.

const BUNDLES = "bundles";
// Of one study, in files and in bytes of one file.
const MAX_BUNDLES = 100;
const MAX_BUNDLE_BYTES = 1024 * 1024;

const numbers = (values: Readonly<Record<string, number>>): string =>
  Object.entries(values)
    .map(([name, value]) => `${name} ${value}`)
    .join(", ");

export class Studies {
  readonly #roots: readonly string[];
  readonly #cwd: string;

  constructor(roots: readonly string[], cwd: string) {
    this.#roots = roots;
    this.#cwd = cwd;
  }

  async list(): Promise<readonly StudyRow[]> {
    const rows: StudyRow[] = [];
    for (const dir of await this.#find()) {
      try {
        rows.push(this.#row(dir, await bundlesOf(dir)));
      } catch (error) {
        const problem = messageOf(error);
        rows.push({ ...this.#place(dir), strategies: 0, passed: 0, problem });
      }
    }
    return rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  }

  async view(id: string): Promise<StudyView> {
    const dir = (await this.#find()).find((item) => idOfPath(item) === id);
    if (dir === undefined) {
      throw new GauntletError("not-found", "there is no such study");
    }
    const bundles = await bundlesOf(dir);
    const { dataset } = bundles[0] as EvidenceBundle;
    return {
      study: this.#row(dir, bundles),
      source: dataset.source,
      symbols: dataset.symbols,
      from: dataset.from,
      to: dataset.to,
      strategies: bundles.map(strategyRow),
    };
  }

  #find(): Promise<readonly string[]> {
    return findDirectories(this.#roots, (entries) =>
      entries.some((entry) => entry.name === BUNDLES && entry.isDirectory()),
    );
  }

  #place(dir: string): Pick<StudyRow, "id" | "dir"> {
    return { id: idOfPath(dir), dir: shownPath(this.#cwd, dir) };
  }

  #row(dir: string, bundles: readonly EvidenceBundle[]): StudyRow {
    const [first] = bundles as readonly [EvidenceBundle];
    return {
      ...this.#place(dir),
      dataset: first.dataset.name,
      strategies: bundles.length,
      passed: bundles.map(strategyRow).filter((row) => row.passed).length,
      trials: Math.max(...bundles.map((bundle) => bundle.trials)),
      createdAt: Math.max(...bundles.map((bundle) => bundle.createdAt)),
    };
  }
}

// Sizes first: a file that was put there to fill the memory is not read.
async function bundlesOf(dir: string): Promise<readonly EvidenceBundle[]> {
  const from = path.join(dir, BUNDLES);
  const files = (await readdir(from, { withFileTypes: true })).filter((entry) =>
    entry.name.endsWith(".json"),
  );
  if (files.length > MAX_BUNDLES) {
    throw new GauntletError(
      "limit-exceeded",
      `it has ${files.length} bundles, and ${MAX_BUNDLES} are read at the most`,
    );
  }
  for (const file of files) {
    const { name } = file;
    // A link could lead to anything that this user can read.
    if (!file.isFile()) {
      throw new GauntletError("corrupt", `${name} is not a file`);
    }
    const { size } = await stat(path.join(from, name));
    if (size > MAX_BUNDLE_BYTES) {
      throw new GauntletError("limit-exceeded", `${name} is too large`);
    }
  }
  return readBundles(dir);
}

function strategyRow(bundle: EvidenceBundle): StrategyRow {
  const { digest: claimed, gates, costs } = bundle;
  const { digest: _, ...body } = bundle;
  const isGood = gates.every((gate) => gate.passed);
  const isWhole = digest(body) === claimed;
  return {
    strategy: bundle.strategy,
    params: numbers(bundle.params),
    // Evidence that does not hold together is no evidence.
    passed: bundle.passed && isGood && isWhole,
    gates: gates.map((gate) => {
      const known = GATES.find((item) => item.id === gate.gate);
      return {
        ...gate,
        observed:
          typeof gate.observed === "number"
            ? String(Number(gate.observed.toFixed(3)))
            : gate.observed,
        ...(known ? { catches: known.catches } : {}),
      };
    }),
    metrics: bundle.metrics,
    costs: `taker fee ${costs.takerFee}, half spread ${costs.halfSpread}, impact ${costs.impact}, funding ${costs.funding ? "paid" : "ignored"}`,
    trials: bundle.trials,
    problems: [
      ...(isWhole ? [] : ["The bundle was changed: its digest is of another"]),
      ...(bundle.passed && !isGood
        ? ["The bundle says that it passed, and a gate in it says no"]
        : []),
    ],
  };
}

export function trialLedgers(sources: Sources): readonly TrialLedgerRow[] {
  return sources.all
    .filter(({ isReady, projection }) => {
      return isReady && projection.trials.length > 0;
    })
    .map(({ id, shown, projection }) => ({
      source: id,
      dir: shown,
      trials: projection.trials.length,
      holdouts: projection.holdouts.length,
    }));
}

const trial = d.object({
  strategy: d.string(),
  params: d.record(d.number()),
  dataset: d.string(),
  setting: d.string(),
  bars: d.integer({ min: 0 }),
  sharpe: d.number(),
});

export async function trials(
  sources: Sources,
  cursor: string | undefined,
): Promise<Page<TrialRow>> {
  const { picks, older } = newestFirst(
    sources.all
      .filter((source) => source.isReady)
      .map(({ id, projection }) => ({ source: id, list: projection.trials })),
    cursor,
  );
  const rows: TrialRow[] = [];
  for (const { source: id, index } of picks) {
    const source = sources.get(id);
    const { seq, ts, data } = await recordAt(
      source,
      source.projection.trials.seq(index),
    );
    const place = { source: id, seq, ts };
    const read = tryDecode(trial, data);
    if (read.ok) {
      const { strategy, params, dataset, bars, sharpe } = read.value;
      rows.push({
        ...place,
        ...{ strategy, params: numbers(params), dataset, bars, sharpe },
      });
      continue;
    }
    const [first] = read.problems;
    rows.push({
      ...place,
      ...{ strategy: "", params: "", dataset: "", bars: 0 },
      problem: `${first?.path}: ${first?.message}`,
    });
  }
  return older === undefined ? { rows } : { rows, older };
}
