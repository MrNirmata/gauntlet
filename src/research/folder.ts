import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Clock } from "../base/clock.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { atomicWriteFile } from "../base/files.ts";
import { canonicalJson, parseJson } from "../base/json.ts";
import { type Journal, openFileJournal } from "../journal/index.ts";
import { loadDataset } from "../market/index.ts";
import {
  equityCsv,
  forecastsCsv,
  gatesCsv,
  reportMarkdown,
  trialsCsv,
} from "./report.ts";
import { parseSpec, type StudySpec } from "./spec.ts";
import type { StudyResult } from "./study.ts";
import type { EvidenceBundle, MarketData } from "./types.ts";
import { readBundle } from "./verify.ts";

// A study on disk: the file that asks, and beside it a directory with the
// answer.
export type StudyFolder = {
  readonly spec: StudySpec;
  readonly dataset: string;
  readonly ledger: string;
  readonly results: string;
};

const BUNDLES = "bundles";

export async function openStudy(file: string): Promise<StudyFolder> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw new GauntletError(
      "not-found",
      `cannot read the study: ${messageOf(error)}`,
      { cause: error },
    );
  }
  const spec = parseSpec(text);
  const dir = path.dirname(file);
  return {
    spec,
    dataset: path.resolve(dir, spec.dataset),
    ledger: path.resolve(dir, spec.ledger),
    results: path.join(dir, "results"),
  };
}

export async function loadStudyData(folder: StudyFolder): Promise<MarketData> {
  return loadDataset(folder.dataset);
}

export async function withLedger<T>(
  dir: string,
  options: { readonly clock: Clock; readonly readOnly: boolean },
  task: (journal: Journal) => Promise<T>,
): Promise<T> {
  // Opening for writing makes the journal, but not the directories above it.
  if (!options.readOnly) await mkdir(path.dirname(dir), { recursive: true });
  const journal = await openFileJournal(dir, options);
  try {
    return await task(journal);
  } finally {
    await journal.close();
  }
}

// The bundles go last. A run that is cut short leaves tables without
// evidence, and never evidence without its tables.
export async function writeResults(
  dir: string,
  study: StudyResult,
): Promise<string[]> {
  const files = new Map([
    ["report.md", reportMarkdown(study)],
    ["trials.csv", trialsCsv(study)],
    ["gates.csv", gatesCsv(study.bundles)],
    ["equity.csv", equityCsv(study)],
  ]);
  if (study.forecasts.length > 0) {
    files.set("forecasts.csv", forecastsCsv(study.forecasts));
  }
  for (const bundle of study.bundles) {
    files.set(
      path.join(BUNDLES, `${bundle.strategy}.json`),
      `${canonicalJson(bundle)}\n`,
    );
  }
  await mkdir(path.join(dir, BUNDLES), { recursive: true });
  for (const [name, text] of files) {
    await atomicWriteFile(path.join(dir, name), text);
  }
  return [...files.keys()];
}

export async function readBundles(dir: string): Promise<EvidenceBundle[]> {
  const from = path.join(dir, BUNDLES);
  let names: string[];
  try {
    names = await readdir(from);
  } catch (error) {
    throw new GauntletError(
      "not-found",
      `no results in ${dir}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  const bundles: EvidenceBundle[] = [];
  for (const name of names.filter((item) => item.endsWith(".json")).sort()) {
    const text = await readFile(path.join(from, name), "utf8");
    try {
      bundles.push(readBundle(parseJson(text)));
    } catch (error) {
      throw new GauntletError(
        "corrupt",
        `${name} is not an evidence bundle: ${messageOf(error)}`,
        { cause: error },
      );
    }
  }
  if (bundles.length === 0) {
    throw new GauntletError("not-found", `no bundles in ${from}`);
  }
  return bundles;
}
