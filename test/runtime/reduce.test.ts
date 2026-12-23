import { describe, expect, it } from "vitest";
import { decoders } from "../../src/base/decode.ts";
import type { JsonObject } from "../../src/base/json.ts";
import { Prng } from "../../src/base/prng.ts";
import type { Obligation } from "../../src/policy/types.ts";
import { eventCodec } from "../../src/runtime/codec.ts";
import {
  type RunEvent,
  type RunState,
  reduce,
  runEvents,
  snapshotOf,
} from "../../src/runtime/index.ts";
import { START } from "./support.ts";

const usage = { inputTokens: 7, outputTokens: 3, cachedInputTokens: 0 };
const reserved = { inputTokens: 10, outputTokens: 20, costUsd: 1 };
const decision = {
  effect: "allow" as const,
  reason: "r",
  obligations: [],
  matched: [],
  policy: "p",
};
const created: RunEvent = {
  type: "run.created",
  data: {
    runId: "r",
    spec: { agent: "a", input: "go", principal: "p", labels: {} },
    limits: {
      maxSteps: 5,
      maxToolCalls: 5,
      maxInputTokens: null,
      maxOutputTokens: null,
      maxCostUsd: null,
      maxWallMs: null,
    },
    depth: 0,
    taint: "trusted",
    definition: "d",
  },
};

// What the rules say, written down a second time and as plainly as it goes:
// which event may come next. It knows nothing of the state the reducer makes.
type Phase =
  | "new"
  | "requested"
  | "asked"
  | "approved"
  | "authorized"
  | "started"
  | "suspended"
  | "doubt"
  | "halted"
  | "done";
class Rules {
  lease = 0;
  epochs = 0;
  steps = 0;
  attempts = 0;
  inflight = false;
  answered = false;
  cancelled = false;
  ended = false;
  started = 0;
  answers = 0;
  responses = 0;
  lost = 0;
  // Of the policy: when calls of the one rule were made, and what is gone of
  // the one budget. A call pays for each once, and more when the price rises.
  times: number[] = [];
  money = 0;
  // Of child runs.
  below = { calls: 0, steps: 0, tokens: 0, cost: 0, lost: 0 };
  calls: {
    phase: Phase;
    tries: number;
    yes: boolean;
    counted: boolean;
    paid: number;
  }[] = [];

  // Takes the event, or says no.
  take({ type, data }: RunEvent, ts: number): boolean {
    if (this.ended) return false;
    if (type === "lease.acquired") {
      if (data.epoch !== this.epochs + 1) return false;
      this.epochs += 1;
      this.lease = this.epochs;
      if (this.inflight) this.lost += 1;
      this.inflight = false;
      return true;
    }
    // 0 is nobody.
    const isHeld = this.lease !== 0;
    if ("epoch" in data && !(isHeld && data.epoch === this.lease)) return false;
    const id = "call" in data ? data.call : undefined;
    const call = this.calls[Number(id?.split(".")[1]) - 1];
    const isHere = id === undefined || id.startsWith(`${this.steps}.`);
    const from = (...phases: Phase[]): boolean =>
      isHere && call !== undefined && phases.includes(call.phase);
    const to = (phase: Phase): true => {
      if (call) call.phase = phase;
      if (
        this.calls.length > 0 &&
        this.calls.every((c) => c.phase === "done")
      ) {
        this.answers += this.calls.length;
        this.calls = [];
      }
      return true;
    };
    switch (type) {
      case "lease.renewed":
        return true;
      case "run.paused":
        if (this.inflight) return false;
        this.lease = 0;
        return true;
      case "run.cancel-requested":
        if (this.cancelled) return false;
        this.cancelled = true;
        return true;
      case "run.ended":
        if (this.inflight) this.lost += 1;
        this.answers += this.calls.length;
        this.ended = true;
        return true;
      case "step.started":
        if (this.cancelled || this.inflight || this.answered) return false;
        if (this.calls.length > 0) return false;
        if (data.step !== this.steps + 1) return false;
        if (data.attempt !== this.attempts + 1) return false;
        this.attempts += 1;
        this.inflight = true;
        return true;
      case "model.failed":
        if (!this.inflight || data.step !== this.steps + 1) return false;
        this.inflight = false;
        this.attempts = 0;
        if (data.code === "cancelled") this.lost += 1;
        return true;
      case "model.responded":
        if (!this.inflight || data.step !== this.steps + 1) return false;
        this.inflight = false;
        this.attempts = 0;
        this.steps += 1;
        this.responses += 1;
        this.calls = data.content.flatMap((part) =>
          part.type === "tool-call"
            ? [
                {
                  phase: "new" as const,
                  tries: 0,
                  yes: false,
                  counted: false,
                  paid: 0,
                },
              ]
            : [],
        );
        this.answered = this.calls.length === 0;
        return true;
      case "call.requested":
        return from("new") && to("requested");
      case "call.rejected":
        return from("new") && to("done");
      case "call.authorized":
        if (
          !from("requested", "approved", "authorized", "doubt", "suspended")
        ) {
          return false;
        }
        if (call?.yes !== (data.approval !== undefined)) return false;
        for (const item of data.decision.obligations) {
          if (item.kind === "limit" && !call.counted) {
            this.times.push(ts);
            call.counted = true;
          }
          if (item.kind === "budget" && item.amount > call.paid) {
            this.money += item.amount - call.paid;
            call.paid = item.amount;
          }
        }
        return ["doubt", "suspended"].includes(call.phase) || to("authorized");
      case "call.denied":
        return from("requested", "approved", "authorized") && to("done");
      case "approval.requested":
        return from("requested", "authorized") && to("asked");
      case "approval.resolved": {
        const [step, place] = data.approval.split(".");
        const asked = this.calls[Number(place) - 1];
        if (step !== `${this.steps}` || asked?.phase !== "asked") return false;
        if (data.digest !== "d") return false;
        asked.yes = data.verdict === "approve";
        asked.phase = asked.yes ? "approved" : "done";
        // Looks whether that was the last one.
        return to("new");
      }
      case "call.started":
        if (this.cancelled || !from("authorized", "doubt", "suspended"))
          return false;
        if (data.attempt !== (call?.tries ?? 0) + 1) return false;
        if (call) call.tries += 1;
        if (data.attempt === 1) this.started += 1;
        return to("started");
      case "call.suspended":
        return from("started") && to("suspended");
      case "call.in-doubt":
        if (!from("started", "doubt", "halted", "suspended")) return false;
        if (data.attempt !== call?.tries) return false;
        return to(data.handling === "halt" ? "halted" : "doubt");
      case "doubt.resolved":
        if (!from("halted")) return false;
        return to(data.verdict === "happened" ? "done" : "authorized");
      case "call.finished":
        if (!from("started", "doubt", "halted", "suspended")) return false;
        if (data.attempt !== call?.tries) return false;
        if (data.spent) {
          const { spent } = data;
          this.times.push(...spent.charges.limits.flatMap((l) => l.times));
          for (const { amount } of spent.charges.budgets) this.money += amount;
          this.below.calls += spent.toolCalls;
          this.below.steps += spent.steps;
          this.below.tokens += spent.usage.inputTokens;
          this.below.cost += spent.costUsd ?? 0;
          this.below.lost += spent.lost.outputTokens;
        }
        return to("done");
      default:
        throw new Error(`no rule for ${type}`);
    }
  }
}

const RULE = { count: 1e6, windowMs: 1e12, per: "session" as const };

function priced(prng: Prng): Obligation[] {
  const obligations: Obligation[] = [];
  if (prng.chance(0.5)) {
    obligations.push({ kind: "limit", limit: RULE, rule: "l" });
  }
  if (prng.chance(0.5)) {
    const amount = 1 + prng.int(3);
    // A name that an object would take for something else.
    const name = "__proto__";
    obligations.push({ kind: "budget", name, amount, max: 1e6, rule: "b" });
  }
  return obligations;
}

function spentBelow(prng: Prng) {
  const key = `${RULE.count}/${RULE.windowMs}/l`;
  return {
    usage: { inputTokens: prng.int(9), outputTokens: 0, cachedInputTokens: 0 },
    costUsd: prng.int(4),
    lost: { inputTokens: 0, outputTokens: prng.int(5), costUsd: 0 },
    steps: prng.int(4),
    toolCalls: prng.int(4),
    charges: {
      limits: prng.chance(0.5) ? [{ key, times: [START, START + 1] }] : [],
      budgets: prng.chance(0.5) ? [{ name: "__proto__", amount: 2 }] : [],
    },
    effects: true,
  };
}

// An event that has a fair chance to fit, with details that are off at times.
function propose(prng: Prng, rules: Rules): RunEvent {
  const off = (value: number): number =>
    prng.chance(0.05) ? value + prng.pick([-1, 1]) : value;
  const epoch = off(rules.lease);
  const step = off(rules.steps + 1);
  const index = prng.int(Math.max(1, rules.calls.length));
  const own = rules.calls[index];
  const call = `${off(rules.steps)}.${index + 1}`;
  const attempt = off((own?.tries ?? 0) + 1);
  // Of a call that was started: its last attempt, or one it did not have.
  const last = Math.max(1, (own?.tries ?? 0) + (prng.chance(0.2) ? 1 : 0));
  const until = START + 1e12;
  return prng.pick<() => RunEvent>([
    () => ({
      type: "lease.acquired",
      data: { epoch: off(rules.epochs + 1), worker: "w", until },
    }),
    () => ({ type: "lease.renewed", data: { epoch, until } }),
    () =>
      prng.chance(0.3)
        ? { type: "run.paused", data: { epoch, reason: "drain" } }
        : { type: "lease.renewed", data: { epoch, until } },
    () =>
      prng.chance(0.05)
        ? { type: "run.cancel-requested", data: { by: "b", reason: "r" } }
        : { type: "lease.renewed", data: { epoch, until } },
    () =>
      prng.chance(0.05)
        ? {
            type: "run.ended",
            data: { epoch, status: "failed", stop: "loop", detail: "d" },
          }
        : { type: "lease.renewed", data: { epoch, until } },
    ...[0, 1, 2].map(
      () => (): RunEvent => ({
        type: "step.started",
        data: {
          epoch,
          step,
          purpose: "step",
          attempt: off(rules.attempts + 1),
          model: "m",
          reserved,
        },
      }),
    ),
    ...[0, 1, 2].map(
      () => (): RunEvent => ({
        type: "model.responded",
        data: {
          epoch,
          step,
          content: prng.chance(0.05)
            ? [{ type: "text", text: "done" }]
            : Array.from({ length: 1 + prng.int(3) }, (_, n) => ({
                type: "tool-call" as const,
                id: `c${step}_${n}`,
                name: "t",
                rawArguments: "{}",
              })),
          altered: [],
          stop: "tool-calls",
          usage,
          model: "m",
          costUsd: 0.5,
        },
      }),
    ),
    () => ({
      type: "model.failed",
      data: {
        epoch,
        step,
        code: prng.pick(["cancelled", "denied"]),
        message: "m",
        retryable: false,
      },
    }),
    () => ({
      type: "call.requested",
      data: {
        epoch,
        call,
        tool: "t",
        effect: "write",
        taint: "trusted",
        digest: "d",
      },
    }),
    () => ({
      type: "call.rejected",
      data: { epoch, call, problem: "unknown-tool", text: "no" },
    }),
    ...[0, 1].map(
      () => (): RunEvent => ({
        type: "call.authorized",
        data: {
          epoch,
          call,
          decision: { ...decision, obligations: priced(prng) },
          // Named when there was one, and at times when there was none.
          ...(own?.yes !== prng.chance(0.05) ? { approval: call } : {}),
        },
      }),
    ),
    () => ({
      type: "approval.resolved",
      data: {
        approval: call,
        digest: prng.chance(0.1) ? "e" : "d",
        verdict: prng.pick(["approve", "approve", "deny"]),
        by: "b",
      },
    }),
    () => ({
      type: "call.denied",
      data: { epoch, call, decision, text: "no" },
    }),
    () => ({
      type: "approval.requested",
      data: { epoch, call, approval: call, digest: "d", decision, until },
    }),
    ...[0, 1].map(
      () => (): RunEvent => ({
        type: "call.started",
        data: {
          epoch,
          call,
          attempt,
          key: "k",
          inDoubt: "retry",
          timeoutMs: 5,
        },
      }),
    ),
    () => ({
      type: "call.in-doubt",
      data: {
        epoch,
        call,
        attempt: last,
        why: "w",
        handling: prng.pick(["retry", "halt"]),
      },
    }),
    () => ({
      type: "doubt.resolved",
      data: { call, verdict: prng.pick(["happened", "not-happened"]), by: "b" },
    }),
    () => ({
      type: "call.finished",
      data: {
        epoch,
        call,
        attempt: last,
        source: "execute",
        text: "result",
        shown: 6,
        dropped: 0,
        isError: false,
        untrusted: false,
        ...(prng.chance(0.5) ? { spent: spentBelow(prng) } : {}),
      },
    }),
    () => ({ type: "call.suspended", data: { epoch, call, child: "c" } }),
  ])();
}

const at = (event: RunEvent, version: number) => ({
  event,
  seq: version,
  version,
  ts: START + version,
});

describe("the reducer", () => {
  it("takes exactly the events that a second set of rules takes, and counts the same", () => {
    const taken = new Map<string, number>();
    const refused = new Map<string, number>();
    for (let seed = 0; seed < 200; seed += 1) {
      const prng = new Prng(seed);
      const rules = new Rules();
      let state: RunState = reduce(undefined, at(created, 1));
      const log: RunEvent[] = [created];
      for (let turn = 0; turn < 400 && !rules.ended; turn += 1) {
        const event = propose(prng, rules);
        const where = `seed ${seed}, turn ${turn}, ${event.type}`;
        const before = JSON.stringify(state);
        const expected = rules.take(event, START + state.version + 1);
        let got = true;
        try {
          const next = reduce(state, at(event, state.version + 1));
          // The state that was given is left alone.
          expect(JSON.stringify(state), where).toBe(before);
          state = next;
          log.push(event);
        } catch {
          got = false;
        }
        expect(got, `${where}: ${JSON.stringify(event.data)}`).toBe(expected);
        const counts = got ? taken : refused;
        counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
        expect(state.steps, where).toBe(rules.steps);
        expect(state.toolCalls, where).toBe(rules.started + rules.below.calls);
        expect(state.childSteps, where).toBe(rules.below.steps);
        const { limits, budgets } = state.charges;
        expect(budgets.get("__proto__") ?? 0, where).toBe(rules.money);
        const sorted = (times: number[]) => times.toSorted((a, b) => a - b);
        expect(sorted([...limits.values()].flat()), where).toEqual(
          sorted(rules.times),
        );
      }
      expect(state.usage.inputTokens).toBe(
        7 * rules.responses + rules.below.tokens,
      );
      expect(state.costUsd).toBeCloseTo(
        0.5 * rules.responses + rules.below.cost,
      );
      expect(state.lost.outputTokens).toBe(20 * rules.lost + rules.below.lost);
      const results = state.messages.flatMap((message) =>
        message.role === "user"
          ? message.content.filter((part) => part.type === "tool-result")
          : [],
      );
      expect(results, `seed ${seed}`).toHaveLength(rules.answers);

      // Written down and read again it is the same run.
      let again: RunState | undefined;
      for (const [index, event] of log.entries()) {
        const { type, data } = JSON.parse(
          JSON.stringify(runEvents.encode(event)),
        );
        const read = runEvents.decode({ seq: index + 1, type, data });
        again = reduce(again, at(read, index + 1));
      }
      expect(again).toEqual(state);
      if (again) expect(snapshotOf(again)).toEqual(snapshotOf(state));
    }
    // Every kind was taken at some time and refused at some time.
    for (const type of refused.keys()) {
      expect(taken.get(type) ?? 0, type).toBeGreaterThan(5);
    }
    expect(taken.size).toBe(19);
    expect(refused.size).toBe(19);
  });

  it("does not take a record out of its place", () => {
    const state = reduce(undefined, at(created, 1));
    const lease: RunEvent = {
      type: "lease.acquired",
      data: { epoch: 1, worker: "w", until: START },
    };
    expect(() => reduce(state, at(lease, 3))).toThrow("follows version 1");
    expect(() => reduce(undefined, at(lease, 1))).toThrow("not created");
    expect(() => reduce(state, at(created, 2))).toThrow("created before");
  });
});

describe("a record", () => {
  const record = (data: JsonObject, type = "run.cancel-requested") => ({
    seq: 9,
    type,
    data,
  });

  it("of a later version, of an unknown kind, or with a wrong field is not guessed at", () => {
    const good = { v: 1, by: "b", reason: "r" };
    expect(runEvents.decode(record(good)).data).toEqual({
      by: "b",
      reason: "r",
    });
    for (const [bad, why] of [
      [record({ ...good, v: 2 }), "schema version 2"],
      [record({ by: "b", reason: "r" }), "no schema version"],
      [record({ ...good, v: "1" }), "no schema version"],
      [record({ ...good, by: 5 }), "by"],
      [record({ v: 1, by: "b" }), "reason"],
      [record({ ...good, more: 1 }), "more"],
      [record(good, "run.exploded"), "not known"],
      [record(good, "constructor"), "not known"],
    ] as const) {
      expect(() => runEvents.decode(bad)).toThrow(why);
    }
  });

  it("of an earlier version is brought up one step at a time", () => {
    const { object, string, integer } = decoders;
    const codec = eventCodec(
      { "thing.made": object({ title: string(), size: integer() }) },
      [
        // 1 to 2: another name for the field. 2 to 3: another name for the
        // kind, and a field that was not there.
        ({ type, data: { name = "", ...rest } }) => ({
          type,
          data: { ...rest, title: name },
        }),
        ({ data }) => ({ type: "thing.made", data: { ...data, size: 0 } }),
      ],
    );
    const read = (type: string, data: JsonObject) =>
      codec.decode({ seq: 1, type, data });
    const expected = { type: "thing.made", data: { title: "x", size: 0 } };
    expect(read("made", { v: 1, name: "x" })).toEqual(expected);
    expect(read("made", { v: 2, title: "x" })).toEqual(expected);
    expect(read("thing.made", { v: 3, title: "x", size: 0 })).toEqual(expected);
    expect(() => read("made", { v: 3, title: "x", size: 0 })).toThrow(
      "not known",
    );
    expect(() => read("thing.made", { v: 4, title: "x", size: 0 })).toThrow(
      "reads up to 3",
    );
    expect(
      codec.encode({ type: "thing.made", data: { title: "x", size: 1 } }).data,
    ).toEqual({ title: "x", size: 1, v: 3 });
  });
});
