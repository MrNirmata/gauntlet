import type { Clock } from "../base/clock.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { scrubSecrets } from "../base/secrets.ts";
import type { Decision, Obligation } from "../policy/types.ts";
import type { RunEvent } from "../runtime/events.ts";
import { reduce, runStream } from "../runtime/index.ts";
import { describe } from "../runtime/render.ts";
import { toEntry } from "../runtime/run-log.ts";
import { type RunState, statusOf } from "../runtime/state.ts";
import { newestFirst, orderedBy, Recent } from "./paging.ts";
import type { RunNote } from "./projection.ts";
import { cutBlock } from "./redact.ts";
import type { Source, Sources } from "./sources.ts";
import type {
  Block,
  DecisionInfo,
  Page,
  Question,
  RunRow,
  RunView,
  TimelineItem,
} from "./types.ts";

// A run is folded with the reducer of the runtime, so the console and a worker
// never disagree about what a run waits for.

// A run longer than this is not folded for a page.
const MAX_RUN_RECORDS = 50_000;
export const TIMELINE_ROWS = 200;
const KEPT_FOLDS = 32;
const KEPT_ROWS = 5000;
const MAX_LINE = 200;
// Questions a page shows at once.
export const MAX_QUESTIONS = 100;

type CallNote = {
  tool: string;
  tainted: boolean;
  startedAt: number;
};

type Fold = {
  state: RunState | undefined;
  readonly seqs: number[];
  readonly calls: Map<string, CallNote>;
  // When a question was asked, by its approval or its call.
  readonly asked: Map<string, number>;
  // How long the thing took that a record ends, by the version of the record.
  readonly took: Map<number, number>;
  stepAt: number;
};

const short = (text: string): string => {
  const { text: start, cut } = cutBlock("", text.slice(0, 2 * MAX_LINE));
  const line = start.replace(/\s+/g, " ").trim();
  return line.length > MAX_LINE || cut > 0 || text.length > 2 * MAX_LINE
    ? `${line.slice(0, MAX_LINE).toWellFormed()}...`
    : line;
};

export class Runs {
  readonly #sources: Sources;
  readonly #clock: Clock;
  readonly #folds = new Recent<Fold>(KEPT_FOLDS);
  readonly #rows = new Recent<{ records: number; row: RunRow }>(KEPT_ROWS);

  constructor(sources: Sources, clock: Clock) {
    this.#sources = sources;
    this.#clock = clock;
  }

  async list(cursor: string | undefined): Promise<Page<RunRow>> {
    const ready = this.#sources.all.filter((source) => source.isReady);
    const { picks, older } = newestFirst(
      ready.map((source) => ({
        source: source.id,
        list: orderedBy(
          source.projection.runOrder,
          (run) => run.seq,
          (run) => run.startedAt,
        ),
      })),
      cursor,
    );
    const rows: RunRow[] = [];
    for (const { source: id, index } of picks) {
      const source = this.#sources.get(id);
      const note = source.projection.runOrder[index];
      if (note) rows.push(await this.row(source, note));
    }
    return older === undefined ? { rows } : { rows, older };
  }

  // A run that cannot be read is a row that says so. The others are still
  // there.
  async row(source: Source, note: RunNote): Promise<RunRow> {
    const key = `${source.id} ${source.generation} ${note.id}`;
    const known = this.#rows.get(key);
    if (known?.records === note.records) return this.#aged(known.row);
    const { records } = note;
    let row: RunRow;
    try {
      const { state } = await this.#fold(source, note);
      row = rowOf(source, note, state);
    } catch (error) {
      row = {
        source: source.id,
        id: note.id,
        seq: note.seq,
        startedAt: note.startedAt,
        updatedAt: note.updatedAt,
        status: note.ended ?? "unknown",
        problem: messageOf(error),
      };
    }
    this.#rows.set(key, { records, row });
    return this.#aged(row);
  }

  // A worker that died says nothing about it. Its lease runs out.
  #aged(row: RunRow & { readonly leaseUntil?: number }): RunRow {
    const { leaseUntil, ...rest } = row;
    if (leaseUntil === undefined || leaseUntil >= this.#clock.now()) {
      return rest;
    }
    return {
      ...rest,
      detail: `no word from its worker since ${new Date(leaseUntil).toISOString()}`,
    };
  }

  async view(
    source: Source,
    id: string,
    before: number | undefined,
  ): Promise<RunView> {
    const note = noteOf(source, id);
    const fold = await this.#fold(source, note);
    const { state } = fold;
    if (!state) throw new GauntletError("not-found", `there is no run ${id}`);
    const end = Math.min(before ?? Number.POSITIVE_INFINITY, state.version + 1);
    const start = Math.max(1, end - TIMELINE_ROWS);
    const items: TimelineItem[] = [];
    if (end > start) {
      const reading = source.journal.read({
        stream: runStream(id),
        from: fold.seqs[start - 1] as number,
        limit: end - start,
      });
      for await (const record of reading) {
        const { event } = toEntry(record);
        items.push({
          seq: record.seq,
          version: record.version,
          ts: record.ts,
          ...itemOf(event, fold, record.version),
        });
      }
    }
    const { lost, limits } = state;
    return {
      run: this.#aged(rowOf(source, note, state)),
      records: state.version,
      limits: Object.fromEntries(
        Object.entries(limits).map(([name, value]) => [
          name,
          Number.isFinite(value) ? value : null,
        ]),
      ),
      waitedMs: state.waitedMs,
      ...(lost.inputTokens > 0
        ? {
            lost: {
              inputTokens: lost.inputTokens,
              outputTokens: lost.outputTokens,
            },
          }
        : {}),
      tainted: state.taint === "untrusted",
      questions: questionsOf(source, fold),
      items,
      ...(start > 1 ? { earlier: start } : {}),
      latest: end === state.version + 1,
      canAct: source.agentState !== undefined,
    };
  }

  // What the runs of a journal ask a person, the oldest first.
  async questions(source: Source, most: number): Promise<readonly Question[]> {
    const found: Question[] = [];
    for (const note of source.projection.asking) {
      if (found.length >= most) break;
      const fold = await this.#fold(source, note).catch(() => undefined);
      if (fold) found.push(...questionsOf(source, fold));
    }
    return found;
  }

  // One question as it stands now, for an answer to be held against.
  async question(
    source: Source,
    id: string,
    is: (question: Question) => boolean,
  ): Promise<Question | undefined> {
    return questionsOf(
      source,
      await this.#fold(source, noteOf(source, id)),
    ).find(is);
  }

  async #fold(source: Source, note: RunNote): Promise<Fold> {
    if (note.records > MAX_RUN_RECORDS) {
      throw new GauntletError(
        "limit-exceeded",
        `the run has ${note.records} records, and the console folds at most ${MAX_RUN_RECORDS}. gauntlet agent show ${note.id} reads all of them`,
      );
    }
    const key = `${source.id} ${source.generation} ${note.id}`;
    const known = this.#folds.get(key);
    if (known?.state && known.state.version >= note.records) return known;
    const fold: Fold = {
      state: undefined,
      seqs: [],
      calls: new Map(),
      asked: new Map(),
      took: new Map(),
      stepAt: 0,
    };
    // Made whole and then kept: two requests can be in here at once.
    for await (const record of source.journal.read({
      stream: runStream(note.id),
    })) {
      const entry = toEntry(record);
      fold.state = reduce(fold.state, entry);
      fold.seqs.push(record.seq);
      remember(fold, entry.event, record.ts, record.version);
    }
    this.#folds.set(key, fold);
    return fold;
  }
}

function noteOf(source: Source, id: string): RunNote {
  // Throws first when the journal is not there to be read.
  source.journal.head();
  const note = source.projection.runs.get(id);
  if (note) return note;
  throw new GauntletError("not-found", "there is no such run in this journal");
}

function remember(
  fold: Fold,
  event: RunEvent,
  ts: number,
  version: number,
): void {
  switch (event.type) {
    case "step.started":
      fold.stepAt = ts;
      return;
    case "model.responded":
    case "model.failed":
    case "context.compacted":
      fold.took.set(version, ts - fold.stepAt);
      if (event.type !== "model.responded") return;
      for (const call of fold.state?.calls ?? []) {
        fold.calls.set(call.id, {
          tool: call.part.name,
          tainted: false,
          startedAt: ts,
        });
      }
      return;
    case "call.requested": {
      const call = fold.calls.get(event.data.call);
      if (call) call.tainted = event.data.taint === "untrusted";
      return;
    }
    case "call.started": {
      const call = fold.calls.get(event.data.call);
      if (call) call.startedAt = ts;
      return;
    }
    case "call.finished": {
      const call = fold.calls.get(event.data.call);
      if (call) fold.took.set(version, ts - call.startedAt);
      return;
    }
    case "approval.requested":
      fold.asked.set(event.data.approval, ts);
      return;
    case "call.in-doubt":
      fold.asked.set(event.data.call, ts);
      return;
    default:
  }
}

function rowOf(
  source: Source,
  note: RunNote,
  state: RunState | undefined,
): RunRow & { readonly leaseUntil?: number } {
  if (!state) {
    throw new GauntletError("corrupt", "the run has no first record");
  }
  const { spec, ended, parent, lease, paused } = state;
  return {
    source: source.id,
    id: note.id,
    seq: note.seq,
    startedAt: state.createdAt,
    updatedAt: state.updatedAt,
    status: statusOf(state),
    agent: spec.agent,
    principal: spec.principal,
    task: short(spec.input),
    ...(ended
      ? { stop: ended.stop, detail: ended.detail, endedAt: ended.at }
      : {}),
    ...(!ended && state.cancel
      ? { detail: `${state.cancel.by} asked to cancel it` }
      : {}),
    ...(!ended && !state.cancel && paused?.reason === "model-unavailable"
      ? { detail: "the model could not be reached" }
      : {}),
    steps: state.steps + state.childSteps,
    toolCalls: state.toolCalls,
    usage: state.usage,
    costUsd: state.costUsd ?? null,
    ...(parent ? { parent: { run: parent.runId, call: parent.call } } : {}),
    ...(lease && !ended ? { leaseUntil: lease.until } : {}),
  };
}

function decisionInfo(decision: Decision): DecisionInfo {
  return {
    effect: decision.effect,
    ...(decision.rule === undefined ? {} : { rule: decision.rule }),
    reason: decision.reason,
    matched: decision.matched,
    policy: decision.policy,
    obligations: decision.obligations.map(obligationText),
  };
}

function obligationText(item: Obligation): string {
  switch (item.kind) {
    case "limit":
      return `at most ${item.limit.count} in ${item.limit.windowMs} ms for each ${item.limit.per}, by ${item.rule}`;
    case "budget":
      return `takes ${item.amount} of the budget ${item.name}, which is ${item.max}, by ${item.rule}`;
    case "redact":
      return `hides ${item.patterns.join(", ")} in the result`;
    case "max-result-bytes":
      return `cuts the result at ${item.bytes} bytes`;
    case "timeout":
      return `stops after ${item.ms} ms`;
    case "log":
      return `logs as ${item.level}`;
  }
}

export const NO_AGENT_STATE =
  "this journal is not at <state>/journal, so there is no way to its worker from here. Use gauntlet agent with the --state it was made with";

function questionsOf(source: Source, fold: Fold): readonly Question[] {
  const { state } = fold;
  if (!state || state.ended || state.cancel) return [];
  return state.calls.flatMap((call): readonly Question[] => {
    const { approval, doubt, part } = call;
    const args = scrubSecrets(part.rawArguments);
    const common = {
      source: source.id,
      run: state.runId,
      agent: state.spec.agent,
      principal: state.spec.principal,
      call: call.id,
      tool: part.name,
      args,
      redacted: args !== part.rawArguments,
      effect: call.effect ?? "unknown",
      tainted: fold.calls.get(call.id)?.tainted ?? false,
      ...(source.agentState === undefined ? { blocked: NO_AGENT_STATE } : {}),
    };
    if (call.phase === "asked" && approval) {
      return [
        {
          kind: "approval",
          ...common,
          approval: approval.id,
          digest: approval.digest,
          until: approval.until,
          askedAt: fold.asked.get(approval.id) ?? state.updatedAt,
          ...(call.decision ? { decision: decisionInfo(call.decision) } : {}),
        },
      ];
    }
    if (call.phase === "doubt" && doubt?.handling === "halt") {
      return [
        {
          kind: "doubt",
          ...common,
          attempt: call.attempt,
          why: doubt.why,
          askedAt: fold.asked.get(call.id) ?? state.updatedAt,
        },
      ];
    }
    return [];
  });
}

type Told = Omit<TimelineItem, "seq" | "version" | "ts">;

function itemOf(event: RunEvent, fold: Fold, version: number): Told {
  const { type } = event;
  const ms = fold.took.get(version);
  const callOf = (id: string): Pick<Told, "call" | "tool"> => {
    const tool = fold.calls.get(id)?.tool;
    return { call: id, ...(tool === undefined ? {} : { tool }) };
  };
  const told = (more: Partial<Told> = {}): Told => ({
    type,
    line: describe(event),
    blocks: [],
    ...(ms === undefined ? {} : { ms }),
    ...more,
  });
  const block = (label: string, text: string | undefined): Block[] =>
    text === undefined || text === "" ? [] : [cutBlock(label, text)];

  switch (event.type) {
    case "run.created":
      return told({
        blocks: [
          ...block("system prompt", event.data.system),
          ...block("task", event.data.spec.input),
        ],
      });
    case "model.responded": {
      const { content, usage, step } = event.data;
      let index = 0;
      return told({
        usage,
        blocks: content.flatMap((part) => {
          if (part.type === "text") return block("text", part.text);
          index += 1;
          return [
            cutBlock(`call ${step}.${index} ${part.name}`, part.rawArguments),
          ];
        }),
      });
    }
    case "model.failed":
      return told({ blocks: block("what had arrived", event.data.partial) });
    case "context.compacted": {
      const { usage, summary } = event.data;
      return told({ usage, blocks: block("summary", summary) });
    }
    case "call.rejected":
      return told({
        ...callOf(event.data.call),
        blocks: block("what the model was told", event.data.text),
      });
    case "call.denied":
      return told({
        ...callOf(event.data.call),
        decision: decisionInfo(event.data.decision),
        blocks: block("what the model was told", event.data.text),
      });
    case "call.authorized":
    case "approval.requested":
      return told({
        ...callOf(event.data.call),
        decision: decisionInfo(event.data.decision),
      });
    case "call.finished":
      return told({
        ...callOf(event.data.call),
        blocks: block(event.data.isError ? "error" : "result", event.data.text),
      });
    case "call.suspended":
      return told({ ...callOf(event.data.call), child: event.data.child });
    case "call.requested":
    case "call.started":
    case "call.in-doubt":
      return told(callOf(event.data.call));
    case "doubt.resolved":
      return told({
        ...callOf(event.data.call),
        blocks: block("the result, by that person", event.data.text),
      });
    case "approval.resolved":
      return told({ blocks: block("note", event.data.note) });
    case "run.ended":
      return told({ blocks: block("output", event.data.output) });
    default:
      return told();
  }
}
