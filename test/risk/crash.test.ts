import { expect, it } from "vitest";
import { GauntletError } from "../../src/base/errors.ts";
import { fixed } from "../../src/base/fixed.ts";
import { memoryJournal } from "../../src/journal/memory.ts";
import type { Journal } from "../../src/journal/types.ts";
import type { Gate } from "../../src/risk/gate.ts";
import { replayDecisions } from "../../src/risk/replay.ts";
import type { Venue } from "../../src/venue/types.ts";
import { config, desk, pass } from "./desk.ts";
import { bound } from "./oracle.ts";

const limits = config({
  maxPositionNotional: fixed(8000),
  maxDailyLoss: fixed(50_000),
  maxDrawdown: 0.5,
});

// A process that dies at its nth append, just before the record is stored or
// just after. From then on it writes nothing, hears nothing, and reaches no
// venue.
class Process {
  appends = 0;
  dead = false;
  readonly #at: number;
  readonly #stored: boolean;

  constructor(at: number, stored: boolean) {
    this.#at = at;
    this.#stored = stored;
  }

  journal(journal: Journal): Journal {
    return {
      ...bound(journal),
      append: async (records, options) => {
        if (this.dead) throw new GauntletError("unavailable", "dead");
        this.appends += 1;
        if (this.appends !== this.#at) return journal.append(records, options);
        this.dead = true;
        if (this.#stored) await journal.append(records, options);
        throw new GauntletError("unavailable", "dead");
      },
    };
  }

  venue(venue: Venue): Venue {
    const send = <T>(task: () => Promise<T>): Promise<T> =>
      this.dead ? new Promise<T>(() => {}) : task();
    return {
      name: venue.name,
      simulated: true,
      instruments: () => venue.instruments(),
      book: (symbol) => venue.book(symbol),
      markPrice: (symbol) => venue.markPrice(symbol),
      account: () => venue.account(),
      openOrders: (symbol) => venue.openOrders(symbol),
      order: (clientId) => venue.order(clientId),
      place: (order) => send(() => venue.place(order)),
      cancel: (clientId) => send(() => venue.cancel(clientId)),
      cancelAll: (symbol) => send(() => venue.cancelAll(symbol)),
      setLeverage: (symbol, leverage) =>
        send(() => venue.setLeverage(symbol, leverage)),
      subscribe: (listener) =>
        venue.subscribe((event) => {
          if (!this.dead) listener(event);
        }),
    };
  }
}

async function live(at: number, stored: boolean) {
  const base = await desk({ config: limits });
  const { clock, order, exchange } = base;
  // Its orders would be strangers to this one.
  await base.gate.close();
  const journal = memoryJournal({ clock });
  const process = new Process(at, stored);
  let gate: Gate | undefined;
  // What the process told the world before it died.
  const told = { killed: false, placed: [] as string[], peak: 0n };

  const steps: ((gate: Gate) => Promise<unknown>)[] = [
    (g) => g.submit(order({ clientId: "s1", size: fixed("0.06") })),
    (g) =>
      g.submit(order({ clientId: "s2", price: fixed(49_000), tif: "gtc" })),
    async (g) => {
      base.price("BTC", 51_000);
      await g.tick();
      told.peak = g.status().curve.peak;
    },
    (g) => {
      base.venue.arrangeFault("place", "lose-response");
      return g.submit(order({ clientId: "s3", price: fixed(51_100) }));
    },
    (g) => {
      base.venue.arrangeFault("place", "lose-request");
      return g.submit(order({ clientId: "s4", price: fixed(51_100) }));
    },
    (g) =>
      g.submit(
        order({
          clientId: "s5",
          side: "sell",
          price: fixed(50_900),
          reduceOnly: true,
        }),
      ),
    (g) => g.cancel("s2"),
    async (g) => {
      exchange.deposit("desk", fixed(500));
      await g.recordTransfer(fixed(500), "ann");
    },
    (g) =>
      g.proposeLimits(
        { ...limits, limits: { ...limits.limits, maxOpenOrders: 7 } },
        "ann",
      ),
    async (g) => {
      await g.kill("test", "bob");
      told.killed = true;
    },
    async (g) => {
      // From here on either answer is right.
      told.killed = false;
      // Until then nobody knows about s4.
      await clock.advance(31_000);
      base.price("BTC", 51_000);
      await g.release("ann");
    },
    (g) => g.submit(order({ clientId: "s6", price: fixed(51_100) })),
  ];

  const died = (): boolean => process.dead;
  try {
    gate = await base.restart({
      journal: process.journal(journal),
      venue: process.venue(base.venue),
    });
    for (const step of steps) {
      if (died()) break;
      const result = await pass(clock, step(gate));
      base.price("BTC", 51_000);
      if (isSubmission(result) && result.order) {
        told.placed.push(result.order.request.clientId);
      }
    }
  } catch (error) {
    if (!died()) throw error;
  }
  await gate?.close().catch(() => {});
  return { base, journal, process, told, clock, exchange };
}

function isSubmission(
  value: unknown,
): value is Awaited<ReturnType<Gate["submit"]>> {
  return typeof value === "object" && value !== null && "decision" in value;
}

it("comes back to a state that breaks no limit, from a crash at any append", async () => {
  const whole = await live(0, false);
  const total = whole.process.appends;
  expect(total).toBeGreaterThanOrEqual(30);
  let agreed = 0;
  for (let at = 1; at <= total; at += 1) {
    for (const stored of [false, true]) {
      const where = `append ${at}, ${stored ? "stored" : "lost"}`;
      const { base, journal, told, clock, exchange } = await live(at, stored);
      const approved = new Set<string>();
      for await (const { type, data } of journal.read()) {
        const body = data as Record<string, unknown>;
        if (type === "decision" && body.approved === true) {
          approved.add((body.order as { clientId: string }).clientId);
        }
      }
      // Nothing reaches the venue that the journal does not have.
      for (const id of ["s1", "s2", "s3", "s4", "s5", "s6"]) {
        if (exchange.order("desk", id)) {
          expect(approved.has(id), `${where}, ${id}`).toBe(true);
        }
      }
      for (const id of told.placed) expect(approved.has(id), where).toBe(true);

      const gate = await base.restart({ journal });
      if (told.killed) expect(gate.killState().engaged, where).toBe(true);
      const { differences, curve } = gate.status();
      expect(curve.peak >= told.peak, where).toBe(true);
      const engaged = gate.killState().engaged;
      const verdict = gate.check(base.order({ price: fixed(51_100) }));
      if (differences.length > 0 || engaged) {
        expect(verdict.approved, where).toBe(false);
      } else {
        agreed += 1;
        expect(verdict.approved, where).toBe(true);
      }
      // Asks for more than there is room for, with what the crash left open.
      for (let count = 0; count < 12; count += 1) {
        await pass(
          clock,
          gate.submit(base.order({ price: fixed(51_010), tif: "gtc" })),
        );
      }
      const [position] = exchange.account("desk").positions;
      const open = exchange
        .openOrders("desk")
        .filter((item) => item.request.side === "buy")
        .reduce((sum, { request, filled }) => sum + request.size - filled, 0n);
      const most = ((position?.size ?? 0n) + open) * 51_000n;
      expect(most <= limits.limits.maxPositionNotional, where).toBe(true);
      const report = await replayDecisions(journal);
      expect(report.differences, where).toEqual([]);
      await gate.close();
    }
  }
  // Most crashes leave books that agree. Those that lose a fill do not.
  expect(agreed).toBeGreaterThan(total / 2);
  expect(agreed).toBeLessThan(total * 2);
});
