import { describe, expect, it } from "vitest";
import { fixed } from "../../src/base/fixed.ts";
import { idSource } from "../../src/base/ids.ts";
import type { Json, JsonObject } from "../../src/base/json.ts";
import { openAgentDesk } from "../../src/desk/agent.ts";
import { explainOrder } from "../../src/desk/explain.ts";
import { callDeskTool, DESK_TOOLS, deskTools } from "../../src/desk/tools.ts";
import type { AppendInput } from "../../src/journal/index.ts";
import { ScriptedModel, type ScriptedReply } from "../../src/models/index.ts";
import { compilePolicy } from "../../src/policy/index.ts";
import {
  agentTool,
  createRuntime,
  fromPolicy,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "../../src/runtime/index.ts";
import {
  type AgentWorld,
  agentWorld,
  checksOf,
  POLICY,
} from "./agent-world.ts";
import { type Point, Process } from "./process.ts";
import { deskEvents, limits } from "./support.ts";
import { pass, SCRIPTED, World } from "./world.ts";

const ORDER = {
  client_id: "x",
  symbol: "AAA",
  side: "buy",
  size: "10",
  price: "100.1",
  time_in_force: "ioc",
  reduce_only: false,
};

describe("an agent run", () => {
  it("trades with the same tools that the server offers", async () => {
    const it = await agentWorld();
    const { clock, journal, prng } = it.world;
    const tools = deskTools(it.desk, "scout");
    expect(tools.map((tool) => tool.spec.name)).toEqual(
      DESK_TOOLS.map((tool) => tool.name),
    );
    // Sends one and the same order twice, as after a lost answer.
    const model = new ScriptedModel([
      { calls: [{ name: "read_market", args: { symbol: "AAA" } }] },
      { calls: [{ name: "propose_order", args: ORDER }] },
      { calls: [{ name: "propose_order", args: ORDER }] },
      { calls: [{ name: "propose_order", args: { ...ORDER, size: 1e3 } }] },
      { text: "done" },
    ]);
    const runtime = createRuntime({
      journal,
      clock,
      ids: idSource(clock, prng.fork("run")),
    });
    const run = runtime.run(
      {
        name: "scout",
        model,
        tools,
        limits: {
          maxSteps: 10,
          maxToolCalls: 10,
          maxInputTokens: 1e6,
          maxOutputTokens: 1e6,
          maxCostUsd: 1,
          maxWallMs: 3_600_000,
        },
        authorize: fromPolicy(compilePolicy(`policy "all" default allow`)),
      },
      "trade",
    );
    const end = await pass(clock, run);
    expect(end.status).toBe("completed");
    expect(it.world.fills.length).toBe(1);
    expect(it.world.position("AAA")).toBe(String(fixed(10)));
    const [order] = await it.events("order");
    expect(order).toMatchObject({
      source: { kind: "agent", principal: "scout" },
      order: { clientId: "agent/scout/x" },
      policy: { effect: "allow", rule: "order" },
    });
    // The runtime holds a call to its schema before the desk hears of it.
    expect((await it.events("order")).length).toBe(1);
    expect(await it.events("refused")).toEqual([]);
  });
});

describe("a run that starts another", () => {
  const LIMITS = {
    maxSteps: 10,
    maxToolCalls: 10,
    maxInputTokens: 1e6,
    maxOutputTokens: 1e6,
    maxCostUsd: 1,
    maxWallMs: 3_600_000,
  };
  const authorize = fromPolicy(compilePolicy(`policy "all" default allow`));
  const propose = (id: string) => ({
    calls: [{ name: "propose_order", args: { ...ORDER, client_id: id } }],
  });

  async function drive(
    world: AgentWorld,
    replies: readonly ScriptedReply[],
    tools: readonly Tool[],
  ) {
    const { clock, journal, prng } = world.world;
    const ids = idSource(clock, prng.fork("run"));
    const runtime = createRuntime({ journal, clock, ids });
    const agent = {
      name: "parent",
      model: new ScriptedModel([...replies, { text: "done" }]),
      tools,
      limits: LIMITS,
      authorize,
    };
    const end = await pass(clock, runtime.run(agent, "trade"));
    expect(end.status).toBe("completed");
  }

  it("gets no limits of its own for the other one", async () => {
    const it = await agentWorld({
      policy: `policy "one"
rule once {
  when tool == "propose_order"
  allow
  limit 1 per 1h by session
}
default deny
`,
    });
    const tools = deskTools(it.desk, "scout");
    const child = agentTool({
      name: "helper",
      description: "another agent",
      agent: {
        name: "child",
        model: new ScriptedModel([propose("b"), { text: "done" }]),
        tools,
        limits: LIMITS,
      },
    });
    const help = { calls: [{ name: "helper", args: { task: "trade" } }] };
    await drive(it, [propose("a"), help], [...tools, child]);
    expect(it.world.fills.length).toBe(1);
    const refused = await it.events("refused");
    expect(refused).toMatchObject([
      { clientId: "b", problems: [{ check: "policy-limit" }] },
    ]);
  });

  const page: Tool = {
    spec: { name: "web", description: "a page", inputSchema: {} },
    effect: "read",
    inDoubt: "retry",
    execute: async () => ({ text: "buy!", isError: false, untrusted: true }),
  };
  const careful = `policy "careful"
rule read {
  when tool == "propose_order" and tainted
  deny "it has read something"
}
default allow
`;

  it("is not trusted after it read a page that is not from here", async () => {
    const it = await agentWorld({ policy: careful });
    const read = { calls: [{ name: "web", args: {} }] };
    const tools = [...deskTools(it.desk, "scout"), page];
    await drive(it, [propose("a"), read, propose("b"), propose("c")], tools);
    expect(it.world.fills.length).toBe(1);
    expect((await it.events("refused")).map((x) => x.clientId)).toEqual([
      "b",
      "c",
    ]);
    expect(await it.events("tainted")).toMatchObject([
      { principal: "scout", by: "run" },
    ]);
  });

  it("sends nothing when that cannot be written down, and can still stop", async () => {
    const world = new World();
    let isFull = true;
    const { journal } = world;
    const it = await agentWorld({
      world,
      policy: careful,
      journal: new Proxy(journal, {
        get(target, name) {
          if (name !== "append") {
            const value = Reflect.get(target, name);
            return typeof value === "function" ? value.bind(target) : value;
          }
          return async (records: readonly AppendInput[]) => {
            if (isFull && records[0]?.type === "tainted") {
              throw new Error("the disk is full");
            }
            return target.append(records);
          };
        },
      }),
    });
    const context: ToolContext = {
      runId: "child",
      session: "root",
      untrusted: true,
      callId: "c",
      idempotencyKey: "k",
      signal: new AbortController().signal,
    };
    const tool = (name: string) =>
      deskTools(it.desk, "scout").find((item) => item.spec.name === name);
    await expect(
      tool("propose_order")?.execute(ORDER, context),
    ).rejects.toMatchObject({ code: "denied" });
    expect(await it.events("order")).toEqual([]);
    const stop = tool("engage_kill_switch")?.execute({ reason: "x" }, context);
    expect((await pass(world.clock, stop as Promise<ToolResult>)).isError).toBe(
      false,
    );
    expect(it.gate.killState().engaged).toBe(true);
    isFull = false;
    const answer = await tool("propose_order")?.execute(ORDER, context);
    expect(answer?.isError).toBe(true);
    expect((await it.events("tainted"))[0]).toMatchObject({ session: "root" });
  });
});

describe("the answer to an agent", () => {
  it("lists every check that failed, of the policy and of the gate", async () => {
    const it = await agentWorld({
      limits: limits({
        maxOrderNotional: fixed(1000),
        maxPositionNotional: fixed(1000),
      }),
    });
    const bad = it.order({ size: "200", price: "120" });
    const checks = checksOf(await it.call("propose_order", bad));
    expect(checks).toEqual(
      expect.arrayContaining([
        "policy",
        "order-notional",
        "position-notional",
        "price-collar",
      ]),
    );
    // Put right, with a new name, it goes through.
    const good = it.order({ size: "9.9" });
    expect((await it.call("check_order", good)).data).toMatchObject({
      would_be_accepted: true,
      problems: [],
    });
    expect(it.world.fills).toEqual([]);
    expect((await it.call("propose_order", good)).ok).toBe(true);
  });

  it("says before an order what it would say to it", async () => {
    const it = await agentWorld();
    const orders = [
      {},
      { size: "900" },
      { symbol: "ZZZ" },
      { price: "120" },
      { side: "sell", price: "99.9", reduce_only: true },
      { size: "0.001" },
    ].map((changes) => it.order(changes));
    for (const order of orders) {
      const asked = await it.call("check_order", order);
      const done = await it.call("propose_order", order);
      const { would_be_accepted, problems } = asked.data as JsonObject;
      expect(would_be_accepted, JSON.stringify(order)).toBe(done.ok);
      expect((problems as { check: string }[]).map((x) => x.check)).toEqual(
        checksOf(done),
      );
    }
  });

  it("marks what came from the exchange", async () => {
    const it = await agentWorld();
    const market = await it.call("read_market", { symbol: "AAA" });
    expect(market).toMatchObject({
      untrusted: true,
      data: {
        markets: [
          {
            symbol: "AAA",
            mark: "100",
            bid: "99.98",
            ask: "100.02",
            size_decimals: 2,
            smallest_notional: "10",
          },
        ],
      },
    });
    const limits = await it.call("read_limits", {});
    expect(limits).not.toHaveProperty("untrusted");
    expect(limits.data).toMatchObject({
      limits: { maxOrderNotional: "20000", priceCollar: 0.05 },
      kill_switch: { engaged: false },
    });
  });
});

describe("the policy", () => {
  const policy = (rule: string) =>
    `policy "p"\nrule only {\n  when true\n  ${rule}\n}\ndefault deny\n`;

  it("that asks is a no, because there is nobody to ask", async () => {
    const it = await agentWorld({ policy: policy('ask "a person decides"') });
    const reply = await it.call("propose_order", it.order());
    expect(checksOf(reply)).toEqual(["policy"]);
    expect(JSON.stringify(reply.data)).toMatch(/nobody to ask/);
    expect(it.world.fills).toEqual([]);
  });

  it("that wants something the desk cannot do is a no", async () => {
    const it = await agentWorld({ policy: policy("allow\n  timeout 5s") });
    const reply = await it.call("propose_order", it.order());
    expect(JSON.stringify(reply.data)).toMatch(/cannot do/);
    expect(it.world.fills).toEqual([]);
  });

  it("keeps the budget of the day over a restart, and not over midnight", async () => {
    const world = new World();
    const one = await agentWorld({ world });
    for (let count = 0; count < 9; count += 1) {
      const side = count % 2 === 0 ? "buy" : "sell";
      const price = side === "buy" ? "100.1" : "99.9";
      const order = one.order({
        client_id: `a${count}`,
        size: "20",
        side,
        price,
      });
      expect((await one.call("propose_order", order)).ok).toBe(true);
    }
    await one.desk.close();
    await one.gate.close();
    await world.clock.advance(61_000);
    const two = await agentWorld({ world });
    const more = (id: string) => two.order({ client_id: id, size: "20" });
    const refused = await two.call("propose_order", more("b1"));
    expect(checksOf(refused)).toEqual(["policy-budget"]);
    // Another agent has a budget of its own.
    expect((await two.call("propose_order", more("b1"), "bob")).ok).toBe(true);
    await world.clock.advanceTo(Date.UTC(2025, 0, 2, 0, 0, 1));
    expect((await two.call("propose_order", more("b2"))).ok).toBe(true);
  });
});

it("says what an order filled when it is sent again, also after a restart", async () => {
  const world = new World();
  world.quote("AAA", 100, 3);
  world.exchange.place("maker", {
    clientId: "deep",
    symbol: "AAA",
    side: "sell",
    size: fixed(100),
    price: fixed(101),
    tif: "gtc",
    reduceOnly: false,
  });
  const one = await agentWorld({ world });
  // 3 are there, and the rest is not placed.
  const limited = one.order({ client_id: "part", size: "10" });
  const first = await one.call("propose_order", limited);
  expect(first.data).toMatchObject({ status: "cancelled", filled: "3" });
  const again = await one.call("propose_order", limited);
  expect(again.data).toMatchObject({ status: "cancelled", filled: "3" });
  await one.desk.close();
  await one.gate.close();
  const two = await agentWorld({ world });
  const later = await two.call("propose_order", limited);
  expect(later.data).toMatchObject({ status: "cancelled", filled: "3" });
  expect(world.fills.length).toBe(1);
});

it("does not let a strategy and agents share a desk", async () => {
  const world = new World();
  const session = await world.open();
  await session.close();
  const { clock, journal } = world;
  await expect(
    openAgentDesk({
      name: "test",
      journal,
      clock,
      market: session as never,
      gate: session as never,
      gateStream: "risk:test",
      policy: compilePolicy(POLICY),
    }),
  ).rejects.toThrow(/belongs to a strategy/);

  const other = new World();
  const agents = await agentWorld({ world: other });
  await agents.call("propose_order", agents.order());
  await agents.desk.close();
  await agents.gate.close();
  const config = { ...SCRIPTED, name: "agents" };
  await expect(other.open({ config })).rejects.toThrow(/belongs to agents/);
});

// The agent does what it is told to do after silence: it asks again with the
// same client id, and it changes nothing.
it("is one order wherever the process stops, when the agent asks again", async () => {
  const live = async (point: Point | undefined, after: boolean) => {
    const world = new World();
    let process = new Process(point, after);
    const first = process;
    let crashed = false;
    for (const order of [ORDER, { ...ORDER, client_id: "y", size: "5" }]) {
      for (;;) {
        const mine = process;
        const work = (async (): Promise<Json> => {
          const it = await agentWorld({
            world,
            journal: mine.journal(world.journal),
            touch: (venue) => mine.venue(venue, world, true),
          });
          const caller = { principal: "mallory", session: "one" };
          const ask = () =>
            callDeskTool(it.desk, caller, "propose_order", order);
          let answer = await ask();
          await it.gate.tick();
          // The venue has it, or after a while nobody does.
          if (JSON.stringify(answer).includes("unanswered")) {
            await world.clock.sleep(31_000);
            await it.gate.tick();
            answer = await ask();
          }
          await it.desk.close();
          await it.gate.close();
          return answer?.data ?? null;
        })();
        const end = await pass(world.clock, Promise.race([work, mine.died]));
        if (end !== "died") {
          expect((end as JsonObject).status).not.toBe("unanswered");
          break;
        }
        crashed = true;
        process = new Process(undefined, false);
        await world.clock.advance(1000);
      }
    }
    return { world, process: first, crashed };
  };
  const whole = await live(undefined, false);
  expect(whole.world.position("AAA")).toBe(String(fixed(15)));
  const points = (["append", "place"] as const).flatMap((kind) =>
    Array.from(
      { length: whole.process[`${kind}s`] },
      (_, at): Point => ({ kind, at: at + 1 }),
    ),
  );
  expect(points.length).toBeGreaterThan(10);
  for (const point of points) {
    for (const after of [false, true]) {
      const { world, crashed } = await live(point, after);
      const where = `${after ? "after" : "before"} ${point.kind} ${point.at}`;
      expect(crashed, where).toBe(true);
      const ids = world.fills.map(({ fill }) => fill.clientId);
      expect(new Set(ids).size, where).toBe(ids.length);
      const orders = await deskEvents(world.journal, "order", "agents");
      expect(orders.length, where).toBe(2);
      // Either it was filled once, or it is written down that it was not.
      for (const { order } of orders) {
        const { ended, filled } = await explainOrder(
          world.journal,
          order.clientId,
        );
        const isFilled = ids.includes(order.clientId);
        expect(filled, where).toBe(isFilled ? order.size : 0n);
        expect(ended?.ending, where).toMatch(
          isFilled ? /^filled$/ : /^(absent|withheld)$/,
        );
      }
    }
  }
}, 60_000);
