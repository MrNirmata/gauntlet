import type { Clock } from "../base/clock.ts";
import {
  type Counter,
  type Gauge,
  type Histogram,
  MetricRegistry,
} from "../base/metrics.ts";
import type { SpanExporter } from "../base/trace.ts";
import { Tracer } from "../base/trace.ts";
import type { UpstreamState } from "./upstream.ts";

const STATES: readonly UpstreamState[] = [
  "idle",
  "starting",
  "ready",
  "resting",
  "open",
  "closed",
];

const SECONDS = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
  60,
];

// A tool that a client made up is not a label: only tools that the catalog
// knows get here.
export type Telemetry = {
  readonly registry: MetricRegistry;
  readonly tracer: Tracer;
  readonly calls: Counter<"server" | "tool" | "action" | "stage">;
  readonly unknownTools: Counter;
  readonly overhead: Histogram;
  readonly upstreamSeconds: Histogram<"server">;
  readonly hidden: Counter<"server">;
  readonly secrets: Counter<"server">;
  readonly cut: Counter<"server">;
  readonly trips: Counter;
  readonly pending: Gauge;
  readonly dropped: Counter;
  readonly sessions: Gauge;
  upstreamState(server: string, state: UpstreamState): void;
};

export function createTelemetry(
  clock: Clock,
  exporter?: SpanExporter,
): Telemetry {
  const registry = new MetricRegistry();
  const state = registry.gauge({
    name: "gauntlet_guard_upstream_state",
    help: "1 for the state a server is in.",
    labels: ["server", "state"],
  });
  return {
    registry,
    tracer: new Tracer({ clock, exporter: exporter ?? { export() {} } }),
    calls: registry.counter({
      name: "gauntlet_guard_calls_total",
      help: "Tool calls, by what happened to them and where they were stopped.",
      labels: ["server", "tool", "action", "stage"],
    }),
    unknownTools: registry.counter({
      name: "gauntlet_guard_unknown_tool_total",
      help: "Calls to a tool that does not exist.",
    }),
    overhead: registry.histogram({
      name: "gauntlet_guard_check_seconds",
      help: "Time from the call to its forwarding, without waiting for a person.",
      buckets: SECONDS,
    }),
    upstreamSeconds: registry.histogram({
      name: "gauntlet_guard_upstream_seconds",
      help: "Time a server took for a call.",
      labels: ["server"],
      buckets: SECONDS,
    }),
    hidden: registry.counter({
      name: "gauntlet_guard_hidden_characters_total",
      help: "Characters in results that do not show.",
      labels: ["server"],
    }),
    secrets: registry.counter({
      name: "gauntlet_guard_secrets_total",
      help: "Strings in results that held a secret.",
      labels: ["server"],
    }),
    cut: registry.counter({
      name: "gauntlet_guard_results_cut_total",
      help: "Results over the size limit.",
      labels: ["server"],
    }),
    trips: registry.counter({
      name: "gauntlet_guard_canary_trips_total",
      help: "Calls that carried a planted secret.",
    }),
    pending: registry.gauge({
      name: "gauntlet_guard_approvals_pending",
      help: "Approvals that wait for a person.",
    }),
    dropped: registry.counter({
      name: "gauntlet_guard_notifications_dropped_total",
      help: "Notifications left out because the client was not reading.",
    }),
    sessions: registry.gauge({
      name: "gauntlet_guard_sessions",
      help: "Open sessions.",
    }),
    upstreamState(server, current) {
      for (const name of STATES) {
        state.set(name === current ? 1 : 0, { server, state: name });
      }
    },
  };
}
