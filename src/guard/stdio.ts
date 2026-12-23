import type { Readable, Writable } from "node:stream";
import { Front } from "./front.ts";
import type { Gateway } from "./gateway.ts";
import { LineWriter, readLines } from "./lines.ts";
import {
  ERROR,
  encodeMessage,
  type Message,
  parseMessage,
} from "./protocol.ts";

const MAX_LINE = 16 * 1024 * 1024;
const MAX_PENDING = 64 * 1024 * 1024;

// Serves one client over a pair of pipes until its end is closed or the
// signal aborts.
export async function serveStdio(
  gateway: Gateway,
  streams: { readonly input: Readable; readonly output: Writable },
  signal: AbortSignal,
): Promise<void> {
  const { telemetry, config, ids } = gateway;
  const session = gateway.sessions.open(
    ids("ses"),
    config.principal,
    "unknown",
  );
  const writer = new LineWriter(streams.output, MAX_PENDING);
  const send = (message: Message): Promise<void> =>
    writer.write(encodeMessage(message));
  const offer = (message: Message): void => {
    if (message.kind === "request") send(message).catch(() => {});
    else if (!writer.offer(encodeMessage(message))) telemetry.dropped.add(1);
  };
  const front = new Front({ gateway, session, notify: offer });
  const ended = readLines(streams.input, MAX_LINE, (line) => {
    const parsed = line.ok
      ? parseMessage(line.text)
      : {
          ok: false as const,
          id: null,
          error: {
            code: ERROR.parse,
            message:
              line.problem === "too-long"
                ? `Parse error: a message has at most ${MAX_LINE} bytes`
                : "Parse error: a message is UTF-8",
          },
        };
    front.handle(parsed, offer, send).catch((error: unknown) => {
      // The client stopped reading. It will not see an answer about it.
      gateway.logger.debug("an answer was not delivered", { error });
    });
  });
  const aborted = new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  await Promise.race([ended, aborted]);
  front.close();
  gateway.sessions.close(session.id);
}
