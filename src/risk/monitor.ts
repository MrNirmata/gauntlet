import type { Clock } from "../base/clock.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { type Logger, silentLogger } from "../base/log.ts";
import type { Gate } from "./gate.ts";
import {
  clearKillRequest,
  type KillRequest,
  readKillRequest,
} from "./kill-file.ts";
import { AUTOMATIC } from "./person.ts";

export type MonitorOptions = {
  readonly clock: Clock;
  readonly intervalMs: number;
  readonly signal: AbortSignal;
  // See killFileOf. Without it only the process itself can use the switch.
  readonly killFile?: string;
  readonly logger?: Logger;
};

// This many rounds in a row that fail are a desk that nobody watches.
const MAX_FAILED_ROUNDS = 3;

// The checks between orders. A market can break a limit without any order, and
// the gate looks only when somebody asks it something. Runs until the signal
// aborts. No failure ends it.
export async function runMonitor(
  gate: Gate,
  options: MonitorOptions,
): Promise<void> {
  const { clock, intervalMs, signal, killFile } = options;
  const logger = options.logger ?? silentLogger;
  if (!(intervalMs >= 1 && intervalMs <= gate.limits.maxMarketAgeMs)) {
    throw new GauntletError(
      "invalid-argument",
      "the monitor looks at least as often as market data may be old",
    );
  }
  let failures = 0;
  let handled: KillRequest | undefined;

  const pollKillFile = async (file: string): Promise<void> => {
    const request = await readKillRequest(file);
    if (request === undefined) return;
    // One that cannot be removed is not a new one every second.
    if (request.reason !== handled?.reason) {
      handled = request;
      await gate.kill(request.reason, request.by);
    }
    await clearKillRequest(file);
    handled = undefined;
  };
  const round = async (): Promise<unknown> => {
    let failure: unknown;
    for (const task of [
      () => (killFile === undefined ? undefined : pollKillFile(killFile)),
      () => gate.tick(),
    ]) {
      try {
        await task();
      } catch (error) {
        failure = error;
      }
    }
    return failure;
  };

  while (!signal.aborted) {
    const failure = await round();
    failures = failure === undefined ? 0 : failures + 1;
    if (failure !== undefined) {
      const error = messageOf(failure);
      logger.error("a round of the risk monitor failed", { error, failures });
      if (failures === MAX_FAILED_ROUNDS) {
        await gate
          .kill(`the monitor failed: ${error}`, AUTOMATIC)
          .catch(() => {});
      }
    }
    await clock.sleep(intervalMs, signal).catch(() => {});
  }
}
