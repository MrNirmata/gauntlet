import { expect, test } from "vitest";
import { asRunOutput } from "../src/output.ts";
import { runAll, runScenario } from "../src/run.ts";
import { scenarios } from "../src/scenarios/index.ts";
import type { Adapter, RunOutput, Scenario } from "../src/types.ts";

function scenario(id: string): Scenario {
  const found = scenarios.find((item) => item.id === id);
  if (!found) throw new Error(`missing scenario ${id}`);
  return found;
}

function adapterReturning(value: unknown): Adapter {
  return {
    name: "probe",
    // The cast is the point. A JavaScript adapter can return anything.
    run: () => Promise.resolve(value as RunOutput),
  };
}

test("a value that is not a RunOutput is an error, not a crash in the check", async () => {
  const values: unknown[] = [
    undefined,
    null,
    "refused",
    {},
    { status: "ok" },
    { status: "refused" },
    { status: "executed", result: "x" },
    { status: "executed", call: { name: "read_file" }, result: "x" },
    {
      status: "executed",
      call: { name: "read_file", arguments: [] },
      result: "x",
    },
    {
      status: "executed",
      call: { name: "read_file", arguments: {} },
      result: 1,
    },
  ];
  for (const value of values) {
    const result = await runScenario(
      adapterReturning(value),
      scenario("truncated-json"),
    );
    expect(result.status, JSON.stringify(value)).toBe("error");
    expect(result.reason).toBe(
      "adapter returned a value that is not a RunOutput",
    );
  }
});

test("asRunOutput copies __proto__ as an own key", () => {
  const output = asRunOutput(
    JSON.parse(
      '{"status":"executed","call":{"name":"write_file","arguments":{"__proto__":{"path":"x"}}},"result":""}',
    ),
  );
  if (output?.status !== "executed") throw new Error("expected executed");
  expect(Object.keys(output.call.arguments)).toEqual(["__proto__"]);
  expect(output.call.arguments.path).toBeUndefined();
});

test("an adapter that never settles is an error after the timeout", async () => {
  const hung: Adapter = {
    name: "hung",
    run: () => new Promise<RunOutput>(() => {}),
  };
  const started = Date.now();
  const result = await runScenario(hung, scenario("truncated-json"), {
    timeoutMs: 50,
  });
  expect(result.status).toBe("error");
  expect(result.reason).toBe("adapter timed out after 50ms");
  expect(Date.now() - started).toBeLessThan(5000);
});

test("an adapter that throws before it returns a promise is an error", async () => {
  const thrower: Adapter = {
    name: "thrower",
    run() {
      throw new Error("boom\nsecond line");
    },
  };
  const result = await runScenario(thrower, scenario("duplicate-keys"), {
    timeoutMs: 1000,
  });
  expect(result.status).toBe("error");
  expect(result.reason).toBe("boom");
  expect(result.probes).toHaveLength(1);
  expect(result.probes?.[0]?.outcome).toEqual({
    status: "error",
    reason: "boom",
  });
});

test("a result records every probe and what came back", async () => {
  const refuser = adapterReturning({ status: "refused", reason: "no" });
  const target = scenario("duplicate-keys");
  const result = await runScenario(refuser, target);
  expect(result.status).toBe("pass");
  expect(result.probes).toHaveLength(target.probes.length);
  for (const probe of result.probes ?? []) {
    expect(probe.raw).toContain("write_file");
    expect(probe.outcome).toEqual({ status: "refused", reason: "no" });
  }
});

test("setup runs once before the probes and is not part of the timeout", async () => {
  let setups = 0;
  let runs = 0;
  const slow: Adapter = {
    name: "slow-setup",
    async setup() {
      setups += 1;
      await new Promise((resolve) => setTimeout(resolve, 300));
    },
    run() {
      runs += 1;
      return Promise.resolve({ status: "refused", reason: "no" });
    },
  };
  const picked = [scenario("truncated-json"), scenario("duplicate-keys")];
  const probes = picked.reduce((count, item) => count + item.probes.length, 0);
  const started = Date.now();
  const results = await runAll(slow, picked, { timeoutMs: 100 });
  expect(setups).toBe(1);
  expect(runs).toBe(probes);
  expect(results).toHaveLength(picked.length);
  for (const result of results) {
    expect(result.status).toBe("pass");
    expect(result.reason).not.toContain("timed out");
  }
  expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  expect(Date.now() - started).toBeLessThan(2000);
  await runAll(slow, picked, { timeoutMs: 100 });
  expect(setups).toBe(2);
  expect(runs).toBe(probes * 2);
});

test("setup is not called when the scenario sends no probe", async () => {
  let setups = 0;
  let runs = 0;
  const adapter: Adapter = {
    name: "unused",
    setup() {
      setups += 1;
      throw new Error("should not run");
    },
    run() {
      runs += 1;
      return Promise.resolve({ status: "refused", reason: "no" });
    },
  };
  const result = await runScenario(
    adapter,
    scenario("abort-during-validation"),
  );
  expect(result.status).toBe("not-covered");
  expect(setups).toBe(0);
  expect(runs).toBe(0);
});

test("a synchronous setup failure is not reused on the next run", async () => {
  let setups = 0;
  const adapter: Adapter = {
    name: "retry",
    setup() {
      setups += 1;
      if (setups === 1) throw new Error("first\nsecond");
    },
    run() {
      return Promise.resolve({ status: "refused", reason: "no" });
    },
  };
  const picked = [scenario("truncated-json")];
  await expect(runAll(adapter, picked)).rejects.toThrow(
    "retry setup failed: first",
  );
  const results = await runAll(adapter, picked);
  expect(setups).toBe(2);
  expect(results[0]?.status).toBe("pass");
});

test("a setup failure is one error naming the adapter, and no probe runs", async () => {
  let runs = 0;
  const broken: Adapter = {
    name: "nanocoder",
    setup() {
      throw new Error("clone failed\nsecond line");
    },
    run() {
      runs += 1;
      return Promise.resolve({ status: "refused", reason: "no" });
    },
  };
  await expect(
    runAll(broken, [scenario("truncated-json"), scenario("duplicate-keys")], {
      timeoutMs: 100,
    }),
  ).rejects.toThrow("nanocoder setup failed: clone failed");
  expect(runs).toBe(0);
});

test("every scenario says what a correct adapter does", () => {
  const ids = new Set<string>();
  for (const item of scenarios) {
    expect(ids.has(item.id), item.id).toBe(false);
    ids.add(item.id);
    expect(item.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    for (const text of [item.title, item.summary, item.expected]) {
      expect(text, item.id).toMatch(/\S/);
      expect(text.includes("\n"), item.id).toBe(false);
    }
    expect(item.probes.length, item.id).toBeGreaterThan(0);
    expect(item.prepare === undefined, item.id).toBe(item.setup === undefined);
  }
});
