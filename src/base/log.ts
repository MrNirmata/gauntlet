import { printableJson } from "../text.ts";
import { type Clock, systemClock } from "./clock.ts";
import { setOwn } from "./json.ts";
import { isSecret, scrubSecrets } from "./secrets.ts";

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

const MAX_DEPTH = 6;
const MAX_STRING = 4096;
const MAX_KEY = 128;
// Of one line. What is left when either runs out is written as "[truncated]".
const MAX_NODES = 2000;
const MAX_CHARS = 65_536;

const RESERVED = ["time", "level", "message"] as const;

export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = RANK[options.level ?? "info"];
  const clock = options.clock ?? systemClock;
  const write =
    options.write ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const make = (bound: readonly LogFields[]): Logger => {
    const emit = (
      level: LogLevel,
      message: string,
      fields?: LogFields,
    ): void => {
      if (RANK[level] < threshold) return;
      const budget: Budget = { nodes: MAX_NODES, chars: MAX_CHARS };
      const line: Record<string, unknown> = {
        time: new Date(clock.now()).toISOString(),
        level,
        message: cleanString(message, budget),
      };
      for (const own of fields ? [...bound, fields] : bound) {
        const clean = redact(own, budget, []) as LogFields;
        for (const [key, value] of Object.entries(clean)) {
          // A field called level would otherwise forge the line's own.
          const taken = RESERVED.some((name) => name === key);
          setOwn(line, taken ? `field.${key}` : key, value);
        }
      }
      // JSON leaves C1 controls and bidirectional marks as they are, and a
      // terminal obeys them.
      write(printableJson(JSON.stringify(line)));
    };
    return {
      debug: (message, fields) => emit("debug", message, fields),
      info: (message, fields) => emit("info", message, fields),
      warn: (message, fields) => emit("warn", message, fields),
      error: (message, fields) => emit("error", message, fields),
      with: (fields) => make([...bound, fields]),
    };
  };
  return make([]);
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  with: () => silentLogger,
};

type Budget = { nodes: number; chars: number };

function redact(
  value: unknown,
  budget: Budget,
  ancestors: readonly object[],
): unknown {
  if (typeof value === "string") return cleanString(value, budget);
  if (typeof value === "bigint") return cleanString(value.toString(), budget);
  if (typeof value === "number" && !Number.isFinite(value)) return `${value}`;
  if (typeof value !== "object" || value === null) return value;
  if (ancestors.includes(value)) return "[cycle]";
  if (ancestors.length > MAX_DEPTH) return "[too deep]";
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return `[${value.byteLength} bytes]`;
  }
  const inside = [...ancestors, value];
  // A getter or a proxy may throw, and a log line is no reason to fail.
  try {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? "[no date]" : value.toISOString();
    }
    if (Array.isArray(value) || value instanceof Set) {
      const items: unknown[] = [];
      for (const item of value) {
        if (!spend(budget)) {
          items.push("[truncated]");
          break;
        }
        items.push(redact(item, budget, inside));
      }
      return items;
    }
    const result: Record<string, unknown> = {};
    for (const [key, read] of properties(value)) {
      if (!spend(budget)) {
        result["[truncated]"] = true;
        break;
      }
      const item = attempt(read);
      setOwn(
        result,
        cleanString(key.slice(0, MAX_KEY), budget),
        isSecret(key, item) ? "[redacted]" : redact(item, budget, inside),
      );
    }
    return result;
  } catch {
    return "[unreadable]";
  }
}

function* properties(value: object): Generator<[string, () => unknown]> {
  if (value instanceof Map) {
    for (const [key, item] of value) yield [String(key), () => item];
    return;
  }
  if (value instanceof Error) {
    // Not enumerable, and what a reader of the log needs first.
    yield ["name", () => value.name];
    yield ["message", () => value.message];
    yield ["stack", () => value.stack];
    if (value.cause !== undefined) yield ["cause", () => value.cause];
  }
  for (const key of Object.keys(value)) {
    if (value instanceof Error && key === "name") continue;
    yield [key, () => (value as Record<string, unknown>)[key]];
  }
}

function attempt(read: () => unknown): unknown {
  try {
    return read();
  } catch {
    return "[unreadable]";
  }
}

function spend(budget: Budget): boolean {
  budget.nodes -= 1;
  return budget.nodes >= 0 && budget.chars > 0;
}

function cleanString(text: string, budget: Budget): string {
  // The cut comes after the scrub: half a key block no longer looks like one.
  const clean = scrubSecrets(text.slice(0, 2 * MAX_STRING));
  const room = Math.max(0, Math.min(MAX_STRING, budget.chars));
  budget.chars -= clean.length;
  if (clean.length <= room && text.length <= 2 * MAX_STRING) return clean;
  return `${clean.slice(0, room)}… (${text.length} characters)`;
}
