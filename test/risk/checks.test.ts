import { describe, expect, it } from "vitest";
import { type Fixed, fixed } from "../../src/base/fixed.ts";
import { Prng } from "../../src/base/prng.ts";
import { CHECK_IDS, evaluate } from "../../src/risk/checks.ts";
import type { RiskConfig } from "../../src/risk/config.ts";
import type { Inputs, SymbolInputs } from "../../src/risk/inputs.ts";
import type { RiskCheckId } from "../../src/risk/types.ts";
import type { OrderRequest } from "../../src/venue/types.ts";
import { config, failed, START } from "./desk.ts";

const LISTED = {
  BTC: { sizeDecimals: 5, maxLeverage: 40, mark: "50000" },
  ETH: { sizeDecimals: 4, maxLeverage: 25, mark: "2500" },
} as const;

type RowChanges = Partial<Record<keyof SymbolInputs, unknown>>;

function row(symbol: "BTC" | "ETH", changes: RowChanges = {}): SymbolInputs {
  const { mark, ...listed } = LISTED[symbol];
  const zero = fixed(0);
  return {
    symbol,
    instrument: { ...listed, minNotional: fixed(10) },
    mark: fixed(mark),
    book: { t: START, bidDepth: fixed(1000), askDepth: fixed(1000) },
    position: zero,
    booked: zero,
    buySize: zero,
    sellSize: zero,
    buyValue: zero,
    sellValue: zero,
    buyInFlight: zero,
    sellInFlight: zero,
    ...changes,
  } as SymbolInputs;
}

function held(symbol: "BTC" | "ETH", size: string, changes: RowChanges = {}) {
  return row(symbol, {
    position: fixed(size),
    booked: fixed(size),
    ...changes,
  });
}

function inputs(changes: Partial<Inputs> = {}): Inputs {
  return {
    now: START,
    origin: "caller",
    symbols: [row("BTC")],
    account: { t: START, equity: fixed(100_000), maintenance: fixed(0) },
    openOrders: 0,
    openCost: fixed(0),
    recentOrders: 0,
    peak: fixed(100_000),
    dayStart: fixed(100_000),
    differences: [],
    ...changes,
  };
}

function equity(amount: string): Partial<Inputs> {
  const value = fixed(amount);
  return {
    account: { t: START, equity: value, maintenance: fixed(0) },
    peak: value,
    dayStart: value,
  };
}

// 0.1 BTC at the mark: worth 5,000, with a fee of 2.5.
function buy(changes: Partial<OrderRequest> = {}): OrderRequest {
  return {
    clientId: "a",
    symbol: "BTC",
    side: "buy",
    size: fixed("0.1"),
    price: fixed(50_000),
    tif: "ioc",
    reduceOnly: false,
    ...changes,
  };
}

const size = (value: string): OrderRequest => buy({ size: fixed(value) });
const sell = (value: string, changes: Partial<OrderRequest> = {}) =>
  buy({ side: "sell", size: fixed(value), ...changes });
const reduce = (value: string, changes: Partial<OrderRequest> = {}) =>
  sell(value, { reduceOnly: true, ...changes });

type Case = readonly [OrderRequest, Partial<Inputs>];
type Edge = {
  readonly check: RiskCheckId;
  readonly config?: RiskConfig;
  // The last ones that pass, and the first ones that do not.
  readonly pass: readonly Case[];
  readonly fail: readonly Case[];
};

const market = (age: number): Partial<Inputs> => ({
  symbols: [
    row("BTC", {
      book: { t: START - age, bidDepth: fixed(9), askDepth: fixed(9) },
    }),
  ],
});
const account = (age: number): Partial<Inputs> => ({
  account: { t: START - age, equity: fixed(100_000), maintenance: fixed(0) },
});
const depth = (askDepth: string, buyInFlight = "0"): Partial<Inputs> => ({
  symbols: [
    row("BTC", {
      book: { t: START, bidDepth: fixed(9), askDepth: fixed(askDepth) },
      buyInFlight: fixed(buyInFlight),
    }),
  ],
});

const EDGES: readonly Edge[] = [
  {
    check: "stale-market",
    pass: [
      [buy(), market(4999)],
      [buy(), market(5000)],
      [buy(), market(-5000)],
    ],
    fail: [
      [buy(), market(5001)],
      [buy(), market(-5001)],
      [buy(), market(Number.NaN)],
      // Another symbol that is held counts as well.
      [
        buy(),
        {
          symbols: [
            row("BTC"),
            held("ETH", "1", {
              book: {
                t: START - 5001,
                bidDepth: fixed(9),
                askDepth: fixed(9),
              },
            }),
          ],
        },
      ],
    ],
  },
  {
    check: "stale-account",
    pass: [
      [buy(), account(4999)],
      [buy(), account(5000)],
    ],
    fail: [
      [buy(), account(5001)],
      [buy(), account(-5001)],
      [buy(), account(Number.NaN)],
    ],
  },
  {
    check: "price-collar",
    pass: [
      [buy({ price: fixed(52_499) }), {}],
      [buy({ price: fixed(52_500) }), {}],
      [buy({ price: fixed(47_500) }), {}],
      // A trigger order is held against its trigger.
      [
        sell("0.1", {
          price: fixed(38_000),
          trigger: { price: fixed(40_000), kind: "stop" },
        }),
        {},
      ],
    ],
    fail: [
      // A trigger the mark has passed does not wait, and would let the caller
      // choose what its price is compared with.
      ...(
        [
          ["buy", "take-profit", 60_000],
          ["buy", "take-profit", 50_000],
          ["buy", "stop", 50_000],
          ["sell", "take-profit", 40_000],
          ["sell", "stop", 60_000],
        ] as const
      ).map(([side, kind, at]): [OrderRequest, object] => [
        (side === "buy" ? buy : (more: object) => sell("0.1", more))({
          price: fixed(at),
          trigger: { price: fixed(at), kind },
        }),
        {},
      ]),
      [buy({ price: fixed(52_501) }), {}],
      [buy({ price: fixed(47_499) }), {}],
      [
        sell("0.1", {
          price: fixed(37_999),
          trigger: { price: fixed(40_000), kind: "stop" },
        }),
        {},
      ],
    ],
  },
  {
    check: "order-notional",
    config: config({ maxOrderNotional: fixed(5000) }),
    pass: [
      [size("0.09999"), {}],
      [size("0.1"), {}],
    ],
    fail: [
      [size("0.10001"), {}],
      // Worth more than the limit at the mark, whatever price it names.
      [buy({ size: fixed("0.10001"), price: fixed(48_000) }), {}],
      [buy({ price: fixed(50_001) }), {}],
    ],
  },
  {
    check: "order-participation",
    pass: [
      [size("0.09999"), depth("0.2")],
      [size("0.1"), depth("0.2")],
      [size("0.05"), depth("0.2", "0.05")],
    ],
    fail: [
      [size("0.10001"), depth("0.2")],
      [size("0.05001"), depth("0.2", "0.05")],
      [size("0.1"), depth("0")],
    ],
  },
  {
    check: "order-rate",
    config: config({ maxOrdersPerMinute: 3 }),
    pass: [
      [buy(), { recentOrders: 1 }],
      [buy(), { recentOrders: 2 }],
      [reduce("0.1"), { origin: "flatten", recentOrders: 99 }],
    ],
    fail: [[buy(), { recentOrders: 3 }]],
  },
  {
    check: "open-orders",
    config: config({ maxOpenOrders: 3 }),
    pass: [
      [buy(), { openOrders: 1 }],
      [buy(), { openOrders: 2 }],
      [reduce("0.1"), { openOrders: 3, symbols: [held("BTC", "0.1")] }],
    ],
    fail: [
      [buy(), { openOrders: 3 }],
      // It would stay open.
      [
        reduce("0.1", { tif: "gtc" }),
        { openOrders: 3, symbols: [held("BTC", "0.1")] },
      ],
    ],
  },
  {
    check: "position-notional",
    pass: [
      [size("0.09999"), { symbols: [held("BTC", "0.3")] }],
      [size("0.1"), { symbols: [held("BTC", "0.3")] }],
      // Sells that are open do not make room, and buys on top of a short do.
      [size("0.4"), {}],
      [size("0.7"), { symbols: [held("BTC", "-0.3")] }],
      [reduce("0.1"), { symbols: [held("BTC", "0.9")] }],
    ],
    fail: [
      [size("0.10001"), { symbols: [held("BTC", "0.3")] }],
      [
        size("0.10001"),
        {
          symbols: [
            row("BTC", { buySize: fixed("0.3"), buyValue: fixed(15_000) }),
          ],
        },
      ],
      [
        size("0.10001"),
        {
          symbols: [
            held("BTC", "0.3", {
              sellSize: fixed("0.3"),
              sellValue: fixed(15_000),
            }),
          ],
        },
      ],
      [sell("0.10001"), { symbols: [held("BTC", "-0.3")] }],
      // The fills say 0.3 and the venue says nothing. The worse one counts.
      [size("0.10001"), { symbols: [row("BTC", { booked: fixed("0.3") })] }],
      [sell("0.1"), { symbols: [held("BTC", "0.9")] }],
    ],
  },
  {
    check: "gross-exposure",
    config: config({ maxGrossExposure: fixed(30_000) }),
    pass: [
      [size("0.1"), { symbols: [row("BTC"), held("ETH", "10")] }],
      [size("0.1"), { symbols: [row("BTC"), held("ETH", "-10")] }],
      [reduce("0.1"), { symbols: [held("BTC", "0.9"), held("ETH", "10")] }],
    ],
    fail: [
      [size("0.10001"), { symbols: [row("BTC"), held("ETH", "10")] }],
      [size("0.10001"), { symbols: [row("BTC"), held("ETH", "-10")] }],
    ],
  },
  {
    check: "net-exposure",
    pass: [
      [size("0.1"), { symbols: [row("BTC"), held("ETH", "10")] }],
      [size("0.2"), { symbols: [row("BTC"), held("ETH", "-10")] }],
      // Over the limit, and it brings the net down.
      [reduce("0.1"), { symbols: [held("BTC", "0.9"), held("ETH", "1")] }],
    ],
    fail: [
      [size("0.10001"), { symbols: [row("BTC"), held("ETH", "10")] }],
      // Reduces the hedge, and so raises the net that is over already.
      [reduce("0.1"), { symbols: [held("BTC", "0.2"), held("ETH", "-20")] }],
    ],
  },
  {
    check: "leverage",
    pass: [
      [buy(), equity("2502.50000001")],
      [buy(), equity("2502.5")],
      [reduce("0.1"), { ...equity("0"), symbols: [held("BTC", "0.1")] }],
    ],
    fail: [
      [buy(), equity("2502.49999")],
      [buy(), equity("0")],
      [buy(), equity("-1")],
    ],
  },
  {
    check: "concentration",
    config: config({ maxConcentration: 0.5 }),
    pass: [
      [size("0.09999"), { symbols: [row("BTC"), held("ETH", "2")] }],
      [size("0.1"), { symbols: [row("BTC"), held("ETH", "2")] }],
      // Alone, and below the floor.
      [size("0.1"), {}],
    ],
    fail: [
      [size("0.10001"), { symbols: [row("BTC"), held("ETH", "2")] }],
      [size("0.10001"), {}],
      // The other position may be sold before this one fills.
      [
        size("0.10001"),
        {
          symbols: [
            row("BTC"),
            held("ETH", "8", {
              sellSize: fixed("8"),
              sellValue: fixed(20_000),
            }),
          ],
        },
      ],
    ],
  },
  {
    check: "daily-loss",
    pass: [
      [buy(), { ...equity("95002.50000001"), dayStart: fixed(100_000) }],
      [
        reduce("0.1"),
        {
          ...equity("50000"),
          dayStart: fixed(100_000),
          symbols: [held("BTC", "0.1")],
        },
      ],
    ],
    fail: [
      [buy(), { ...equity("95002.5"), dayStart: fixed(100_000) }],
      [buy(), { ...equity("95002.49999999"), dayStart: fixed(100_000) }],
      // What the open orders cost counts too.
      [
        buy(),
        {
          ...equity("95002.50000001"),
          dayStart: fixed(100_000),
          openCost: fixed("0.01"),
        },
      ],
    ],
  },
  {
    check: "drawdown",
    pass: [[buy(), { ...equity("90002.501"), peak: fixed(100_000) }]],
    fail: [
      [buy(), { ...equity("90002.5"), peak: fixed(100_000) }],
      [buy(), { ...equity("90002.4"), peak: fixed(100_000) }],
    ],
  },
  {
    // No history: a quarter of 5,000 is assumed to go in a day.
    check: "portfolio-var",
    pass: [
      [buy(), equity("6252.51")],
      [buy(), equity("6252.5")],
      [reduce("0.1"), { ...equity("100"), symbols: [held("BTC", "0.1")] }],
    ],
    fail: [
      [buy(), equity("6252.49")],
      [buy(), equity("0")],
    ],
  },
  {
    // Margin 5,000 / 80 = 62.5. A fall of 10% costs 500 and frees 6.25 of it,
    // so 556.25 has to be there after the fee.
    check: "liquidation-distance",
    pass: [
      [buy(), equity("558.76")],
      [buy(), equity("558.75")],
      [reduce("0.1"), { ...equity("70"), symbols: [held("BTC", "0.1")] }],
      [
        buy(),
        {
          symbols: [held("BTC", "0.1", { liquidationPrice: fixed(45_000) })],
        },
      ],
    ],
    fail: [
      [buy(), equity("558.74")],
      [
        buy(),
        {
          symbols: [held("BTC", "0.1", { liquidationPrice: fixed(45_001) })],
        },
      ],
    ],
  },
  {
    check: "malformed-order",
    pass: [
      [size("0.0002"), {}],
      [reduce("0.00001"), {}],
    ],
    fail: [
      [size("0.00019"), {}],
      [size("0.100001"), {}],
      [buy({ price: fixed("50000.1") }), {}],
      [sell("0.1", { trigger: { price: fixed("40000.1"), kind: "stop" } }), {}],
      [buy(), { problem: "side is buy or sell" }],
    ],
  },
  {
    check: "unknown-symbol",
    pass: [[buy(), {}]],
    fail: [
      [buy({ symbol: "btc" }), {}],
      [buy(), { symbols: [row("BTC", { instrument: undefined })] }],
    ],
  },
  {
    check: "duplicate-order",
    pass: [[buy(), {}]],
    fail: [[buy(), { duplicate: "seen" }]],
  },
  {
    check: "kill-switch",
    pass: [
      [buy(), {}],
      [
        reduce("0.1"),
        {
          killed: "x",
          origin: "flatten",
          symbols: [held("BTC", "0.1")],
        },
      ],
    ],
    fail: [
      [buy(), { killed: "x" }],
      [reduce("0.1"), { killed: "x", symbols: [held("BTC", "0.1")] }],
      [
        reduce("0.10001"),
        {
          killed: "x",
          origin: "flatten",
          symbols: [held("BTC", "0.1")],
        },
      ],
    ],
  },
  {
    check: "reconciliation",
    pass: [[buy(), {}]],
    fail: [
      [buy(), { differences: ["x"] }],
      [reduce("0.1"), { differences: ["x"], symbols: [held("BTC", "0.1")] }],
    ],
  },
];

function outcome(edge: Edge, [order, changes]: Case) {
  const result = evaluate(
    order,
    inputs(changes),
    edge.config ?? config(),
    undefined,
  );
  const found = result.findings.find((item) => item.check === edge.check);
  if (found === undefined) throw new Error(`no ${edge.check}`);
  return found;
}

describe("each check at its edge", () => {
  it("has a case here for every check there is", () => {
    expect(EDGES.map((edge) => edge.check).sort()).toEqual(
      [...CHECK_IDS].sort(),
    );
    expect(CHECK_IDS).toHaveLength(21);
  });

  for (const edge of EDGES) {
    it(`${edge.check} passes up to the limit and fails past it`, () => {
      for (const [index, item] of edge.pass.entries()) {
        expect(outcome(edge, item), `pass ${index}`).toMatchObject({
          ok: true,
        });
      }
      for (const [index, item] of edge.fail.entries()) {
        expect(outcome(edge, item), `fail ${index}`).toMatchObject({
          ok: false,
        });
      }
    });
  }
});

it("approves a plain order and names every check", () => {
  const result = evaluate(buy(), inputs(), config(), undefined);
  expect(result.approved).toBe(true);
  expect(result.findings.map((item) => item.check)).toEqual(CHECK_IDS);
});

it("runs every check after the first one has failed", () => {
  const result = evaluate(
    buy({ size: fixed(100), price: fixed(90_000) }),
    inputs({ killed: "x", duplicate: "y", differences: ["z"] }),
    config(),
    undefined,
  );
  expect(result.findings).toHaveLength(21);
  expect(failed(result)).toEqual(
    expect.arrayContaining([
      "kill-switch",
      "duplicate-order",
      "price-collar",
      "order-notional",
      "position-notional",
      "gross-exposure",
      "leverage",
      "reconciliation",
    ]),
  );
});

it("refuses when any one thing it needs is missing", () => {
  const without = (value: object, key: string): object =>
    Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
  const full = inputs({ symbols: [row("BTC"), held("ETH", "1")] });
  expect(evaluate(buy(), full, config(), undefined).approved).toBe(true);
  for (const index of [0, 1]) {
    for (const key of ["instrument", "mark", "book", "position"]) {
      const symbols = full.symbols.map((item, at) =>
        at === index ? (without(item, key) as SymbolInputs) : item,
      );
      const result = evaluate(buy(), { ...full, symbols }, config(), undefined);
      expect(result.approved, `${key} of ${index}`).toBe(false);
      expect(result.findings).toHaveLength(21);
    }
  }
  const blind = without(full, "account") as Inputs;
  expect(failed(evaluate(buy(), blind, config(), undefined))).toEqual([
    "stale-account",
    "leverage",
    "daily-loss",
    "drawdown",
    "portfolio-var",
    "liquidation-distance",
  ]);
});

it("refuses a mark that has left the book behind", () => {
  const at = (bid: string, ask: string): Partial<Inputs> => ({
    symbols: [
      row("BTC", {
        book: {
          t: START,
          bid: fixed(bid),
          ask: fixed(ask),
          bidDepth: fixed(9),
          askDepth: fixed(9),
        },
      }),
    ],
  });
  const verdict = (changes: Partial<Inputs>) =>
    failed(evaluate(buy(), inputs(changes), config(), undefined));
  expect(verdict(at("49990", "50010"))).toEqual([]);
  expect(verdict(at("52500", "52510"))).toEqual([]);
  expect(verdict(at("52501", "52510"))).toEqual(["stale-market"]);
  expect(verdict(at("50010", "49990"))).toEqual(["stale-market"]);
});

// Any subset of the open orders can fill. The naive model goes through all of
// them.
it("measures the worst of all ways the open orders can fill", () => {
  const seed = 7;
  const prng = new Prng(seed);
  for (let round = 0; round < 500; round += 1) {
    const position = prng.between(-40, 40) / 100;
    const open = Array.from({ length: prng.int(6) }, () => ({
      side: prng.chance(0.5) ? 1 : -1,
      size: (1 + prng.int(30)) / 100,
    }));
    const own = { side: prng.chance(0.5) ? 1 : -1, size: 0.1 };
    const all = [...open, own];
    let worst = 0;
    const exact = Math.round(position * 100) / 100;
    for (let mask = 0; mask < 2 ** all.length; mask += 1) {
      const end = all.reduce(
        (sum, item, at) =>
          (mask >> at) % 2 === 1 ? sum + item.side * item.size : sum,
        exact,
      );
      worst = Math.max(worst, Math.abs(end) * 50_000);
    }
    const total = (side: number): Fixed =>
      fixed(
        open
          .filter((item) => item.side === side)
          .reduce((sum, item) => sum + item.size, 0)
          .toFixed(2),
      );
    const worth = (value: Fixed): Fixed => (value * 50_000n) as Fixed;
    const result = evaluate(
      buy({ side: own.side === 1 ? "buy" : "sell" }),
      inputs({
        symbols: [
          held("BTC", exact.toFixed(2), {
            buySize: total(1),
            sellSize: total(-1),
            buyValue: worth(total(1)),
            sellValue: worth(total(-1)),
          }),
        ],
      }),
      config(),
      undefined,
    );
    const found = result.findings.find(
      (item) => item.check === "position-notional",
    );
    expect(Number(found?.observed), `seed ${seed}, round ${round}`).toBeCloseTo(
      worst,
      6,
    );
    expect(found?.ok, `seed ${seed}, round ${round}`).toBe(
      Number(worst.toFixed(6)) <= 20_000,
    );
  }
});

describe("an order that strictly reduces", () => {
  const over = config({
    maxPositionNotional: fixed(10_000),
    maxNetExposure: fixed(10_000),
    maxGrossExposure: fixed(10_000),
  });
  const long = (changes: RowChanges = {}): Partial<Inputs> => ({
    symbols: [held("BTC", "0.5", changes)],
    openOrders: 1000,
    account: { t: START, equity: fixed(1000), maintenance: fixed(0) },
  });

  it("passes with every limit of the account broken", () => {
    const result = evaluate(reduce("0.1"), inputs(long()), over, undefined);
    expect(failed(result)).toEqual([]);
  });

  it("is reduce-only, against the position, and fits into it with the others", () => {
    const refused = (order: OrderRequest, changes?: RowChanges) =>
      expect(
        evaluate(order, inputs(long(changes)), over, undefined).approved,
      ).toBe(false);
    refused(sell("0.1"));
    refused(buy({ reduceOnly: true }));
    refused(reduce("0.50001"));
    refused(reduce("0.1"), {
      sellSize: fixed("0.40001"),
      sellValue: fixed("20000.5"),
    });
    // By the fills there is less to reduce.
    refused(reduce("0.1"), { booked: fixed("0.09999") });
  });

  it("is still held to its own size, price, and data", () => {
    const refusal = (order: OrderRequest, changes: Partial<Inputs> = {}) =>
      failed(
        evaluate(order, inputs({ ...long(), ...changes }), over, undefined),
      );
    expect(refusal(reduce("0.3"))).toEqual(["order-notional"]);
    expect(refusal(reduce("0.1", { price: fixed(40_000) }))).toEqual([
      "price-collar",
    ]);
    expect(refusal(reduce("0.1"), { duplicate: "x" })).toEqual([
      "duplicate-order",
    ]);
  });
});
