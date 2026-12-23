import type { Clock } from "../base/clock.ts";
import { type ErrorCode, GauntletError } from "../base/errors.ts";
import { JsonText } from "./json-text.ts";

// What went wrong, finer than an ErrorCode. It is details.kind on every
// error a client throws.
export type FailureKind =
  | "bad-request"
  | "context-length"
  | "request-too-large"
  | "auth"
  | "quota"
  | "not-found"
  | "conflict"
  | "rate-limit"
  | "overloaded"
  | "server"
  | "server-timeout"
  | "redirect"
  // No answer, or the connection broke during one.
  | "network"
  // An answer that is not what the API says it sends.
  | "protocol"
  | "truncated-stream"
  | "response-too-large"
  | "first-byte-timeout"
  | "idle-timeout"
  | "total-timeout"
  | "circuit-open"
  | "queue-full";

export const MAX_ERROR_TEXT = 500;
const MAX_ERROR_FIELD = 100;
// Shorter than this it is a placeholder such as EMPTY, which local servers
// take for a key, and replacing it would eat ordinary words.
export const MIN_SECRET = 8;

// Replaces before it cuts. The other way round, a key that crosses the limit
// is left there by its first half.
export function scrub(
  text: string,
  secrets: readonly string[],
  limit: number = MAX_ERROR_TEXT,
): string {
  let clean = text;
  for (const secret of secrets) {
    if (secret.length < MIN_SECRET) continue;
    // Inside JSON text a quote or a line end in it is written another way.
    for (const form of [secret, JSON.stringify(secret).slice(1, -1)]) {
      clean = clean.replaceAll(form, "[redacted]");
    }
  }
  return clean.length > limit
    ? `${clean.slice(0, limit)}... (${clean.length} characters)`
    : clean;
}

export type Reporter = {
  readonly provider: string;
  readonly secrets: readonly string[];
};

export function failure(
  reporter: Reporter,
  code: ErrorCode,
  kind: FailureKind,
  message: string,
  more: {
    readonly retryable?: boolean;
    readonly details?: Readonly<Record<string, unknown>>;
  } = {},
): GauntletError {
  return new GauntletError(
    code,
    `${reporter.provider}: ${scrub(message, reporter.secrets)}`,
    {
      ...(more.retryable === undefined ? {} : { retryable: more.retryable }),
      details: { ...more.details, provider: reporter.provider, kind },
    },
  );
}

// What a provider says about an error, in a body or in the middle of a
// stream.
export type ProviderError = {
  readonly status: number | undefined;
  readonly type: string | undefined;
  readonly code: string | undefined;
  readonly message: string;
};

// An error inside a stream comes with a 200. Its type says which status it
// would have had.
const STATUS_OF: ReadonlyMap<string, number> = new Map(
  Object.entries({
    invalid_request_error: 400,
    invalid_prompt: 400,
    context_length_exceeded: 400,
    authentication_error: 401,
    billing_error: 402,
    permission_error: 403,
    not_found_error: 404,
    conflict_error: 409,
    request_too_large: 413,
    rate_limit_error: 429,
    rate_limit_exceeded: 429,
    insufficient_quota: 429,
    api_error: 500,
    server_error: 500,
    timeout_error: 504,
    overloaded_error: 529,
  }),
);

// A spent budget answers 429 as a rate limit does, and waiting does not help.
const QUOTA = /insufficient_quota|spend_limit|credit_balance|billing_error/;

// OpenAI has a code for it. Anthropic and the servers that copy OpenAI's
// format say it only in the message, so the message is read, and only on a
// 400.
const CONTEXT_LENGTH =
  /prompt is too long|maximum context length|context length exceeded|exceeds? the (?:available |model's )?context/i;

export function classify(error: ProviderError): {
  readonly code: ErrorCode;
  readonly kind: FailureKind;
  readonly retryable: boolean;
} {
  const names = `${error.type ?? ""} ${error.code ?? ""}`;
  const status =
    error.status ??
    STATUS_OF.get(error.code ?? "") ??
    STATUS_OF.get(error.type ?? "") ??
    500;
  if (status === 402 || QUOTA.test(names)) {
    return { code: "limit-exceeded", kind: "quota", retryable: false };
  }
  if (status >= 300 && status < 400) {
    return { code: "invalid-config", kind: "redirect", retryable: false };
  }
  switch (status) {
    case 401:
    case 403:
      return { code: "denied", kind: "auth", retryable: false };
    case 404:
      return { code: "not-found", kind: "not-found", retryable: false };
    case 408:
    case 504:
      return { code: "timeout", kind: "server-timeout", retryable: true };
    case 409:
      return { code: "conflict", kind: "conflict", retryable: true };
    case 413:
      return {
        code: "limit-exceeded",
        kind: "request-too-large",
        retryable: false,
      };
    case 429:
      return { code: "unavailable", kind: "rate-limit", retryable: true };
    case 503:
    case 529:
      return { code: "unavailable", kind: "overloaded", retryable: true };
  }
  if (status >= 500) {
    return { code: "unavailable", kind: "server", retryable: true };
  }
  if (
    names.includes("context_length_exceeded") ||
    CONTEXT_LENGTH.test(error.message)
  ) {
    return {
      code: "limit-exceeded",
      kind: "context-length",
      retryable: false,
    };
  }
  return { code: "invalid-argument", kind: "bad-request", retryable: false };
}

export function providerFailure(
  reporter: Reporter,
  error: ProviderError,
  headers?: { readonly values: Headers; readonly clock: Clock },
): GauntletError {
  const { code, kind, retryable } = classify(error);
  const field = (text: string | null | undefined): string | undefined =>
    text ? scrub(text, reporter.secrets, MAX_ERROR_FIELD) : undefined;
  const type = field(error.type);
  const providerCode = field(error.code);
  const requestId = field(
    headers?.values.get("request-id") ?? headers?.values.get("x-request-id"),
  );
  const retryAfterMs = headers && retryAfter(headers.values, headers.clock);
  // Both providers send this header and say to follow it over the status.
  const advice = headers?.values.get("x-should-retry");
  const what = [error.status ?? "an error in the stream", type, providerCode];
  return failure(
    reporter,
    code,
    kind,
    `answered ${what.filter((part) => part !== undefined).join(" ")}: ${error.message || "no message"}`,
    {
      retryable:
        advice === "true" ? true : advice === "false" ? false : retryable,
      details: {
        ...(error.status === undefined ? {} : { status: error.status }),
        ...(type === undefined ? {} : { type }),
        ...(providerCode === undefined ? {} : { providerCode }),
        ...(requestId === undefined ? {} : { requestId }),
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      },
    },
  );
}

// {"error": {"type", "code", "message"}} at both providers. A code can be a
// number: servers that copy the format put the status there.
export function readProviderError(
  body: string,
  status: number | undefined,
): ProviderError {
  const plain = { status, type: undefined, code: undefined, message: body };
  let root: JsonText;
  try {
    root = JsonText.parse(body);
  } catch {
    return plain;
  }
  return root.kind === "object" ? errorFields(root, status) : plain;
}

export function errorFields(
  root: JsonText,
  status: number | undefined,
): ProviderError {
  const inner = field(root, "error");
  // Ollama and others answer {"error": "text"}.
  const holder = inner?.kind === "object" ? inner : root;
  const details = field(holder, "details");
  const code =
    details?.kind === "object"
      ? (field(details, "error_code") ?? field(holder, "code"))
      : field(holder, "code");
  const type = field(holder, "type");
  const message =
    inner?.kind === "string" ? inner : (field(holder, "message") ?? undefined);
  const numeric = code?.kind === "number" ? Number(code.raw) : undefined;
  return {
    status:
      status ??
      (numeric !== undefined && numeric >= 400 && numeric < 600
        ? numeric
        : undefined),
    type: type?.kind === "string" ? type.string() : undefined,
    code: code?.kind === "string" ? code.string() : code?.raw,
    message: message?.kind === "string" ? message.string() : root.raw,
  };
}

// An error body is read for what can be had from it. A field with an odd
// type, or one that is there twice, must not replace the error with another.
function field(node: JsonText, key: string): JsonText | undefined {
  const entry = node.entries().findLast((item) => item.key === key);
  return entry?.value.kind === "null" ? undefined : entry?.value;
}

function retryAfter(headers: Headers, clock: Clock): number | undefined {
  const ms = headers.get("retry-after-ms");
  if (ms !== null && /^\d+(?:\.\d+)?$/.test(ms)) return Math.ceil(Number(ms));
  const value = headers.get("retry-after")?.trim();
  if (value === undefined) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  const date = parseHttpDate(value, clock.now());
  return date === undefined ? undefined : Math.max(0, date - clock.now());
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const TIME = "(\\d\\d):(\\d\\d):(\\d\\d)";
const IMF = new RegExp(
  `^[A-Z][a-z]{2}, (\\d\\d) ([A-Z][a-z]{2}) (\\d{4}) ${TIME} GMT$`,
);
const RFC850 = new RegExp(
  `^[A-Z][a-z]+, (\\d\\d)-([A-Z][a-z]{2})-(\\d\\d) ${TIME} GMT$`,
);
const ASCTIME = new RegExp(
  `^[A-Z][a-z]{2} ([A-Z][a-z]{2}) ([ \\d]\\d) ${TIME} (\\d{4})$`,
);

// RFC 9110 section 5.6.7: one form to write and three to accept. Date.parse
// takes far more than these, and reads the asctime form as local time.
export function parseHttpDate(text: string, now: number): number | undefined {
  const asctime = ASCTIME.exec(text);
  const match = asctime
    ? [asctime[2], asctime[1], asctime[6], asctime[3], asctime[4], asctime[5]]
    : (IMF.exec(text) ?? RFC850.exec(text))?.slice(1);
  if (!match) return undefined;
  const [day, name, yearText, hour, minute, second] = match;
  const month = MONTHS.indexOf(name ?? "");
  if (month === -1) return undefined;
  let year = Number(yearText);
  if (yearText?.length === 2) {
    // Two digits are the nearest year that is not more than 50 ahead.
    const current = new Date(now).getUTCFullYear();
    year += Math.floor(current / 100) * 100;
    if (year > current + 50) year -= 100;
  }
  return Date.UTC(
    year,
    month,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
}
