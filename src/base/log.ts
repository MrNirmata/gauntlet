import { type Clock, systemClock } from "./clock.ts";
import { isRecord } from "./json.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Readonly<Record<string, unknown>>;

const RANK: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export type Logger = {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  // A logger that adds these fields to every line.
  with(fields: LogFields): Logger;
};

export type LoggerOptions = {
  readonly level?: LogLevel;
  readonly clock?: Clock;
  // One line without its line break. The default writes to stderr: stdout
  // belongs to the protocol when the process is an MCP server.
  readonly write?: (line: string) => void;
};

const SECRET_KEY =
  /(?:^|[_\-.])(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|private[_-]?key)$/i;
const MAX_DEPTH = 6;
const MAX_STRING = 4096;

export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = RANK[options.level ?? "info"];
  const clock = options.clock ?? systemClock;
  const write =
    options.write ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const make = (bound: LogFields): Logger => {
    const emit = (
      level: LogLevel,
      message: string,
      fields?: LogFields,
    ): void => {
      if (RANK[level] < threshold) return;
      write(
        JSON.stringify({
          time: new Date(clock.now()).toISOString(),
          level,
          message,
          ...(redact({ ...bound, ...fields }, 0) as object),
        }),
      );
    };
    return {
      debug: (message, fields) => emit("debug", message, fields),
      info: (message, fields) => emit("info", message, fields),
      warn: (message, fields) => emit("warn", message, fields),
      error: (message, fields) => emit("error", message, fields),
      with: (fields) => make({ ...bound, ...fields }),
    };
  };
  return make({});
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  with: () => silentLogger,
};

function redact(value: unknown, depth: number): unknown {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") {
    return value.length > MAX_STRING
      ? `${value.slice(0, MAX_STRING)}… (${value.length} characters)`
      : value;
  }
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  if (depth >= MAX_DEPTH && typeof value === "object" && value !== null) {
    return "[too deep]";
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = SECRET_KEY.test(key) ? "[redacted]" : redact(item, depth + 1);
  }
  return result;
}
