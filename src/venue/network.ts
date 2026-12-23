import type { Clock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import type { Prng } from "../base/prng.ts";

// What lies between a desk and the exchange: time, limits, and failures.

export type Operation = "place" | "modify" | "cancel" | "settings" | "read";

// A floor and a lognormal tail over it.
export type Delay = {
  readonly floorMs: number;
  readonly medianMs: number;
  readonly sigma: number;
};

export type Latency = {
  // To the exchange.
  readonly order?: Delay;
  readonly cancel?: Delay;
  // Back from it.
  readonly response?: Delay;
  readonly data?: Delay;
};

export type RequestFault =
  // Never arrives. The caller sees a timeout.
  | "lose-request"
  // Arrives and is carried out. The caller sees the same timeout.
  | "lose-response"
  // An error page in place of an answer. Nothing was carried out.
  | "refuse";

export type FaultWindow = {
  readonly from: number;
  readonly to: number;
} & (
  | { readonly kind: "outage"; readonly operations: readonly Operation[] }
  // Market data stops. What was last seen stays on the screen.
  | { readonly kind: "stale-data" }
);

export type Faults = {
  // Chance per request, 0 to 1. Together at most 1.
  readonly rates?: Readonly<Partial<Record<RequestFault, number>>>;
  readonly windows?: readonly FaultWindow[];
};

export type Limits = {
  readonly requestsPerMinute: number;
  // Requests of an address before it has traded. It gets one more for each
  // unit of quote currency it trades.
  readonly addressBudget: number;
};

export const HYPERLIQUID_LIMITS: Limits = {
  requestsPerMinute: 1200,
  addressBudget: 10_000,
};

const MINUTE_MS = 60_000;
const OVER_BUDGET_EVERY_MS = 10_000;
const EXTRA_CANCELS = 100_000;
const MAX_IN_FLIGHT = 1000;
const MAX_ARRANGED_FAULTS = 1000;
export const DEFAULT_TIMEOUT_MS = 5000;

export function drawDelay(delay: Delay | undefined, prng: Prng): number {
  if (delay === undefined) return 0;
  const tail = delay.medianMs - delay.floorMs;
  return delay.floorMs + tail * Math.exp(prng.normal(0, delay.sigma));
}

export class RateLimiter {
  readonly #limits: Limits;
  readonly #traded: () => number;
  #minute = -1;
  #inMinute = 0;
  #actions = 0;
  #cancels = 0;
  #overBudgetAt = Number.NEGATIVE_INFINITY;

  constructor(limits: Limits, traded: () => number) {
    this.#limits = limits;
    this.#traded = traded;
  }

  // Counts the request, or throws and says how long to wait.
  take(operation: Operation, now: number): void {
    const minute = Math.floor(now / MINUTE_MS);
    if (minute !== this.#minute) {
      this.#minute = minute;
      this.#inMinute = 0;
    }
    if (this.#inMinute >= this.#limits.requestsPerMinute) {
      throw limited((minute + 1) * MINUTE_MS - now);
    }
    const budget = this.#limits.addressBudget + this.#traded();
    const cancel = operation === "cancel";
    const over = cancel
      ? this.#cancels >= Math.min(budget + EXTRA_CANCELS, budget * 2)
      : this.#actions >= budget;
    if (over) {
      const wait = this.#overBudgetAt + OVER_BUDGET_EVERY_MS - now;
      if (wait > 0) throw limited(wait);
      this.#overBudgetAt = now;
    }
    this.#inMinute += 1;
    if (cancel) this.#cancels += 1;
    else this.#actions += 1;
  }
}

function limited(retryAfterMs: number): GauntletError {
  return new GauntletError("limit-exceeded", "too many requests", {
    retryable: true,
    details: { retryAfterMs },
  });
}

export type NetworkOptions = {
  readonly clock: Clock;
  readonly prng: Prng;
  readonly latency?: Latency;
  readonly faults?: Faults;
  readonly timeoutMs?: number;
  readonly limiter?: RateLimiter;
};

// Carries requests to the exchange and answers back. A request that has left
// arrives at its time whether or not anyone still waits for the answer.
export class Network {
  readonly #clock: Clock;
  readonly #delays: Prng;
  readonly #failures: Prng;
  readonly #latency: Latency;
  readonly #faults: Faults;
  readonly #timeoutMs: number;
  readonly #limiter: RateLimiter | undefined;
  readonly #arranged: { operation: Operation; fault: RequestFault }[] = [];
  #inFlight = 0;

  constructor(options: NetworkOptions) {
    this.#clock = options.clock;
    // Two streams: a fault more or less leaves every delay as it was.
    this.#delays = options.prng.fork("delays");
    this.#failures = options.prng.fork("faults");
    this.#latency = options.latency ?? {};
    this.#faults = options.faults ?? {};
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#limiter = options.limiter;
    const rates = Object.values(this.#faults.rates ?? {});
    const all = rates.reduce((sum, rate) => sum + rate, 0);
    if (rates.some((rate) => !(rate >= 0)) || all > 1) {
      throw new GauntletError(
        "invalid-config",
        "fault rates are chances that add up to at most 1",
      );
    }
  }

  // The next request of this kind fails this way.
  arrange(operation: Operation, fault: RequestFault): void {
    if (this.#arranged.length >= MAX_ARRANGED_FAULTS) {
      throw new GauntletError("limit-exceeded", "too many arranged faults");
    }
    this.#arranged.push({ operation, fault });
  }

  isDown(operation: Operation, now = this.#clock.now()): boolean {
    return this.#windows(now).some(
      (window) =>
        window.kind === "outage" && window.operations.includes(operation),
    );
  }

  // The end of the stale window that holds this time.
  staleUntil(t: number): number | undefined {
    const ends = this.#windows(t)
      .filter((window) => window.kind === "stale-data")
      .map((window) => window.to);
    return ends.length === 0 ? undefined : Math.max(...ends);
  }

  dataDelay(): number {
    return drawDelay(this.#latency.data, this.#delays);
  }

  async request<T>(operation: Operation, task: () => T): Promise<T> {
    this.#limiter?.take(operation, this.#clock.now());
    if (this.#inFlight >= MAX_IN_FLIGHT) {
      throw new GauntletError("limit-exceeded", "too many requests in flight");
    }
    const { order, cancel, response } = this.#latency;
    const there = drawDelay(
      operation === "cancel" ? cancel : order,
      this.#delays,
    );
    const back = drawDelay(response, this.#delays);
    const fault = this.#draw(operation);
    this.#inFlight += 1;
    try {
      if (fault === "lose-request") return await this.#timeout();
      const arrival = this.#wait(there).then(() => {
        if (fault === "refuse" || this.isDown(operation)) {
          throw new GauntletError(
            "unavailable",
            `the exchange does not answer to ${operation}`,
          );
        }
        return task();
      });
      if (fault === "lose-response" || there + back > this.#timeoutMs) {
        // Whatever comes of it, nobody hears.
        arrival.catch(() => {});
        return await this.#timeout();
      }
      try {
        return await arrival;
      } finally {
        await this.#wait(back);
      }
    } finally {
      this.#inFlight -= 1;
    }
  }

  async #timeout(): Promise<never> {
    await this.#wait(this.#timeoutMs);
    throw new GauntletError(
      "timeout",
      `no answer in ${this.#timeoutMs} ms, the request may have been carried out`,
    );
  }

  // Without a delay the exchange gets the request in the same turn.
  async #wait(ms: number): Promise<void> {
    if (ms > 0) await this.#clock.sleep(ms);
  }

  #draw(operation: Operation): RequestFault | undefined {
    const index = this.#arranged.findIndex(
      (item) => item.operation === operation,
    );
    if (index !== -1) return this.#arranged.splice(index, 1)[0]?.fault;
    const { rates } = this.#faults;
    if (rates === undefined) return undefined;
    let roll = this.#failures.next();
    for (const fault of ["lose-request", "lose-response", "refuse"] as const) {
      roll -= rates[fault] ?? 0;
      if (roll < 0) return fault;
    }
    return undefined;
  }

  #windows(t: number): readonly FaultWindow[] {
    return (this.#faults.windows ?? []).filter(
      (window) => t >= window.from && t < window.to,
    );
  }
}
