// Stand-in for logFileOperation.
// The real function is https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/telemetry/loggers.ts
// lines 212-233. It emits OpenTelemetry and Clearcut. It does not change the
// tool result. This run does not emit.

export function logFileOperation(_config: unknown, _event: unknown): void {}
