import { isRecord } from "../base/json.ts";
import type { JournalRecord } from "../journal/index.ts";

export type ToolStats = {
  readonly server: string;
  readonly tool: string;
  calls: number;
  forwarded: number;
  refused: number;
  held: number;
  // Forwarded in observe mode, and would have been stopped otherwise.
  wouldStop: number;
  failed: number;
  toolErrors: number;
  cut: number;
  secrets: number;
  hidden: number;
  ms: number[];
};

export type GuardStats = {
  readonly from: number | undefined;
  readonly to: number | undefined;
  readonly sessions: number;
  readonly tripped: number;
  // Forwarded calls without an outcome. The gateway ended, or still waits.
  readonly unfinished: number;
  readonly tools: readonly (Omit<ToolStats, "ms"> & {
    readonly p50Ms: number | undefined;
    readonly p99Ms: number | undefined;
  })[];
  // Why calls were stopped, most often first.
  readonly reasons: readonly {
    readonly stage: string;
    readonly rule: string;
    readonly count: number;
  }[];
};

const MAX_TOOLS = 5000;
const MAX_REASONS = 1000;
const MAX_SAMPLES = 10_000;

export async function collectStats(
  records: AsyncIterable<JournalRecord>,
): Promise<GuardStats> {
  const tools = new Map<string, ToolStats>();
  const reasons = new Map<string, number>();
  const sessions = new Set<string>();
  const open = new Map<string, ToolStats>();
  let tripped = 0;
  let from: number | undefined;
  let to: number | undefined;
  for await (const { stream, type, data, ts } of records) {
    if (!stream.startsWith("guard:") || !isRecord(data)) continue;
    // What a person did, and no session.
    if (type === "lifted") continue;
    from = Math.min(from ?? ts, ts);
    to = Math.max(to ?? ts, ts);
    sessions.add(stream);
    if (type === "tripped") tripped += 1;
    const call = String(data.call);
    if (type === "outcome") {
      const stats = open.get(call);
      open.delete(call);
      if (!stats) continue;
      if (data.status === "failed") stats.failed += 1;
      if (data.status === "tool-error") stats.toolErrors += 1;
      if (data.cut === true) stats.cut += 1;
      stats.secrets += Number(data.secrets) || 0;
      stats.hidden += Number(data.hidden) || 0;
      if (stats.ms.length < MAX_SAMPLES) stats.ms.push(Number(data.ms) || 0);
      continue;
    }
    if (type !== "call") continue;
    const stats = statsOf(tools, String(data.server), String(data.tool));
    stats.calls += 1;
    if (data.action === "forwarded") {
      stats.forwarded += 1;
      open.set(call, stats);
      const { would } = data;
      if (!Array.isArray(would)) continue;
      stats.wouldStop += 1;
      for (const item of would) count(reasons, String(item).split(":")[0], "");
      continue;
    }
    if (data.action === "held") stats.held += 1;
    else stats.refused += 1;
    count(reasons, String(data.stage), String(data.rule ?? ""));
  }
  return {
    from,
    to,
    sessions: sessions.size,
    tripped,
    unfinished: open.size,
    tools: [...tools.values()]
      .sort((a, b) => b.calls - a.calls || (a.tool < b.tool ? -1 : 1))
      .map(({ ms, ...rest }) => {
        const sorted = ms.sort((a, b) => a - b);
        return { ...rest, p50Ms: at(sorted, 0.5), p99Ms: at(sorted, 0.99) };
      }),
    reasons: [...reasons]
      .sort(([, a], [, b]) => b - a)
      .map(([key, total]) => {
        const [stage = "", rule = ""] = JSON.parse(key) as string[];
        return { stage, rule, count: total };
      }),
  };
}

function statsOf(
  tools: Map<string, ToolStats>,
  server: string,
  tool: string,
): ToolStats {
  const full = tools.size >= MAX_TOOLS;
  const key = JSON.stringify([server, tool]);
  const found = tools.get(key) ?? (full ? tools.get(REST) : undefined);
  if (found) return found;
  const stats: ToolStats = {
    server: full ? "" : server,
    tool: full ? "the rest" : tool,
    calls: 0,
    forwarded: 0,
    refused: 0,
    held: 0,
    wouldStop: 0,
    failed: 0,
    toolErrors: 0,
    cut: 0,
    secrets: 0,
    hidden: 0,
    ms: [],
  };
  tools.set(full ? REST : key, stats);
  return stats;
}

const REST = "rest";

function count(
  reasons: Map<string, number>,
  stage: string | undefined,
  rule: string,
): void {
  const key = JSON.stringify([stage ?? "", rule]);
  if (!reasons.has(key) && reasons.size >= MAX_REASONS) return;
  reasons.set(key, (reasons.get(key) ?? 0) + 1);
}

function at(sorted: readonly number[], share: number): number | undefined {
  // The smallest value that this share of the samples does not exceed.
  return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)];
}
