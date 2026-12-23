import type { Json } from "../base/json.ts";
import type { JournalRecord } from "../journal/types.ts";
import { printable } from "../text.ts";
import type { RunEvent } from "./events.ts";
import { reduce } from "./reduce.ts";
import { toEntry } from "./run-log.ts";
import { type RunState, snapshotOf, statusOf } from "./state.ts";
import { clip } from "./text.ts";

const MAX_TEXT = 2000;
const MAX_LINE = 160;

export type Folded = {
  readonly state: RunState;
  readonly timeline: readonly {
    readonly ts: number;
    readonly event: RunEvent;
  }[];
};

// Makes the state again from the records and nothing else, as a worker does
// that takes the run over.
export function foldRun(records: readonly JournalRecord[]): Folded | undefined {
  let state: RunState | undefined;
  const timeline: { ts: number; event: RunEvent }[] = [];
  for (const record of records) {
    const entry = toEntry(record);
    state = reduce(state, entry);
    timeline.push({ ts: entry.ts, event: entry.event });
  }
  return state && { state, timeline };
}

const line = (text: string): string =>
  clip(printable(text.replace(/\s+/g, " ")), MAX_LINE);

const block = (text: string, most = MAX_TEXT): string =>
  text
    .slice(0, most)
    .split("\n")
    .map((part) => `    ${printable(part)}`)
    .join("\n") +
  (text.length > most ? `\n    [${text.length - most} more characters]` : "");

export function money(costUsd: number | undefined | null): string {
  return typeof costUsd === "number" ? `$${costUsd.toFixed(4)}` : "unknown";
}

export function lasting(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m${Math.floor((ms % 60_000) / 1000)}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

// One event in one line. Each kind has one, so nothing in a journal is passed
// over in silence.
export function describe({ type, data }: RunEvent): string {
  switch (type) {
    case "run.created":
      return `run of ${line(data.spec.agent)} for ${line(data.spec.principal)}`;
    case "run.paused":
      return `paused: ${data.reason}`;
    case "run.cancel-requested":
      return `${line(data.by)} asks to cancel: ${line(data.reason)}`;
    case "run.ended":
      return `${data.status}: ${data.stop} ${line(data.detail)}`.trimEnd();
    case "lease.acquired":
      return `lease ${data.epoch} for ${line(data.worker)}`;
    case "lease.renewed":
      return `lease ${data.epoch} goes on`;
    case "step.started":
      return data.purpose === "step"
        ? `asks the model, attempt ${data.attempt}`
        : `asks for a summary, attempt ${data.attempt}`;
    case "model.responded": {
      const { inputTokens, outputTokens } = data.usage;
      return `${line(data.model)}: ${inputTokens} tokens in, ${outputTokens} out, ${money(data.costUsd)}, ${data.stop}`;
    }
    case "model.failed":
      return `the model failed: ${line(data.message)}`;
    case "context.compacted":
      return `the context was summarized up to message ${data.keepFrom}`;
    case "call.requested":
      return `${data.call} ${line(data.tool)} (${data.effect}${data.taint === "untrusted" ? ", after untrusted content" : ""})`;
    case "call.rejected":
      return `${data.call} rejected: ${data.problem}`;
    case "call.authorized":
      return `${data.call} allowed by ${line(data.decision.rule ?? "default")}: ${line(data.decision.reason)}`;
    case "call.denied":
      return `${data.call} denied by ${line(data.decision.rule ?? "default")}: ${line(data.decision.reason)}`;
    case "call.started":
      return `${data.call} starts, attempt ${data.attempt}`;
    case "call.finished":
      return `${data.call} ${data.isError ? "failed" : "finished"} (${data.source}, ${data.text.length} characters${data.untrusted ? ", untrusted" : ""})`;
    case "call.in-doubt":
      return `${data.call} in doubt, ${data.handling}: ${line(data.why)}`;
    case "call.suspended":
      return `${data.call} waits for run ${line(data.child)}`;
    case "doubt.resolved":
      return `${data.call} ${data.verdict}, says ${line(data.by)}`;
    case "approval.requested":
      return `${data.call} needs a person: ${line(data.decision.reason)} (${data.approval})`;
    case "approval.resolved":
      return `${line(data.by)} says ${data.verdict} to ${data.approval}`;
    case "approval.expired":
      return `nobody answered ${data.approval}`;
  }
}

export function timelineText({ state, timeline }: Folded): string {
  const width = Math.max(...timeline.map(({ event }) => event.type.length));
  const rows = timeline.map(
    ({ ts, event }, index) =>
      `${String(index + 1).padStart(4)}  ${`+${lasting(ts - state.createdAt)}`.padStart(9)}  ${event.type.padEnd(width)}  ${describe(event)}`,
  );
  return `${rows.join("\n")}\n\n${summaryText(state)}`;
}

function summaryText(state: RunState): string {
  const run = snapshotOf(state);
  const { usage, spec, stop, detail } = run;
  const end = state.ended?.at ?? state.updatedAt;
  const rows: [string, string][] = [
    ["run", run.runId],
    ["agent", printable(spec.agent)],
    ["for", printable(spec.principal)],
    [
      "status",
      `${run.status}${stop ? `, ${stop}` : ""}${detail ? `: ${line(detail)}` : ""}`,
    ],
    ["started", new Date(run.startedAt).toISOString()],
    [
      "took",
      lasting(end - run.startedAt) +
        (state.waitedMs > 0
          ? `, of which ${lasting(state.waitedMs)} waiting for a person`
          : ""),
    ],
    ["used", `${run.steps} steps, ${run.toolCalls} tool calls`],
    ["tokens", `${usage.inputTokens} in, ${usage.outputTokens} out`],
    ["cost", money(run.costUsd)],
  ];
  if (state.lost.inputTokens > 0) {
    rows.push([
      "lost",
      `requests without an answer, at most ${state.lost.inputTokens} tokens in, ${state.lost.outputTokens} out`,
    ]);
  }
  if (state.parent) {
    rows.push([
      "part of",
      `run ${state.parent.runId}, call ${state.parent.call}`,
    ]);
  }
  return `${rows.map(([name, value]) => `${name.padEnd(8)} ${value}`).join("\n")}\n`;
}

// What was said and done, step by step, and what is waiting for an answer.
export function transcriptText({ state, timeline }: Folded): string {
  const out = [summaryText(state)];
  const started = new Map<string, number>();
  const tools = new Map<string, string>();
  let step = 0;
  let asked = state.createdAt;
  const first = timeline[0]?.event;
  if (first?.type === "run.created") {
    out.push(`task\n${block(first.data.spec.input)}\n`);
  }
  for (const { ts, event } of timeline) {
    switch (event.type) {
      case "step.started":
        asked = ts;
        break;
      case "model.responded": {
        const { data } = event;
        step += 1;
        out.push(`step ${step}, ${lasting(ts - asked)}, ${describe(event)}`);
        let index = 0;
        for (const part of data.content) {
          if (part.type === "text") {
            if (part.text !== "") out.push(block(part.text));
            continue;
          }
          index += 1;
          tools.set(`${step}.${index}`, part.name);
          out.push(
            `  call ${step}.${index}  ${line(part.name)} ${line(part.rawArguments)}`,
          );
        }
        break;
      }
      case "call.started":
        started.set(event.data.call, ts);
        break;
      case "call.finished": {
        const { call, isError, text, shown } = event.data;
        const took = lasting(ts - (started.get(call) ?? ts));
        out.push(
          `  ${call} ${isError ? "error" : "result"} of ${line(tools.get(call) ?? "")} after ${took}`,
          block(text.slice(0, shown)),
        );
        break;
      }
      case "call.rejected":
      case "call.denied":
        out.push(`  ${describe(event)}`, block(event.data.text));
        break;
      case "call.authorized":
      case "call.in-doubt":
      case "call.suspended":
      case "doubt.resolved":
      case "approval.requested":
      case "approval.resolved":
      case "approval.expired":
      case "context.compacted":
      case "model.failed":
      case "run.cancel-requested":
        out.push(`  ${describe(event)}`);
        break;
      default:
    }
  }
  const open = questions(state);
  if (open.length > 0) out.push("", "waiting for a person", ...open);
  return `${out.join("\n")}\n`;
}

// What a person can answer, with all of the arguments: the yes is to those and
// to nothing else.
function questions(state: RunState): string[] {
  if (statusOf(state) !== "waiting") return [];
  return state.calls.flatMap((call) => {
    const { part, approval, doubt } = call;
    const { length } = part.rawArguments;
    const what = `${printable(part.name)}\n${block(part.rawArguments, length)}`;
    if (call.phase === "asked" && approval) {
      const until = new Date(approval.until).toISOString();
      return [
        `  ${what}`,
        `    until ${until}`,
        `    gauntlet agent approve ${state.runId} ${approval.id}`,
        `    gauntlet agent deny ${state.runId} ${approval.id}`,
      ];
    }
    if (call.phase === "doubt" && doubt?.handling === "halt") {
      return [
        `  ${what}`,
        `    ${line(doubt.why)}`,
        `    gauntlet agent settle ${state.runId} ${call.id} --verdict happened`,
        `    gauntlet agent settle ${state.runId} ${call.id} --verdict not-happened`,
      ];
    }
    return call.phase === "suspended"
      ? [`  run ${call.child} has a question`]
      : [];
  });
}

export function toJson(folded: Folded): Json {
  const { state, timeline } = folded;
  const run = snapshotOf(state);
  const open = state.calls
    .filter((call) => call.phase !== "done")
    .map(({ id, part, phase, approval, doubt }) => ({
      call: id,
      tool: part.name,
      arguments: part.rawArguments,
      phase,
      ...(approval ? { approval } : {}),
      ...(doubt ? { doubt } : {}),
    }));
  // Through text, because a snapshot has fields that are undefined.
  return JSON.parse(
    JSON.stringify({
      run: { ...run, costUsd: run.costUsd ?? null },
      open,
      timeline: timeline.map(({ ts, event }) => ({ ts, ...event })),
    }),
  );
}
