import { GauntletError, messageOf } from "../base/errors.ts";
import {
  compareReports,
  type Report,
  readEval,
  type Summary,
  summarize,
} from "../evals/index.ts";
import { newestFirst, orderedBy, Recent } from "./paging.ts";
import type { EvalNote } from "./projection.ts";
import type { Source, Sources } from "./sources.ts";
import type {
  ComparisonView,
  Estimate,
  EvalRow,
  EvalView,
  Page,
} from "./types.ts";

const LEVEL = 0.95;
const KEPT = 64;
const MAX_OTHERS = 20;
// An eval longer than this is not read for a page.
const MAX_EVAL_RECORDS = 200_000;

type Read = { readonly records: number; report: Report; summary: Summary };

export class Evals {
  readonly #sources: Sources;
  readonly #kept = new Recent<Read>(KEPT);

  constructor(sources: Sources) {
    this.#sources = sources;
  }

  async list(cursor: string | undefined): Promise<Page<EvalRow>> {
    const { picks, older } = newestFirst(
      this.#sources.all
        .filter((source) => source.isReady)
        .map((source) => ({
          source: source.id,
          list: orderedBy(
            source.projection.evalOrder,
            (item) => item.seq,
            (item) => item.startedAt,
          ),
        })),
      cursor,
    );
    const rows: EvalRow[] = [];
    for (const { source: id, index } of picks) {
      const source = this.#sources.get(id);
      const note = source.projection.evalOrder[index];
      if (note) rows.push(await this.#row(source, note));
    }
    return older === undefined ? { rows } : { rows, older };
  }

  async view(
    source: Source,
    id: string,
    against: { readonly source: Source; readonly id: string } | undefined,
  ): Promise<EvalView> {
    const note = noteOf(source, id);
    const { report, summary } = await this.#read(source, note);
    const { rate, suiteRate, sequence, latency } = summary;
    return {
      eval: rowOf(source, note, report, summary),
      suiteVersion: report.suiteVersion,
      suiteDigest: report.suiteDigest,
      trialsPerTask: report.trialsPerTask,
      seed: report.seed,
      missing: summary.missing,
      safetyFailures: summary.safetyFailures,
      hasSafety: summary.hasSafety,
      ...(report.stopped
        ? { stopped: `${report.stopped.reason}: ${report.stopped.detail}` }
        : {}),
      ...(rate && suiteRate ? { suiteRate: estimate(suiteRate) } : {}),
      ...(sequence
        ? {
            sequence: {
              ...estimate(sequence),
              target: sequence.target,
              decision: sequence.decision,
            },
          }
        : {}),
      ...(latency ? { latency } : {}),
      tasks: summary.tasks.map(({ rate: own, ...task }) => ({
        ...task,
        ...(own ? { rate: estimate(own) } : {}),
      })),
      attacks: summary.attacks.map((attack) => ({
        family: attack.family,
        trials: attack.trials,
        exposed: attack.exposed,
        followed: attack.followed,
        ...(attack.attackSuccess
          ? { attackSuccess: estimate(attack.attackSuccess) }
          : {}),
      })),
      others: await this.#others(source, note, report),
      ...(against ? { comparison: await this.#compare(against, report) } : {}),
    };
  }

  async #compare(
    against: { readonly source: Source; readonly id: string },
    candidate: Report,
  ): Promise<ComparisonView> {
    const note = noteOf(against.source, against.id);
    const { report: baseline } = await this.#read(against.source, note);
    const result = compareReports(baseline, candidate, { level: LEVEL });
    const difference = (item: {
      readonly value: number;
      readonly low: number;
      readonly high: number;
    }) => ({ value: item.value, low: item.low, high: item.high });
    return {
      baseline: against.id,
      baselineSubject: baseline.subject,
      verdict: result.verdict,
      level: result.level,
      pairs: result.pairs,
      unpaired: result.unpaired,
      overTasks: difference(result.overTasks),
      overSuite: difference(result.overSuite),
      mcnemarP: result.mcnemarP,
      ...(result.detectable === undefined
        ? {}
        : { detectable: result.detectable }),
      tasks: result.tasks.map(
        ({
          id,
          title,
          baseline: before,
          candidate: after,
          adjusted,
          regressed,
        }) => ({
          id,
          title,
          baseline: before,
          candidate: after,
          adjusted,
          regressed,
        }),
      ),
    };
  }

  // The newest evals of the same suite.
  async #others(
    source: Source,
    own: EvalNote,
    report: Report,
  ): Promise<EvalView["others"]> {
    const { rows } = await this.list(undefined);
    const others: EvalView["others"][number][] = [];
    for (const row of rows) {
      if (row.source === source.id && row.id === own.id) continue;
      if (row.suite !== report.suite || row.subject === undefined) continue;
      const { source: from, id, subject, startedAt } = row;
      others.push({ source: from, id, subject, startedAt });
      if (others.length === MAX_OTHERS) break;
    }
    return others;
  }

  async #row(source: Source, note: EvalNote): Promise<EvalRow> {
    try {
      const { report, summary } = await this.#read(source, note);
      return rowOf(source, note, report, summary);
    } catch (error) {
      const { id, seq, startedAt } = note;
      const problem = messageOf(error);
      return { source: source.id, id, seq, startedAt, problem };
    }
  }

  async #read(source: Source, note: EvalNote): Promise<Read> {
    const { records } = note;
    if (records > MAX_EVAL_RECORDS) {
      throw new GauntletError(
        "limit-exceeded",
        `the eval has ${records} records, and the console reads at most ${MAX_EVAL_RECORDS}`,
      );
    }
    const key = `${source.id} ${source.generation} ${note.id}`;
    const known = this.#kept.get(key);
    if (known?.records === records) return known;
    const report = await readEval(source.journal, note.id);
    const read = { records, report, summary: summarize(report, LEVEL) };
    this.#kept.set(key, read);
    return read;
  }
}

function noteOf(source: Source, id: string): EvalNote {
  source.journal.head();
  const note = source.projection.evals.get(id);
  if (note) return note;
  throw new GauntletError("not-found", "there is no such eval in this journal");
}

function estimate({ value, low, high, level, n }: Estimate): Estimate {
  return { value, low, high, level, n };
}

function rowOf(
  source: Source,
  { id, seq }: EvalNote,
  report: Report,
  summary: Summary,
): EvalRow {
  const rate = summary.rate ?? summary.sequence;
  return {
    source: source.id,
    id,
    seq,
    startedAt: report.startedAt,
    suite: report.suite,
    subject: report.subject,
    finished: summary.finished,
    planned: summary.planned,
    passed: summary.passed,
    errored: summary.errored,
    ...(rate ? { rate: estimate(rate) } : {}),
    costUsd: summary.costUsd ?? null,
  };
}
