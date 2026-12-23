import { describe, expect, it } from "vitest";
import { fixed } from "../../src/base/fixed.ts";
import { readLedger } from "../../src/desk/attribution.ts";
import { BarHistory } from "../../src/desk/history.ts";
import {
  openSession,
  requirePaper,
  type Session,
} from "../../src/desk/session.ts";
import { memoryJournal } from "../../src/journal/index.ts";
import { HOUR_MS } from "../../src/market/index.ts";
import { PaperVenue, SimVenue } from "../../src/venue/index.ts";
import { COSTS, deskConfig, deskEvents, limits } from "./support.ts";
import { flat, learn, pass, SCRIPTED, scripted, World } from "./world.ts";

// Bar 4 is the last one of the history when a world starts.
const SECOND = 1000;

async function steps(world: World, session: Session, count = 6): Promise<void> {
  for (let step = 0; step < count; step += 1) {
    await pass(world.clock, session.step());
    await world.clock.advance(SECOND);
  }
}

describe("a stale book", () => {
  it("holds back the decision until the quotes are fresh", async () => {
    const world = new World();
    const old = { value: false };
    const session = await world.open({
      source: scripted({ 4: { AAA: 0.1 } }),
      touch: (venue) => {
        const book = venue.book.bind(venue);
        venue.book = (symbol) => {
          const now = book(symbol);
          return now && old.value ? { ...now, t: now.t - 6000 } : now;
        };
      },
    });
    old.value = true;
    await steps(world, session, 20);
    expect(await deskEvents(world.journal, "bar")).toEqual([]);
    expect(world.fills).toEqual([]);
    old.value = false;
    await steps(world, session);
    expect((await deskEvents(world.journal, "bar")).length).toBe(1);
    expect(world.fills.length).toBeGreaterThan(0);
  });

  it("stops the orders of a decision that is already made", async () => {
    const world = new World();
    const old = { value: false };
    const session = await world.open({
      source: scripted({ 4: { AAA: 0.1 } }),
      limits: limits({ maxOrderNotional: fixed(1000) }),
      touch: (venue) => {
        const book = venue.book.bind(venue);
        venue.book = (symbol) => {
          const now = book(symbol);
          return now && old.value ? { ...now, t: now.t - 6000 } : now;
        };
      },
    });
    await steps(world, session, 3);
    const before = world.fills.length;
    expect(before).toBeGreaterThan(0);
    old.value = true;
    await steps(world, session, 10);
    expect(world.fills.length).toBe(before);
    const orders = await deskEvents(world.journal, "order");
    expect(orders.length).toBe(before);
  });

  it("makes a decision too old to follow", async () => {
    const world = new World();
    const old = { value: true };
    const session = await world.open({
      source: scripted({ 4: { AAA: 0.1 } }),
      touch: (venue) => {
        const book = venue.book.bind(venue);
        venue.book = (symbol) => {
          const now = book(symbol);
          return now && old.value ? { ...now, t: now.t - 6000 } : now;
        };
      },
    });
    await steps(world, session, 2);
    await world.clock.advance(31 * 60 * SECOND);
    old.value = false;
    await steps(world, session, 5);
    const [bar] = await deskEvents(world.journal, "bar");
    expect(bar).toMatchObject({ action: "skipped", goals: {} });
    expect(bar?.reason).toMatch(/1800000 is allowed/);
    expect(world.fills).toEqual([]);
  });
});

describe("bars that were missed", () => {
  it("are not acted on, and only the last one is", async () => {
    const world = new World();
    const history = new BarHistory(flat(0));
    const session = await world.open({
      history,
      source: scripted({
        4: { AAA: 0.1 },
        5: { AAA: -0.1, BBB: 0.1 },
        6: { AAA: -0.1, BBB: -0.1 },
        7: { AAA: 0.05 },
      }),
    });
    await steps(world, session);
    expect(world.position("AAA")).toBe(String(fixed("100")));
    // The feed is gone for three hours, and then all three bars come at once.
    await world.nextHour(history, false);
    await world.nextHour(history, false);
    await world.nextHour(history);
    await steps(world, session);
    const bars = await deskEvents(world.journal, "bar");
    expect(bars.map(({ index, missed }) => [index, missed])).toEqual([
      [4, 0],
      [7, 2],
    ]);
    expect(world.fills.every(({ fill }) => fill.symbol === "AAA")).toBe(true);
    const [outcome] = await deskEvents(world.journal, "outcome");
    expect(outcome?.counted).toBe(false);
  });

  it("are passed over when the last one is old as well", async () => {
    const world = new World();
    const history = new BarHistory(flat(0));
    const session = await world.open({
      history,
      source: scripted({ 5: { AAA: 0.1 } }),
    });
    await steps(world, session);
    await world.nextHour(history, false);
    await world.clock.advance(40 * 60 * SECOND);
    // The bar closed 40 minutes ago and is heard of now.
    learn(history, 1);
    await steps(world, session);
    const bar = (await deskEvents(world.journal, "bar")).at(-1);
    expect(bar).toMatchObject({ index: 5, action: "skipped" });
    expect(bar?.targets).toEqual({ AAA: 0.1 });
    expect(world.fills).toEqual([]);
  });
});

describe("an order without an answer", () => {
  it("blocks its symbol until the gate has settled it", async () => {
    const world = new World();
    let sent = 0;
    const session = await world.open({
      source: scripted({ 4: { AAA: 0.1, BBB: 0.1 } }),
      limits: limits({ maxOrderNotional: fixed(4000) }),
      touch: (venue) => {
        const place = venue.place.bind(venue);
        venue.place = (request) => {
          if (request.symbol === "AAA") sent += 1;
          return place(request);
        };
        venue.arrangeFault("place", "lose-request");
      },
    });
    await pass(world.clock, session.step());
    expect(sent).toBe(1);
    const waits = session.desk.status().unanswered;
    expect(waits).toEqual([`test/${Date.UTC(2025, 0, 1, 12)}/AAA/1`]);
    // The other symbol goes on.
    await steps(world, session, 10);
    expect(sent).toBe(1);
    expect(world.position("BBB")).not.toBe("0");
    await world.clock.advance(31 * SECOND);
    await steps(world, session, 10);
    expect(session.desk.status().unanswered).toEqual([]);
    expect(sent).toBeGreaterThan(1);
    expect(world.position("AAA")).toBe(String(fixed(100)));
    const answers = await deskEvents(world.journal, "answer");
    const [first, second] = answers.filter((x) => x.clientId === waits[0]);
    expect(first).toMatchObject({ approved: true });
    expect(first?.status).toBeUndefined();
    expect(second).toMatchObject({ note: "the gate found out later" });
  });

  it("still adds up", async () => {
    const world = new World();
    const session = await world.open({
      source: scripted({ 4: { AAA: 0.1, BBB: -0.1 } }),
      touch: (venue) => venue.arrangeFault("place", "lose-response"),
    });
    await steps(world, session, 10);
    // The gate writes down the equity once a minute.
    await world.clock.advance(61 * SECOND);
    await steps(world, session, 1);
    await session.close();
    const { result } = await readLedger(world.journal, "risk:test");
    expect(result?.unexplained).toBe(0n);
    expect(result?.fills).toBe(world.fills.length);
  });
});

it("finishes what it gives up before it takes on anything", async () => {
  const world = new World();
  const history = new BarHistory(flat(0));
  const session = await world.open({
    history,
    source: scripted({ 4: { BBB: 0.1 }, 5: { AAA: 0.1 } }),
  });
  await steps(world, session);
  expect(Number(world.position("BBB"))).toBeGreaterThan(0);
  await world.nextHour(history);
  world.quote("AAA", 100);
  // So thin that it takes several orders to get out.
  world.quote("BBB", 50, 100);
  for (let turn = 0; turn < 30; turn += 1) {
    await steps(world, session, 1);
    world.quote("BBB", 50, 100);
  }
  const orders = await deskEvents(world.journal, "order");
  const second = orders
    .filter((event) => event.t >= world.clock.now() - HOUR_MS / 2)
    .map((event) => event.order.symbol);
  expect(world.position("BBB")).toBe("0");
  expect(second.indexOf("AAA")).toBeGreaterThan(1);
  expect(second.lastIndexOf("BBB")).toBeLessThan(second.indexOf("AAA"));
});

describe("the kill switch", () => {
  it("takes the stage down, and a release does not bring it back", async () => {
    const world = new World();
    const history = new BarHistory(flat(0));
    const session = await world.open({
      history,
      source: scripted({ 4: { AAA: 0.1 }, 5: { AAA: -0.1 } }),
    });
    await steps(world, session);
    const held = world.position("AAA");
    await session.gate.kill("something is off", "ann");
    await steps(world, session, 3);
    expect(session.desk.stage).toBe("shadow");
    const stages = await deskEvents(world.journal, "stage");
    expect(stages.length).toBe(2);
    expect(stages[1]).toMatchObject({
      cause: "kill-switch",
      by: "desk",
      reason: "the kill switch is engaged: something is off",
    });
    await session.gate.release("bob");
    await world.nextHour(history);
    await steps(world, session);
    expect(session.desk.stage).toBe("shadow");
    // The position is left to a person.
    expect(world.position("AAA")).toBe(held);
    const answers = await deskEvents(world.journal, "answer");
    expect(answers.at(-1)?.shadow).toBeDefined();
  });

  it("does not let the hours it is engaged count as time in shadow", async () => {
    const world = new World();
    const history = new BarHistory(flat(0));
    const source = scripted(
      Object.fromEntries(
        Array.from({ length: 12 }, (_, at) => [4 + at, { AAA: 0.1 }]),
      ),
    );
    const session = await world.open({ history, source, stage: "shadow" });
    await steps(world, session);
    await session.gate.kill("something is off", "ann");
    for (let hour = 0; hour < 5; hour += 1) {
      await world.nextHour(history);
      world.quote("AAA", 100);
      await steps(world, session);
    }
    const counted = async () =>
      (await deskEvents(world.journal, "outcome")).filter((x) => x.counted);
    expect(await counted()).toEqual([]);
    const bars = await deskEvents(world.journal, "bar");
    expect(bars.map((bar) => bar.action)).toEqual([
      "shadow",
      ...Array.from({ length: 5 }, () => "skipped"),
    ]);
    expect(bars.at(-1)).toMatchObject({
      reason: "the kill switch is engaged",
      goals: {},
    });
    await session.gate.release("bob");
    for (let hour = 0; hour < 2; hour += 1) {
      await world.nextHour(history);
      world.quote("AAA", 100);
      await steps(world, session);
    }
    expect((await counted()).length).toBe(1);
  });
});

describe("shadow", () => {
  it("asks the gate and sends nothing", async () => {
    const world = new World();
    let placed = 0;
    const session = await world.open({
      stage: "shadow",
      source: scripted({ 4: { AAA: 0.1, BBB: -0.05 } }),
      touch: (venue) => {
        venue.place = () => {
          placed += 1;
          throw new Error("nobody sends anything in shadow");
        };
      },
    });
    await steps(world, session, 10);
    expect(placed).toBe(0);
    const answers = await deskEvents(world.journal, "answer");
    const size = answers.reduce(
      (sum, item) => sum + (item.shadow?.size ?? 0n),
      0n,
    );
    // 10,000 at 100, and 5,000 at 50.
    expect(size).toBe(fixed(200));
    // What a taker would have paid. The offer is at 100.02.
    expect(answers[0]?.shadow).toMatchObject({
      size: fixed(100),
      notional: fixed("10002"),
      fee: fixed("4.5009"),
    });
    expect(world.fills).toEqual([]);
  });

  it("gets out of what it took on, and to the other side", async () => {
    const world = new World();
    const history = new BarHistory(flat(0));
    const session = await world.open({
      history,
      stage: "shadow",
      source: scripted({
        4: { AAA: 0.1, BBB: 0.1 },
        5: { AAA: -0.1 },
        6: {},
      }),
    });
    const held = async (): Promise<string[]> => {
      await steps(world, session, 12);
      await world.nextHour(history);
      world.quote("AAA", 100);
      world.quote("BBB", 50);
      await steps(world, session, 1);
      const bar = (await deskEvents(world.journal, "bar")).at(-1);
      return (bar?.book.holdings ?? []).map(
        ({ symbol, size }) => `${size > 0n ? "long" : "short"} ${symbol}`,
      );
    };
    expect(await held()).toEqual(["long AAA", "long BBB"]);
    expect(await held()).toEqual(["short AAA"]);
    expect(await held()).toEqual([]);
    const answers = await deskEvents(world.journal, "answer");
    expect(answers.filter((item) => !item.approved)).toEqual([]);
    expect(world.fills).toEqual([]);
  });
});

describe("realized behaviour that leaves what was expected", () => {
  it("takes the stage down by itself", async () => {
    // The evidence says that trading is free, and it is not.
    const world = new World();
    const history = new BarHistory(flat(0));
    const table = Object.fromEntries(
      Array.from({ length: 700 }, (_, at) => [
        at + 4,
        { AAA: at % 2 === 0 ? 0.35 : -0.35 },
      ]),
    );
    const session = await world.open({
      history,
      source: scripted(table),
      config: deskConfig({
        ...SCRIPTED,
        execution: { ...SCRIPTED.execution, maxGross: 1, participation: 1 },
        demotion: {
          level: 0.9,
          execution: { clip: 0.001, tolerance: 0.0001 },
          result: { clip: 0.05, tolerance: 0.01 },
        },
      }),
      limits: limits({ maxParticipation: 1, maxOrdersPerMinute: 1000 }),
      expectation: {
        returnPerBar: 0,
        costs: { ...COSTS, takerFee: 0, halfSpread: 0, impact: 0 },
      },
    });
    let bars = 0;
    while (session.desk.stage === "paper" && bars < 690) {
      await steps(world, session, 4);
      await world.nextHour(history);
      world.quote("AAA", 100);
      bars += 1;
    }
    await steps(world, session, 1);
    expect(session.desk.stage).toBe("shadow");
    const down = (await deskEvents(world.journal, "stage")).at(-1);
    expect(down).toMatchObject({ cause: "execution", by: "desk" });
    expect(down?.statistic?.high).toBeLessThan(-0.0001);
    expect(down?.reason).toMatch(/realized less expected return/);
  });
});

describe("a refused order", () => {
  it("is tried three times and then left until the next bar", async () => {
    const world = new World();
    const history = new BarHistory(flat(0));
    const session = await world.open({
      history,
      source: scripted({ 4: { AAA: 0.1 }, 5: { AAA: 0.02 } }),
      // A coin without a history is taken to lose a quarter in a day.
      limits: limits({ maxVar: 0.01 }),
    });
    await steps(world, session, 100);
    const answers = await deskEvents(world.journal, "answer");
    expect(answers.length).toBe(3);
    for (const { problems } of answers) {
      expect(problems.map((item) => item.check)).toEqual(["portfolio-var"]);
    }
    await world.nextHour(history);
    await steps(world, session);
    expect(world.position("AAA")).toBe(String(fixed(20)));
  });
});

describe("the venue", () => {
  const world = new World();
  const real = world.bareVenue();

  it("has to be one of the two that are simulated", () => {
    expect(requirePaper(real)).toBe(real);
    class Sly extends SimVenue {
      override place(): never {
        throw new Error("this one goes somewhere else");
      }
    }
    const look = Object.create(real) as SimVenue;
    const copy = { ...real, name: "sim" };
    const sly = new Sly({
      exchange: world.exchange,
      account: "desk",
      clock: world.clock,
      prng: world.prng,
    });
    for (const venue of [look, copy, sly, {}, null, undefined, "sim"]) {
      expect(() => requirePaper(venue)).toThrow(/nothing else/);
    }
    expect(Object.getPrototypeOf(PaperVenue.prototype)).toBe(
      SimVenue.prototype,
    );
  });

  it("is looked at before anything is written", async () => {
    const journal = memoryJournal({ clock: world.clock });
    const venue = Object.create(real) as SimVenue;
    await expect(
      openSession({
        venue,
        journal,
        clock: world.clock,
        config: SCRIPTED,
        limits: limits(),
        by: "ann",
        history: new BarHistory(flat(0)),
        mode: "replay",
        source: scripted({}),
      }),
    ).rejects.toMatchObject({ code: "denied" });
    expect(journal.head().seq).toBe(0);
  });
});

describe("opening", () => {
  it("does not mix a replay with a live desk", async () => {
    const world = new World();
    const session = await world.open();
    await session.close();
    const live = openSession({
      venue: world.bareVenue(),
      journal: world.journal,
      clock: world.clock,
      config: SCRIPTED,
      limits: limits(),
      by: "ann",
      history: new BarHistory(flat(0)),
      mode: "live",
      source: scripted({}),
    });
    await expect(pass(world.clock, live)).rejects.toThrow(/do not share one/);
  });

  it("gives a live desk no stage without evidence", async () => {
    const world = new World();
    const live = openSession({
      venue: world.bareVenue(),
      journal: world.journal,
      clock: world.clock,
      config: SCRIPTED,
      limits: limits(),
      by: "ann",
      history: new BarHistory(flat(0)),
      mode: "live",
      source: scripted({}),
      start: {
        stage: "paper",
        expectation: { costs: COSTS, returnPerBar: 0 },
      },
    });
    await expect(pass(world.clock, live)).rejects.toThrow(/only a replay/);
  });

  it("goes back to research when the configuration changed", async () => {
    const world = new World();
    await (await world.open()).close();
    const session = await world.open({
      config: deskConfig({ ...SCRIPTED, dataset: "1".repeat(64) }),
      source: scripted({ 4: { AAA: 0.1 } }),
    });
    await steps(world, session);
    expect(session.desk.stage).toBe("research");
    expect(world.fills).toEqual([]);
    const down = (await deskEvents(world.journal, "stage")).at(-1);
    expect(down).toMatchObject({ cause: "configuration", to: "research" });
  });

  it("does not sell again what an earlier hour already sold", async () => {
    // Twice at the same bar: the second process sees that it was done.
    const world = new World();
    const source = scripted({ 4: { AAA: 0.1 } });
    const first = await world.open({ source });
    await steps(world, first);
    await first.close();
    const second = await world.open({ source });
    await steps(world, second);
    expect(world.position("AAA")).toBe(String(fixed(100)));
    expect((await deskEvents(world.journal, "bar")).length).toBe(1);
  });
});

it("stops when the journal cannot be written", async () => {
  const world = new World();
  const journal = {
    append: world.journal.append.bind(world.journal),
    read: world.journal.read.bind(world.journal),
    version: world.journal.version.bind(world.journal),
    streams: world.journal.streams.bind(world.journal),
    head: world.journal.head.bind(world.journal),
    subscribe: world.journal.subscribe.bind(world.journal),
    verify: world.journal.verify.bind(world.journal),
    close: world.journal.close.bind(world.journal),
  };
  const session = await world.open({
    journal,
    source: scripted({ 4: { AAA: 0.1 } }),
  });
  journal.append = (records) =>
    records.some((record) => record.type === "order")
      ? Promise.reject(new Error("the disk is full"))
      : world.journal.append(records);
  await expect(pass(world.clock, session.step())).rejects.toThrow(/disk/);
  await expect(pass(world.clock, session.step())).rejects.toThrow(
    /the desk stopped/,
  );
  expect(world.fills).toEqual([]);
});
