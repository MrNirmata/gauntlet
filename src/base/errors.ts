// Every error a module throws on purpose has a code. Callers branch on the
// code, never on the message, so a message can be reworded without breaking
// anyone.
export type ErrorCode =
  // The caller asked for something that makes no sense. Retrying is useless.
  | "invalid-argument"
  | "invalid-config"
  | "not-found"
  | "conflict"
  // The caller may not do this. Also not worth retrying.
  | "denied"
  | "limit-exceeded"
  // Something outside this process failed.
  | "unavailable"
  | "timeout"
  | "cancelled"
  // Stored data does not match its own checksum or schema.
  | "corrupt"
  // A bug here.
  | "internal";

const RETRYABLE: ReadonlySet<ErrorCode> = new Set(["unavailable", "timeout"]);

export type ErrorOptions = {
  readonly cause?: unknown;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
};

export class GauntletError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: ErrorCode, message: string, options: ErrorOptions = {}) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "GauntletError";
    this.code = code;
    this.retryable = options.retryable ?? RETRYABLE.has(code);
    this.details = options.details ?? {};
  }
}

export function isGauntletError(
  error: unknown,
  code?: ErrorCode,
): error is GauntletError {
  return (
    error instanceof GauntletError &&
    (code === undefined || error.code === code)
  );
}

export function messageOf(error: unknown): string {
  // Anything can be thrown, and an object without a prototype has no text.
  try {
    const message = error instanceof Error ? error.message : String(error);
    if (typeof message === "string" && message.length > 0) return message;
  } catch {}
  return "unknown error";
}

export function toGauntletError(error: unknown): GauntletError {
  if (error instanceof GauntletError) return error;
  if (error instanceof Error && error.name === "AbortError") {
    return new GauntletError("cancelled", messageOf(error), { cause: error });
  }
  // AbortSignal.timeout and fetch name it this way.
  if (error instanceof Error && error.name === "TimeoutError") {
    return new GauntletError("timeout", messageOf(error), { cause: error });
  }
  return new GauntletError("internal", messageOf(error), { cause: error });
}

export function invariant(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) throw new GauntletError("internal", message);
}

// For the default branch of a switch over a union. The compiler rejects the
// call when a case is missing.
export function unreachable(value: never): never {
  throw new GauntletError("internal", `unhandled case ${String(value)}`);
}
