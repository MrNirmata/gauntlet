import type { Readable, Writable } from "node:stream";
import type { Clock } from "../base/clock.ts";
import type { Fixed } from "../base/fixed.ts";
import { idSource } from "../base/ids.ts";
import { type Logger, silentLogger } from "../base/log.ts";
import type { Prng } from "../base/prng.ts";
import type { Journal } from "../journal/index.ts";
import type { PolicyEngine } from "../policy/index.ts";
import type { StrategySource } from "../research/index.ts";
import {
  callerGate,
  type Gate,
  type RiskConfig,
  riskStream,
  runMonitor,
} from "../risk/index.ts";
import type { PaperVenue } from "../venue/index.ts";
import { type Caller, openAgentDesk } from "./agent.ts";
import { readLedger } from "./attribution.ts";
import type { Desk } from "./desk.ts";
import { deskStream, encodeDeskEvent } from "./events.ts";
import type { BarHistory } from "./history.ts";
import { catchUp, followBars, LiveMarket, type LiveSources } from "./live.ts";
import { serveDesk } from "./mcp.ts";
import { restoreAccount } from "./restore.ts";
import { openGate, openSession, ReturnsFeed, readerOf } from "./session.ts";
import type { DeskConfig } from "./types.ts";

const STEP_MS = 500;

export type LiveOptions = LiveSources & {
  readonly clock: Clock;
  readonly prng: Prng;
  readonly journal: Journal;
  readonly limits: RiskConfig;
  // The dataset of the study. What closed since is added to it.
  readonly history: BarHistory;
  readonly by: string;
  // What a new account starts with. One that the journal knows goes on with
  // what it has.
  readonly capital: Fixed;
  readonly signal: AbortSignal;
  readonly killFile?: string;
  readonly logger?: Logger;
};

type Live = {
  readonly venue: PaperVenue;
  readonly signal: AbortSignal;
  // Runs next to the task until the end. When it fails, all of it ends.
  start(work: Promise<void>): void;
};

// Runs a strategy at the stage the journal says it has, against live quotes
// and a venue on paper, until the signal aborts.
export function runDesk(
  options: LiveOptions & {
    readonly config: DeskConfig;
    readonly source?: StrategySource;
    readonly onOpen?: (desk: Desk) => void;
  },
): Promise<void> {
  const { config, clock, history } = options;
  return withMarket(options, config.name, async (live) => {
    const session = await openSession({
      ...options,
      venue: live.venue,
      mode: "live",
      ids: idSource(clock, options.prng.fork("ids")),
    });
    try {
      options.onOpen?.(session.desk);
      live.start(watch(session.gate, options, live.signal));
      live.start(followBars({ ...options, history, signal: live.signal }));
      while (!live.signal.aborted) {
        await session.step();
        await clock.sleep(STEP_MS, live.signal).catch(() => {});
      }
    } finally {
      await session.close();
    }
  });
}

// Gives an agent the tools of the desk over a pair of pipes, until its end is
// closed or the signal aborts. Its orders that still rest are cancelled then,
// because the venue does not outlive the process.
export function runAgentServer(
  options: LiveOptions & {
    readonly name: string;
    readonly policy: PolicyEngine;
    readonly caller: Caller;
    readonly input: Readable;
    readonly output: Writable;
  },
): Promise<void> {
  const { name, clock, history, journal, limits, caller } = options;
  const logger = options.logger ?? silentLogger;
  return withMarket(options, name, async (live) => {
    const { venue, signal } = live;
    const gate = await openGate({
      ...options,
      venue,
      ids: idSource(clock, options.prng.fork("ids")),
    });
    try {
      const returns = new ReturnsFeed(gate, history, limits);
      await returns.refresh();
      const desk = await openAgentDesk({
        name,
        journal,
        clock,
        market: readerOf(venue),
        gate: callerGate(gate),
        gateStream: riskStream(name),
        policy: options.policy,
      });
      live.start(watch(gate, options, signal));
      live.start(followBars({ ...options, signal }));
      live.start(keepReturns(returns, clock, signal));
      try {
        await serveDesk({
          desk,
          caller,
          input: options.input,
          output: options.output,
          signal,
          onError: (error) => logger.error("a tool failed", { error }),
        });
      } finally {
        for (const { request } of venue.openOrders()) {
          await gate.cancel(request.clientId);
        }
        await desk.close();
      }
    } finally {
      await gate.close();
    }
  });
}

function watch(
  gate: Gate,
  options: LiveOptions,
  signal: AbortSignal,
): Promise<void> {
  const { clock, killFile, logger, limits } = options;
  return runMonitor(gate, {
    clock,
    signal,
    intervalMs: Math.min(1000, limits.limits.maxMarketAgeMs),
    ...(killFile === undefined ? {} : { killFile }),
    ...(logger === undefined ? {} : { logger }),
  });
}

async function keepReturns(
  returns: ReturnsFeed,
  clock: Clock,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    await returns.refresh();
    await clock.sleep(60_000, signal).catch(() => {});
  }
}

// The market first, then the account as the journal has it, then quotes that
// are fresh, and only then somebody who may trade on them. The feeds go on
// until the task has closed what it opened.
async function withMarket(
  options: LiveOptions,
  name: string,
  task: (live: Live) => Promise<void>,
): Promise<void> {
  const { clock, prng, journal, limits, history } = options;
  const logger = options.logger ?? silentLogger;
  const stop = new AbortController();
  const feeds = new AbortController();
  const forward = (): void => stop.abort();
  options.signal.addEventListener("abort", forward, { once: true });
  if (options.signal.aborted) stop.abort();
  let failure: { readonly error: unknown } | undefined;
  const running: Promise<void>[] = [];
  const start = (work: Promise<void>): void => {
    running.push(
      work.catch((error: unknown) => {
        failure ??= { error };
        stop.abort();
      }),
    );
  };
  const pending = new Set<Promise<void>>();
  const note = (event: string, detail: string): void => {
    const t = clock.now();
    const record = { type: "feed", t, event, detail } as const;
    const write = journal
      .append([encodeDeskEvent(deskStream(name), record)])
      .then(
        () => {},
        (error: unknown) => {
          failure ??= { error };
          stop.abort();
        },
      )
      .finally(() => pending.delete(write));
    pending.add(write);
  };
  try {
    await catchUp({ ...options, signal: stop.signal });
    const market = await LiveMarket.open({
      ...options,
      prng,
      symbols: history.symbols,
      maxQuoteAgeMs: limits.limits.maxMarketAgeMs,
      deposit: options.capital,
      note,
      signal: feeds.signal,
    });
    if (journal.version(riskStream(name)) > 0) {
      const books = await readLedger(journal, riskStream(name));
      restoreAccount(market.venue, books, market.marks, clock);
      logger.info("the account was restored", {
        positions: books.positions.size,
      });
    }
    start(market.run());
    await market.ready(stop.signal);
    await task({ venue: market.venue, signal: stop.signal, start });
  } catch (error) {
    // Whoever asked for the end does not hear that it was cut short.
    if (!options.signal.aborted) failure ??= { error };
  } finally {
    stop.abort();
    feeds.abort();
    await Promise.all(running);
    await Promise.all(pending);
    options.signal.removeEventListener("abort", forward);
  }
  if (failure !== undefined) throw failure.error;
}
