import { expect, it } from "vitest";
import { fixed } from "../../src/base/fixed.ts";
import type { Session } from "../../src/desk/session.ts";
import { HOUR_MS } from "../../src/market/index.ts";
import { type Point, Process } from "./process.ts";
import { deskEvents, limits } from "./support.ts";
import { pass, scripted, World } from "./world.ts";

// Bar 4 is the last one of the history. Opens both, turns one around while the
// other shrinks, and closes one.
const source = scripted({
  4: { AAA: 0.1, BBB: -0.08 },
  5: { AAA: -0.06, BBB: -0.03 },
  6: { BBB: 0.05 },
});
const BARS = 3;
const POINTS = 12;
const POINT_MS = 10_000;
// Orders of 4,000 at most, so that a goal takes several of them.
const small = limits({ maxOrderNotional: fixed(4000) });

type Outcome = {
  readonly world: World;
  readonly process: Process;
  readonly crashed: boolean;
  readonly session: Session;
};

async function live(
  point: Point | undefined,
  after: boolean,
  repeats = true,
): Promise<Outcome> {
  const world = new World();
  let process = new Process(point, after);
  const first = process;
  let crashed = false;
  let session: Session | undefined;
  const open = async (): Promise<Session> => {
    const mine = process;
    return world.open({
      journal: mine.journal(world.journal),
      source,
      limits: small,
      touch: (venue) => {
        mine.venue(venue, world, repeats);
        if (mine !== first) return;
        venue.arrangeFault("place", "lose-response");
      },
    });
  };
  // Until it is through, starting over as often as it dies.
  const run = async (task: (session: Session) => Promise<void>) => {
    for (;;) {
      const mine = process;
      const work = (async () => {
        session ??= await open();
        await task(session);
      })();
      const end = await pass(world.clock, Promise.race([work, mine.died]));
      if (end !== "died") return;
      crashed = true;
      process = new Process(undefined, false);
      session = undefined;
    }
  };
  for (let bar = 0; bar < BARS; bar += 1) {
    if (bar > 0) {
      await world.clock.advanceTo(world.clock.now() + HOUR_MS / 2);
      const next = Date.UTC(2025, 0, 1, 12) + bar * HOUR_MS;
      await world.clock.advanceTo(next);
      world.closed = bar;
      // The history of a session grows by the bar. A new process reads it.
      session = undefined;
    }
    for (let at = 0; at < POINTS; at += 1) {
      await run((open) => open.step());
      await world.clock.advance(POINT_MS);
    }
    if (bar < BARS - 1) await run((open) => open.close());
  }
  if (session === undefined) throw new Error("no session");
  return { world, process: first, crashed, session };
}

function tradedBy(world: World): Record<string, string> {
  const traded: Record<string, bigint> = {};
  for (const { fill } of world.fills) {
    traded[fill.symbol] = (traded[fill.symbol] ?? 0n) + fill.size;
  }
  return Object.fromEntries(
    Object.entries(traded).map(([symbol, size]) => [symbol, String(size)]),
  );
}

it("ends where an undisturbed run ends, wherever the process stops", async () => {
  const whole = await live(undefined, false);
  const positions = ["AAA", "BBB"].map((name) => whole.world.position(name));
  expect(positions).toEqual(["0", String(fixed("99.97"))]);
  const traded = tradedBy(whole.world);
  expect(whole.process.places).toBeGreaterThan(8);
  const points: Point[] = [
    ...Array.from({ length: whole.process.appends }, (_, at) => ({
      kind: "append" as const,
      at: at + 1,
    })),
    ...Array.from({ length: whole.process.places }, (_, at) => ({
      kind: "place" as const,
      at: at + 1,
    })),
  ];
  expect(points.length).toBeGreaterThan(80);
  for (const point of points) {
    for (const after of [false, true]) {
      const where = `${after ? "after" : "before"} ${point.kind} ${point.at}`;
      const { world, crashed, session } = await live(point, after);
      expect(crashed, where).toBe(true);
      expect(
        ["AAA", "BBB"].map((name) => world.position(name)),
        where,
      ).toEqual(positions);
      // As much as undisturbed, and so nothing twice and back again.
      expect(tradedBy(world), where).toEqual(traded);
      const written = new Set(
        (await deskEvents(world.journal, "order")).map(
          (event) => event.order.clientId,
        ),
      );
      for (const { fill } of world.fills) {
        expect(written.has(fill.clientId), `${where}, ${fill.clientId}`).toBe(
          true,
        );
      }
      expect(session.desk.status().unanswered, where).toEqual([]);
      expect(session.gate.status().differences, where).toEqual([]);
      expect(session.gate.killState().engaged, where).toBe(false);
    }
  }
}, 120_000);

it("stops and calls a person when a fill was lost with the process", async () => {
  // The simulated exchange tells a fill once. A process that stops before it
  // wrote the fill down leaves books that do not agree.
  const whole = await live(undefined, false, false);
  const positions = ["AAA", "BBB"].map((name) => whole.world.position(name));
  let lost = 0;
  for (let at = 1; at <= whole.process.appends; at += 1) {
    const point: Point = { kind: "append", at };
    const { world, session } = await live(point, false, false);
    const where = `before append ${at}`;
    if (!session.gate.killState().engaged) {
      expect(
        ["AAA", "BBB"].map((name) => world.position(name)),
        where,
      ).toEqual(positions);
      continue;
    }
    lost += 1;
    expect(session.gate.status().differences.length, where).toBeGreaterThan(0);
    expect(session.desk.stage, where).toBe("shadow");
    const down = (await deskEvents(world.journal, "stage")).at(-1);
    expect(down, where).toMatchObject({ from: "paper", cause: "kill-switch" });
    const orders = await deskEvents(world.journal, "order");
    for (const { fill } of world.fills) {
      const known = orders.some((x) => x.order.clientId === fill.clientId);
      expect(known, `${where}, ${fill.clientId}`).toBe(true);
    }
  }
  expect(lost).toBeGreaterThan(3);
}, 60_000);
