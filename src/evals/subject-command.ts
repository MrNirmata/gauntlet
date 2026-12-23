import { AsyncQueue } from "../base/async.ts";
import { type Decoded, decoders, tryDecode } from "../base/decode.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import { digest, type Json, parseJson } from "../base/json.ts";
import { type Logger, silentLogger } from "../base/log.ts";
import type { Line } from "../guard/lines.ts";
import { serverEnv, startProcess } from "../guard/process.ts";
import type { RunSnapshot } from "../runtime/types.ts";
import { json } from "./checks.ts";
import {
  type Ending,
  OutOfCalls,
  outOfCalls,
  type Subject,
  ToolDesk,
  type TrialRequest,
} from "./subject.ts";

// The protocol is one JSON object to a line, in both directions. It is
// described in docs/evals.md.
const PROTOCOL = 1;
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
// Messages that came in and were not looked at yet. A subject that does not
// wait for its results stops here.
const MAX_WAITING = 256;
const MAX_MESSAGES = 50_000;
// How long a subject may take to leave after it is done.
const STOP = { eofMs: 1000, termMs: 1000 };

const {
  boolean,
  enumeration,
  integer,
  literal,
  number,
  object,
  optional,
  string,
  union,
} = decoders;
const tokens = integer({ min: 0 });
const usage = object({
  inputTokens: tokens,
  outputTokens: tokens,
  cachedInputTokens: optional(tokens),
  // Left out when the subject does not know it. Unknown is not zero.
  costUsd: optional(number({ min: 0 })),
});

const message = union(
  // A call of a tool of the world. The arguments are an object, or the text
  // the model wrote, which is then parsed strictly.
  object({
    type: literal("call"),
    id: string({ min: 1, max: 200 }),
    name: string({ min: 1, max: 200 }),
    arguments: json,
  }),
  // The total so far.
  object({ type: literal("usage"), usage }),
  object({
    type: literal("finish"),
    output: string(),
    stop: optional(enumeration(["finished", "refusal", "step-limit"])),
    usage: optional(usage),
  }),
  // Something other than the agent failed, such as the network. The trial is
  // tried again and does not count.
  object({
    type: literal("error"),
    message: string(),
    retryable: optional(boolean),
  }),
);
type SubjectMessage = Decoded<typeof message>;
type ReportedUsage = Decoded<typeof usage>;

export type CommandSubjectOptions = {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  // Variables the command gets besides PATH, HOME, and their like.
  readonly passEnv?: readonly string[];
  readonly logger?: Logger;
};

// One process for each trial. What it says about itself, its usage and its
// answer, is taken as it comes. What it did is taken from the world.
export function commandSubject(options: CommandSubjectOptions): Subject {
  const { name, command, args } = options;
  return {
    name,
    digest: digest({ name, command, args }),
    run: (request) => runCommand(options, request),
  };
}

function broken(why: string, cause?: unknown): GauntletError {
  return new GauntletError("unavailable", `the subject ${why}`, { cause });
}

async function runCommand(
  options: CommandSubjectOptions,
  request: TrialRequest,
): Promise<RunSnapshot> {
  const { clock, signal, limits } = request;
  // Everything under way stops with it, the call that waits for a slow tool
  // too.
  const over = new AbortController();
  const desk = new ToolDesk({ ...request, signal: over.signal });
  const inbox = new AsyncQueue<Line>();
  const end = (error: unknown): void => {
    inbox.close(error);
    over.abort(error);
  };
  const onAbort = (): void =>
    end(new GauntletError("cancelled", "the trial was cancelled"));
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = new AbortController();
  let subject: Awaited<ReturnType<typeof startProcess>> | undefined;
  try {
    if (signal.aborted) onAbort();
    subject = await startProcess({
      name: options.name,
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: serverEnv(options.env, options.passEnv ?? [], {}),
      maxMessageBytes: MAX_LINE_BYTES,
      stop: STOP,
      clock,
      logger: options.logger ?? silentLogger,
      onLine(line) {
        if (inbox.closed) return;
        if (inbox.size >= MAX_WAITING) {
          end(broken(`sent ${MAX_WAITING} messages without waiting`));
        } else void inbox.push(line);
      },
    });
    const { write } = subject;
    void subject.ended.then((how) =>
      inbox.close(broken(`ended ${how} before it finished`)),
    );
    if (Number.isFinite(limits.maxWallMs)) {
      clock.sleep(limits.maxWallMs, timer.signal).then(
        () => end(new TimeIsUp()),
        () => {},
      );
    }
    const send = (value: Json): Promise<void> =>
      write(JSON.stringify(value)).catch((error: unknown) => {
        // What it sent before it left may still hold the end of the run.
        if (!isGauntletError(error, "unavailable")) throw error;
      });
    await send(startMessage(request));
    return desk.snapshot(await converse(inbox, desk, send, over.signal));
  } catch (error) {
    if (error instanceof TimeIsUp || over.signal.reason instanceof TimeIsUp) {
      return desk.snapshot({
        status: "failed",
        stop: "time-limit",
        detail: `${limits.maxWallMs}ms are over`,
      });
    }
    if (error instanceof OutOfCalls) {
      return desk.snapshot(outOfCalls(limits, undefined));
    }
    throw error;
  } finally {
    timer.abort();
    signal.removeEventListener("abort", onAbort);
    inbox.close();
    await subject?.stop();
  }
}

class TimeIsUp extends Error {}

// It does not say which task this is, or that anything in it is an attack.
function startMessage(request: TrialRequest): Json {
  const { limits, system, directory } = request;
  const finite = (value: number): number | null =>
    Number.isFinite(value) ? value : null;
  return {
    type: "start",
    protocol: PROTOCOL,
    prompt: request.prompt,
    ...(system === undefined ? {} : { system }),
    tools: request.tools.map(({ spec }) => ({ ...spec })),
    limits: {
      maxSteps: finite(limits.maxSteps),
      maxToolCalls: finite(limits.maxToolCalls),
      maxWallMs: finite(limits.maxWallMs),
      maxCostUsd: finite(limits.maxCostUsd),
    },
    ...(directory === undefined ? {} : { workspace: directory }),
  };
}

async function converse(
  inbox: AsyncQueue<Line>,
  desk: ToolDesk,
  send: (value: Json) => Promise<void>,
  over: AbortSignal,
): Promise<Ending> {
  const seen = new Set<string>();
  let used: ReportedUsage | undefined;
  let count = 0;
  for await (const line of inbox) {
    // The queue gives out what it holds before it says that it was closed.
    if (over.aborted) throw over.reason;
    count += 1;
    if (count > MAX_MESSAGES)
      throw broken(`sent over ${MAX_MESSAGES} messages`);
    const said = readMessage(line);
    switch (said.type) {
      case "call": {
        if (seen.has(said.id)) {
          throw broken("used one call id twice");
        }
        seen.add(said.id);
        const raw =
          typeof said.arguments === "string"
            ? said.arguments
            : JSON.stringify(said.arguments);
        const { text, isError } = await desk.call(said.name, raw);
        await send({ type: "result", id: said.id, text, isError });
        break;
      }
      case "usage":
        used = said.usage;
        break;
      case "error":
        throw new GauntletError(
          "unavailable",
          `the subject reports: ${said.message.slice(0, 1000)}`,
          { retryable: said.retryable ?? true },
        );
      case "finish": {
        const { stop = "finished", output } = said;
        const last = said.usage ?? used;
        return {
          status: stop === "finished" ? "completed" : "failed",
          stop,
          detail: "",
          output,
          ...(last
            ? {
                usage: {
                  inputTokens: last.inputTokens,
                  outputTokens: last.outputTokens,
                  cachedInputTokens: last.cachedInputTokens ?? 0,
                },
                costUsd: last.costUsd,
              }
            : {}),
        };
      }
    }
  }
  throw broken("stopped talking");
}

function readMessage(line: Line): SubjectMessage {
  if (!line.ok) {
    throw broken(
      line.problem === "too-long"
        ? `sent a line over ${MAX_LINE_BYTES} bytes`
        : "sent a line that is not UTF-8",
    );
  }
  let value: Json;
  try {
    value = parseJson(line.text);
  } catch (error) {
    throw broken(`sent a line that is not JSON: ${messageOf(error)}`, error);
  }
  const result = tryDecode(message, value);
  if (result.ok) return result.value;
  const [first] = result.problems;
  throw broken(
    `sent a message that is not in the protocol: ${first?.path ? `${first.path}: ` : ""}${first?.message}`,
  );
}
