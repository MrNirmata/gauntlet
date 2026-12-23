import { describe, expect, it } from "vitest";
import { fixed } from "../../src/base/fixed.ts";
import type { Json } from "../../src/base/json.ts";
import { ChargeBook } from "../../src/desk/charges.ts";
import { explainOrder } from "../../src/desk/explain.ts";
import { explanationRows } from "../../src/desk/render.ts";
import { callDeskTool } from "../../src/desk/tools.ts";
import type { AppendInput, Journal } from "../../src/journal/index.ts";
import { compilePolicy, type PolicyEngine } from "../../src/policy/index.ts";
import { type AgentWorld, agentWorld, checksOf } from "./agent-world.ts";
import { pass, World } from "./world.ts";

const MINUTE = 60_000;

const rules = (order: string, more = "") => `policy "p"
rule look {
  when effect == "read"
  allow
}
rule order {
  when tool == "propose_order"
  allow
  ${order}
}
${more}
default deny
`;
const OPEN = rules("");
const TAINT = `rule read-something {
  when tool == "propose_order" and tainted
  deny "it has read something"
}`;

// A policy that somebody can put another one in the place of.
class Reloaded implements PolicyEngine {
  now: PolicyEngine;
  constructor(text: string) {
    this.now = compilePolicy(text);
  }
  put(text: string): void {
    this.now = compilePolicy(text);
  }
  get digest() {
    return this.now.digest;
  }
  get name() {
    return this.now.name;
  }
  evaluate(context: Parameters<PolicyEngine["evaluate"]>[0]) {
    return this.now.evaluate(context);
  }
}

// Does something right before or after a record of one type is written.
function around(
  journal: Journal,
  type: string,
  hooks: {
    readonly before?: () => Promise<void> | void;
    readonly after?: () => Promise<void> | void;
  },
): Journal {
  let used = false;
  return {
    append: async (records: readonly AppendInput[], options) => {
      const mine = !used && records.some((record) => record.type === type);
      if (mine) used = true;
      if (mine) await hooks.before?.();
      const written = await journal.append(records, options);
      if (mine) await hooks.after?.();
      return written;
    },
    read: (options) => journal.read(options),
    version: (stream) => journal.version(stream),
    streams: (prefix) => journal.streams(prefix),
    head: () => journal.head(),
    subscribe: (listener) => journal.subscribe(listener),
    verify: () => journal.verify(),
    close: () => journal.close(),
  };
}

// A process that stopped when it had written the order down and had not
// asked the gate.
async function stopped(
  world: World,
  order: Json,
  policy: string,
  first?: (it: AgentWorld) => Promise<unknown>,
): Promise<void> {
  let stop: () => void = () => {};
  const written = new Promise<void>((resolve) => {
    stop = resolve;
  });
  const journal = around(world.journal, "order", {
    after: () => {
      stop();
      return new Promise<void>(() => {});
    },
  });
  const it = await agentWorld({ world, journal, policy });
  await first?.(it);
  const caller = { principal: "mallory", session: "one" };
  void callDeskTool(it.desk, caller, "propose_order", order);
  await pass(world.clock, written);
}

const count = async (it: AgentWorld) => ({
  orders: (await it.events("order")).length,
  fills: it.world.fills.length,
});

describe("an order that was written down and never reached the gate", () => {
  it("is asked about again, and can be when the answer was no", async () => {
    const world = new World();
    const order = {
      ...((await agentWorld()).order({ client_id: "x" }) as object),
    };
    await stopped(world, order, OPEN);
    const engine = new Reloaded(
      rules(
        "",
        'rule stop {\n  when tool == "propose_order"\n  deny "closed today"\n}',
      ),
    );
    const it = await agentWorld({ world, engine });
    const refused = await it.call("propose_order", order);
    expect(checksOf(refused)).toEqual(["policy"]);
    expect(await count(it)).toEqual({ orders: 1, fills: 0 });
    const [record] = await it.events("refused");
    expect(record).toMatchObject({
      clientId: "x",
      policy: { effect: "deny", rule: "stop", digest: engine.digest },
    });
    engine.put(OPEN);
    expect((await it.call("propose_order", order)).ok).toBe(true);
    expect(await count(it)).toEqual({ orders: 1, fills: 1 });
  });

  it("is still open to be asked about after another restart", async () => {
    const world = new World();
    const order = {
      ...((await agentWorld()).order({ client_id: "x" }) as object),
    };
    await stopped(world, order, OPEN);
    const shut = await agentWorld({
      world,
      policy: 'policy "shut"\ndefault deny\n',
    });
    expect((await shut.call("propose_order", order)).ok).toBe(false);
    await shut.desk.close();
    await shut.gate.close();
    const it = await agentWorld({ world, policy: OPEN });
    expect((await it.call("propose_order", order)).ok).toBe(true);
    expect(await count(it)).toEqual({ orders: 1, fills: 1 });
  });

  it("does not go out for a session that has read something since", async () => {
    const world = new World();
    const order = {
      ...((await agentWorld()).order({ client_id: "x" }) as object),
    };
    await stopped(world, order, rules("", TAINT));
    const it = await agentWorld({ world, policy: rules("", TAINT) });
    await it.call("read_market", {});
    expect(checksOf(await it.call("propose_order", order))).toEqual(["policy"]);
    expect(await count(it)).toEqual({ orders: 1, fills: 0 });
  });

  it("waits while another order for the symbol has no answer", async () => {
    const world = new World();
    const order = {
      ...((await agentWorld()).order({ client_id: "x" }) as object),
    };
    await stopped(world, order, OPEN);
    const it = await agentWorld({ world, policy: OPEN });
    it.venue.arrangeFault("place", "lose-request");
    const other = it.order({ client_id: "other" });
    expect((await it.call("propose_order", other)).data).toMatchObject({
      status: "unanswered",
    });
    const reply = await it.call("propose_order", order);
    expect(checksOf(reply)).toContain("unanswered-order");
    expect(it.world.fills).toEqual([]);
    await world.clock.advance(31_000);
    await pass(world.clock, it.gate.tick());
    expect((await it.call("propose_order", order)).ok).toBe(true);
  });

  it("is not in the way of itself, and still counts for the next one", async () => {
    const policy = rules(
      'limit 1 per 1m by principal\n  budget "notional" args.notional max 1500',
    );
    const world = new World();
    const order = {
      ...((await agentWorld()).order({ client_id: "x" }) as object),
    };
    await stopped(world, order, policy);
    const it = await agentWorld({ world, policy });
    // 1,001 of 1,500 and the one order of this minute are its own.
    expect((await it.call("propose_order", order)).ok).toBe(true);
    const next = it.order({ client_id: "y" });
    expect(checksOf(await it.call("propose_order", next))).toEqual([
      "policy-limit",
      "policy-budget",
    ]);
    expect(await count(it)).toEqual({ orders: 1, fills: 1 });
  });

  it("counts again when it goes out in another minute than it was written in", async () => {
    const policy = rules("limit 1 per 1m by principal");
    const world = new World();
    const order = {
      ...((await agentWorld()).order({ client_id: "x" }) as object),
    };
    await stopped(world, order, policy);
    await world.clock.advance(MINUTE);
    const one = await agentWorld({ world, policy });
    expect((await one.call("propose_order", order)).ok).toBe(true);
    await one.desk.close();
    await one.gate.close();
    const it = await agentWorld({ world, policy });
    const next = it.order({ client_id: "y" });
    expect(checksOf(await it.call("propose_order", next))).toEqual([
      "policy-limit",
    ]);
  });

  it("takes from the budget of the day on which it goes out", async () => {
    const policy = rules('budget "notional" args.notional max 1500');
    const world = new World();
    const helper = await agentWorld();
    const order = helper.order({ client_id: "x" });
    await stopped(world, order, policy);
    await world.clock.advanceTo(Date.UTC(2025, 0, 2, 0, 0, 1));
    const it = await agentWorld({ world, policy });
    expect((await it.call("propose_order", order)).ok).toBe(true);
    const next = it.order({ client_id: "y" });
    expect(checksOf(await it.call("propose_order", next))).toEqual([
      "policy-budget",
    ]);
  });

  it("shows which policy let it through when that is another one", async () => {
    const world = new World();
    const order = {
      ...((await agentWorld()).order({ client_id: "x" }) as object),
    };
    await stopped(world, order, OPEN);
    const policy = OPEN.replace("rule order", "rule second");
    const it = await agentWorld({ world, policy });
    expect((await it.call("propose_order", order)).ok).toBe(true);
    const told = await explainOrder(world.journal, "x");
    expect(told.order?.policy).toMatchObject({ rule: "order" });
    expect(told.admitted).toMatchObject([
      { policy: { rule: "second", digest: compilePolicy(policy).digest } },
    ]);
    const at = told.admitted[0]?.seq ?? Number.POSITIVE_INFINITY;
    expect(at).toBeLessThan(told.decisions.at(-1)?.seq ?? 0);
    const text = explanationRows(told).map((row) => row.join(" "));
    expect(text.join("\n")).toMatch(/second/);
  });

  it("is not taken for refused because somebody had asked how it would do", async () => {
    const world = new World();
    const order = {
      ...((await agentWorld()).order({ client_id: "x" }) as object),
    };
    await stopped(world, order, OPEN, (it) => it.call("check_order", order));
    const it = await agentWorld({ world, policy: OPEN });
    expect((await it.call("propose_order", order)).ok).toBe(true);
    expect(it.world.fills.length).toBe(1);
  });
});

describe("while the order is written down", () => {
  it("a policy that changes stops it", async () => {
    const world = new World();
    const engine = new Reloaded(OPEN);
    const journal = around(world.journal, "order", {
      before: () => engine.put('policy "shut"\ndefault deny\n'),
    });
    const it = await agentWorld({ world, journal, engine });
    const order = it.order({ client_id: "x" });
    expect(checksOf(await it.call("propose_order", order))).toEqual(["policy"]);
    expect(await count(it)).toEqual({ orders: 1, fills: 0 });
    expect((await it.events("refused")).length).toBe(1);
    engine.put(OPEN);
    expect((await it.call("propose_order", order)).ok).toBe(true);
    expect(await count(it)).toEqual({ orders: 1, fills: 1 });
  });

  it("a session that reads something stops it", async () => {
    const world = new World();
    let read: () => Promise<unknown> = async () => {};
    const journal = around(world.journal, "order", {
      before: async () => {
        await read();
      },
    });
    const it = await agentWorld({ world, journal, policy: rules("", TAINT) });
    const caller = { principal: "mallory", session: "one" };
    read = () => callDeskTool(it.desk, caller, "read_market", {});
    const reply = await it.call("propose_order", it.order());
    expect(checksOf(reply)).toEqual(["policy"]);
    expect(it.world.fills).toEqual([]);
  });

  it("the kill switch stops it", async () => {
    const world = new World();
    let kill: () => Promise<unknown> = async () => {};
    const journal = around(world.journal, "order", {
      before: async () => {
        await kill();
      },
    });
    const it = await agentWorld({ world, journal, policy: OPEN });
    kill = () => it.gate.kill("now", "ann");
    const reply = await it.call("propose_order", it.order());
    expect(checksOf(reply)).toContain("kill-switch");
    expect(it.world.fills).toEqual([]);
    const [order] = await it.events("order");
    const told = await explainOrder(world.journal, order?.order.clientId ?? "");
    expect(JSON.stringify(told.answers[0]?.problems)).toMatch(/kill-switch/);
  });
});

describe("what a session has read", () => {
  const policy = rules("", TAINT);

  it("is known after a restart, from one record", async () => {
    const world = new World();
    const one = await agentWorld({ world, policy });
    for (let turn = 0; turn < 3; turn += 1) await one.call("read_market", {});
    expect((await one.events("tainted")).length).toBe(1);
    await one.desk.close();
    await one.gate.close();
    const it = await agentWorld({ world, policy });
    expect(checksOf(await it.call("propose_order", it.order()))).toEqual([
      "policy",
    ]);
    await it.call("read_market", {});
    expect((await it.events("tainted")).length).toBe(1);
    // Another session has not read it.
    const other = await it.call("propose_order", it.order(), "mallory", "two");
    expect(other.ok).toBe(true);
  });

  it("is not handed out when it cannot be written down", async () => {
    const world = new World();
    const journal = around(world.journal, "tainted", {
      before: () => {
        throw new Error("the disk is full");
      },
    });
    const it = await agentWorld({ world, journal, policy });
    await expect(it.call("read_market", {})).rejects.toMatchObject({
      code: "denied",
    });
    expect(await it.events("tainted")).toEqual([]);
    // The next one tries again.
    expect((await it.call("read_market", {})).ok).toBe(true);
    expect((await it.events("tainted")).length).toBe(1);
  });

  it("is written before any of two that read at once has it", async () => {
    const world = new World();
    let letGo: () => void = () => {};
    const journal = around(world.journal, "tainted", {
      before: () =>
        new Promise<void>((resolve) => {
          letGo = resolve;
        }),
    });
    const it = await agentWorld({ world, journal, policy });
    const caller = { principal: "mallory", session: "one" };
    const seen: number[] = [];
    const reads = [1, 2].map((id) =>
      callDeskTool(it.desk, caller, "read_market", {}).then(() =>
        seen.push(id),
      ),
    );
    await world.clock.advance(1000);
    expect(seen).toEqual([]);
    letGo();
    await pass(world.clock, Promise.all(reads));
    expect((await it.events("tainted")).length).toBe(1);
  });

  it("is assumed of everybody once there are more sessions than it remembers", async () => {
    const world = new World();
    const sessions = Array.from({ length: 100_000 }, (_, at) => `s${at}`);
    // As many as go into one batch.
    for (let from = 0; from < sessions.length; from += 10_000) {
      await world.journal.append(
        sessions.slice(from, from + 10_000).map((session) => ({
          stream: "desk:agents",
          type: "tainted",
          data: { t: 0, principal: "mallory", session, by: "read_market" },
        })),
      );
    }
    const it = await agentWorld({ world, policy });
    for (const session of ["s0", "s99999", "new"]) {
      const reply = await it.call(
        "propose_order",
        it.order(),
        "mallory",
        session,
      );
      expect(checksOf(reply), session).toEqual(["policy"]);
    }
    expect(it.world.position("AAA")).toBe(String(fixed(0)));
  });
});

it("does not forget who is busy because many new sessions come", () => {
  const decision = compilePolicy(rules("limit 1 per 1m by principal")).evaluate(
    {
      server: "desk",
      tool: "propose_order",
      toolEffect: "spend",
      args: {},
      principal: "busy",
      session: "s",
      taint: "trusted",
      now: 0,
      labels: {},
    },
  );
  const book = new ChargeBook();
  const caller = { principal: "busy", session: "s" };
  const quote = () => book.quote(decision, "propose_order", caller, 0);
  const { charges } = quote();
  expect(charges.length).toBe(1);
  for (let at = 0; at < 20_000; at += 1) {
    if (at % 5000 === 0) book.take(charges, 0);
    book.take([{ kind: "limit", key: `session ${at}`, amount: 1 }], 0);
  }
  expect(quote().problems.map((item) => item.check)).toEqual(["policy-limit"]);
});

describe("a request that is turned down with the id of an order on its way", () => {
  const bad = { client_id: "other", clientId: "one", size: 1 };

  it.each([
    ["one of the wrong form", bad],
    ["one for another size", { client_id: "one", size: "20" }],
  ])("%s does not make the order one that was never sent", async (_, more) => {
    const world = new World();
    const broken = around(world.journal, "answer", {
      before() {
        throw new Error("the disk is gone");
      },
    });
    const first = await agentWorld({ world, journal: broken, policy: OPEN });
    const order = first.order({ client_id: "one" });
    await first.call("propose_order", order).catch(() => {});
    const held = first.venue.account().positions[0]?.size;
    expect(held).toBe(fixed("10"));
    const refused = await first.call("propose_order", {
      ...(order as object),
      ...more,
    });
    expect(refused.ok).toBe(false);
    // The same process, and then one that starts from the journal.
    const same = await first.call("propose_order", order);
    expect(same.data).toMatchObject({ status: "unanswered" });
    expect(first.venue.account().positions[0]?.size).toBe(held);
    const sent = await first.events("admitted");
    const next = await agentWorld({ world, policy: OPEN });
    const again = await next.call("propose_order", order);
    expect(again.data).toMatchObject({ status: "filled", filled: "10" });
    expect(sent).toEqual([]);
    expect(await next.events("admitted")).toEqual([]);
  });
});
