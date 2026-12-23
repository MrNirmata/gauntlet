import { VirtualClock } from "../base/clock.ts";
import { type Command, EXIT } from "../base/command.ts";
import { GauntletError } from "../base/errors.ts";
import { fixed, formatFixed, toNumber } from "../base/fixed.ts";
import { Prng } from "../base/prng.ts";
import { printable } from "../text.ts";
import { AgentMarket } from "./agents.ts";
import { benchBook, benchExchange } from "./bench.ts";
import { decodeEvent, EventLog, encodeEvent } from "./events.ts";
import { Exchange } from "./exchange.ts";
import { Replica } from "./replica.ts";
import { BTC, ETH, type MarketSpec, SOL } from "./rules.ts";
import { stateDigest } from "./state.ts";

const MARKETS: ReadonlyMap<
  string,
  { readonly spec: MarketSpec; readonly startPrice: number }
> = new Map([
  ["BTC", { spec: BTC, startPrice: 60_000 }],
  ["ETH", { spec: ETH, startPrice: 3000 }],
  ["SOL", { spec: SOL, startPrice: 150 }],
]);

// A simulated run starts here and not now, so that the same seed writes the
// same log on any day.
const EPOCH = Date.UTC(2025, 0, 1);
const MINUTE_MS = 60_000;
const MAX_MINUTES = 7 * 24 * 60;
const MAX_BENCH_ORDERS = 5_000_000;

const sim: Command = {
  path: ["venue", "sim"],
  summary: "Run a market of simulated traders and print what happened.",
  detail:
    "Every event is also applied to a second copy of the exchange that knows only the log. Exits 1 when the two end up different, or when money or positions do not add up.",
  flags: [
    { name: "minutes", type: "number", describe: "simulated time, default 60" },
    { name: "seed", type: "string", describe: "seed of the run, default 1" },
    {
      name: "symbol",
      type: "string",
      describe: "market to run, default BTC",
      choices: [...MARKETS.keys()],
    },
    {
      name: "volatility",
      type: "number",
      describe: "standard deviation of a day, as a fraction, default 0.03",
    },
    { name: "json", type: "boolean", describe: "print one JSON object" },
  ],
  examples: ["gauntlet venue sim --minutes 240 --seed 7"],
  async run(context) {
    const minutes = context.number("minutes") ?? 60;
    if (!(minutes > 0 && minutes <= MAX_MINUTES)) {
      throw usage(`--minutes is above 0 and at most ${MAX_MINUTES}`);
    }
    const volatility = context.number("volatility") ?? 0.03;
    if (!(volatility >= 0 && volatility <= 1)) {
      throw usage("--volatility is from 0 to 1");
    }
    const seed = context.string("seed") ?? "1";
    const symbol = context.string("symbol") ?? "BTC";
    const market = MARKETS.get(symbol);
    if (!market) throw usage(`no market ${symbol}`);
    const summary = simulate(
      market.spec,
      market.startPrice,
      seed,
      minutes,
      volatility,
      context.signal,
    );
    context.stdout(
      context.boolean("json")
        ? `${JSON.stringify(summary)}\n`
        : formatSummary(summary),
    );
    return summary.conserved && summary.replayed ? EXIT.ok : EXIT.failed;
  },
};

type Summary = ReturnType<typeof simulate>;

function simulate(
  spec: MarketSpec,
  startPrice: number,
  seed: string,
  minutes: number,
  volatility: number,
  signal: AbortSignal,
) {
  const { symbol } = spec.instrument;
  const clock = new VirtualClock(EPOCH);
  const log = new EventLog(0);
  const replica = new Replica([spec]);
  const count = {
    orders: 0,
    trades: 0,
    rejected: 0,
    liquidations: 0,
    funding: 0,
  };
  const seen = new Set<string>();
  const exchange = new Exchange({
    clock,
    markets: [spec],
    pricing: "internal",
    insuranceFund: fixed(1_000_000),
    onEvent: (event) => {
      log.append(event);
      // Through text and back, as a log read from a file would be.
      replica.apply(decodeEvent(encodeEvent(event)));
      if (event.type === "trade") count.trades += 1;
      if (event.type === "liquidation") count.liquidations += 1;
      if (event.type === "funding") count.funding += 1;
      if (event.type !== "order") return;
      const { orderId, status } = event.order;
      if (status === "rejected") count.rejected += 1;
      // The first event of an order is also the one that counts it.
      if (status === "open" || status === "pending-trigger") {
        if (!seen.has(orderId)) count.orders += 1;
        seen.add(orderId);
      } else {
        if (!seen.delete(orderId)) count.orders += 1;
      }
    },
  });
  const agents = new AgentMarket({
    exchange,
    clock,
    prng: new Prng(seed),
    symbol,
    startPrice,
    dailyVolatility: volatility,
  });
  const end = EPOCH + minutes * MINUTE_MS;
  let low = Number.POSITIVE_INFINITY;
  let high = 0;
  let spread = 0;
  let quoted = 0;
  while (clock.now() < end) {
    if (signal.aborted) throw new GauntletError("cancelled", "cancelled");
    agents.runUntil(clock, Math.min(end, clock.now() + MINUTE_MS));
    const mark = toNumber(exchange.markPrice(symbol) ?? fixed(0));
    low = Math.min(low, mark);
    high = Math.max(high, mark);
    const { bids, asks } = exchange.book(symbol, 1);
    const [bid, ask] = [bids[0], asks[0]];
    if (!bid || !ask) continue;
    spread += (toNumber(ask.price) - toNumber(bid.price)) / mark;
    quoted += 1;
  }
  const audit = exchange.audit();
  const live = stateDigest(exchange.snapshot());
  let volume = 0n;
  const accounts = agents.accounts.map((id) => {
    const { equity, positions } = exchange.account(id);
    volume += exchange.volume(id);
    return {
      id,
      equity: formatFixed(equity),
      position: formatFixed(positions[0]?.size ?? fixed(0)),
      volume: formatFixed(exchange.volume(id)),
    };
  });
  return {
    symbol,
    seed,
    minutes,
    ...count,
    volume: Math.round(Number(volume / 2n) / 1e8),
    mark: toNumber(exchange.markPrice(symbol) ?? fixed(0)),
    low,
    high,
    // Share of the minutes that ended with both sides quoted.
    quotedShare: quoted / Math.ceil(minutes),
    spreadBps: quoted === 0 ? null : (spread / quoted) * 1e4,
    fees: formatFixed(exchange.feesCollected),
    insuranceFund: formatFixed(exchange.insuranceFund),
    conserved:
      audit.difference === 0n && audit.netPositions.every((net) => net === 0n),
    replayed: stateDigest(replica.snapshot()) === live,
    events: log.count,
    eventDigest: log.digest(),
    stateDigest: live,
    accounts,
  };
}

function formatSummary(summary: Summary): string {
  const rows: [string, string][] = [
    ["market", `${summary.symbol}, seed ${printable(summary.seed)}`],
    ["simulated", `${summary.minutes} min`],
    ["orders", `${summary.orders}, ${summary.rejected} rejected`],
    ["trades", `${summary.trades}, ${summary.volume} in quote currency`],
    ["mark price", `${summary.mark} (${summary.low} to ${summary.high})`],
    [
      "spread",
      summary.spreadBps === null
        ? "never quoted"
        : `${summary.spreadBps.toFixed(2)} bps, two-sided ${(summary.quotedShare * 100).toFixed(0)}% of the time`,
    ],
    ["funding", `${summary.funding} settlements`],
    ["liquidations", String(summary.liquidations)],
    ["fees", summary.fees],
    ["insurance fund", summary.insuranceFund],
    ["money adds up", summary.conserved ? "yes" : "NO"],
    ["log replays", summary.replayed ? "yes" : "NO"],
    ["events", `${summary.events}, sha256 ${summary.eventDigest}`],
  ];
  const lines = rows.map(([name, value]) => `${name.padEnd(16)}${value}`);
  lines.push("", "account         equity              position       volume");
  for (const { id, equity, position, volume } of summary.accounts) {
    lines.push(
      `${id.padEnd(16)}${equity.padEnd(20)}${position.padEnd(15)}${volume}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

const bench: Command = {
  path: ["venue", "bench"],
  summary: "Measure how many orders per second the simulated exchange takes.",
  flags: [
    {
      name: "orders",
      type: "number",
      describe: "orders per measurement, default 300000",
    },
    { name: "seed", type: "number", describe: "seed of the orders, default 1" },
    { name: "json", type: "boolean", describe: "print one JSON object" },
  ],
  async run(context) {
    const orders = context.number("orders") ?? 300_000;
    if (!Number.isInteger(orders) || orders < 1 || orders > MAX_BENCH_ORDERS) {
      throw usage(`--orders is an integer from 1 to ${MAX_BENCH_ORDERS}`);
    }
    const seed = context.number("seed") ?? 1;
    const stopwatch = (): number => context.clock.monotonic();
    const results = [
      benchBook(seed, orders, stopwatch),
      benchExchange(seed, orders, stopwatch, false),
      benchExchange(seed, orders, stopwatch, true),
    ];
    if (context.boolean("json")) {
      context.stdout(`${JSON.stringify({ seed, orders, results })}\n`);
      return EXIT.ok;
    }
    const lines = results.map(
      (item) =>
        `${item.name.padEnd(26)}${String(item.perSecond).padStart(9)} per second  ${item.operations} orders and cancels, ${item.crossed} crossed, ${item.seconds.toFixed(3)} s`,
    );
    context.stdout(`${lines.join("\n")}\n`);
    return EXIT.ok;
  },
};

function usage(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}

export const commands: readonly Command[] = [sim, bench];
