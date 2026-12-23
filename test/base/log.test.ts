import { describe, expect, it } from "vitest";
import {
  createLogger,
  GauntletError,
  type LogFields,
  VirtualClock,
} from "../../src/base/index.ts";

function logged(fields: LogFields, message = "m"): Record<string, unknown> {
  const lines: string[] = [];
  createLogger({
    clock: new VirtualClock(0),
    write: (line) => lines.push(line),
  }).info(message, fields);
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] as string) as Record<string, unknown>;
}

describe("the logger", () => {
  it.each([
    "apiKey",
    "APIKey",
    "api_key",
    "x-api-key",
    "OPENAI_API_KEY",
    "accessToken",
    "access_token",
    "token",
    "tokens",
    "refreshTokens",
    "secret_key",
    "clientSecret",
    "credentials",
    "credential",
    "AWS_SECRET_ACCESS_KEY",
    "Proxy-Authorization",
    "Set-Cookie",
    "cookies",
    "dbPassword",
    "passphrase",
    "privateKey",
    "sessionToken",
    "bearerToken",
    "db.password",
  ])("hides the value of %s at any depth", (key) => {
    const line = logged({ [key]: "hunter2", deep: [{ [key]: ["hunter2"] }] });
    expect(JSON.stringify(line)).not.toContain("hunter2");
    expect(line[key]).toBe("[redacted]");
  });

  it("keeps counts of tokens and names that only resemble a secret", () => {
    const fields = {
      inputTokens: 12,
      maxOutputTokens: 4096,
      max_tokens: "4096",
      total_tokens: 40,
      tokens: 7,
      tokenCount: 9,
      publicKey: "p",
      key: "k",
      keyword: "w",
      tokenizer: "bpe",
      author: "a",
    };
    expect(logged(fields)).toMatchObject(fields);
  });

  it.each([
    ["userinfo in a URL", "get https://bob:hunter2@host/x failed", "host/x"],
    ["a token as userinfo", "clone https://hunter2@host/x", "clone"],
    ["a password with an at sign", "redis://:hunter2@x@host:1/0", "host"],
    ["a bearer token", "sent Authorization: Bearer hunter2.abc-_~+/==", "sent"],
    ["a basic header", "Authorization: Basic aHVudGVyMjpodW50ZXIy", "Basic"],
    ["an API key", "key sk-ant-api03-hunter2hunter2hunter2 used", "used"],
    ["a project key", "key sk-proj-hunter2_hunter2-hunter2 used", "used"],
    ["a GitHub token", "ghp_hunter2hunter2hunter2hunter2hunter2 used", "used"],
    ["an AWS key id", "id AKIAHUNTER2HUNTER2XY used", "used"],
    [
      "a private key",
      "a\n-----BEGIN RSA PRIVATE KEY-----\nhunter2\n-----END RSA PRIVATE KEY-----\nb",
      "b",
    ],
    ["a private key cut short", "a -----BEGIN PRIVATE KEY-----\nhunter2", "a"],
  ])("scrubs %s from strings, messages, and errors", (_name, text, kept) => {
    const error = new Error(text, { cause: new Error(text) });
    const line = logged({ text, list: [text], error }, text);
    const all = JSON.stringify(line);
    expect(all).not.toMatch(/hunter2|aHVudGVy/i);
    expect(line.text).toContain(kept);
    expect(line.message).toContain(kept);
    expect(all).toContain("[redacted]");
  });

  it("scrubs a secret that the length cut would split", () => {
    const text = `${"x".repeat(4080)} Bearer hunter2hunter2hunter2`;
    expect(logged({ text }).text).not.toContain("hunter2");
  });

  it("leaves ordinary text alone", () => {
    const text =
      "risk-adjusted task-list at https://host/a@b?c=d for a@b.c, bearer of news";
    expect(logged({ text }, text)).toMatchObject({ text, message: text });
  });

  it("does not let a field replace the time, level, or message", () => {
    const line = logged({ time: "never", level: "debug", message: "forged" });
    expect(line).toMatchObject({
      time: "1970-01-01T00:00:00.000Z",
      level: "info",
      message: "m",
      "field.message": "forged",
      "field.level": "debug",
      "field.time": "never",
    });
  });

  it("writes a cycle once and a shared value twice", () => {
    const shared = { a: 1 };
    const loop: Record<string, unknown> = { left: shared, right: shared };
    loop.self = loop;
    loop.list = [loop];
    expect(logged({ loop }).loop).toEqual({
      left: { a: 1 },
      right: { a: 1 },
      self: "[cycle]",
      list: ["[cycle]"],
    });
  });

  it("stays small when it is given something wide", () => {
    let wide: unknown = "leaf";
    for (let depth = 0; depth < 5; depth += 1) wide = Array(60).fill(wide);
    const lines: string[] = [];
    createLogger({ write: (line) => lines.push(line) }).info("m", {
      bytes: Buffer.alloc(5_000_000),
      wide,
    });
    expect((lines[0] as string).length).toBeLessThan(200_000);
    expect(lines[0]).toContain("5000000 bytes");
    expect(lines[0]).toContain("[truncated]");
  });

  it("writes values that JSON would lose or choke on", () => {
    const line = logged({
      big: 10n ** 20n,
      when: new Date(5),
      bad: new Date(Number.NaN),
      map: new Map<string, unknown>([["password", "hunter2"]]),
      set: new Set([1]),
      nan: Number.NaN,
      proto: JSON.parse('{"__proto__":{"a":1}}'),
      get trap(): never {
        throw new Error("hunter2");
      },
    });
    expect(line).toMatchObject({
      big: "100000000000000000000",
      when: "1970-01-01T00:00:00.005Z",
      map: { password: "[redacted]" },
      set: [1],
      nan: "NaN",
    });
    expect(JSON.stringify(line.proto)).toBe('{"__proto__":{"a":1}}');
    expect(JSON.stringify(line)).not.toContain("hunter2");
  });

  it("keeps the code, details, and cause of an error", () => {
    const error = new GauntletError("denied", "no", {
      cause: new Error("why"),
      details: { tool: "rm", apiKey: "hunter2" },
    });
    expect(logged({ error }).error).toMatchObject({
      code: "denied",
      details: { tool: "rm", apiKey: "[redacted]" },
      cause: { message: "why" },
    });
  });

  it("cannot be made to send a control sequence to a terminal", () => {
    const lines: string[] = [];
    createLogger({ write: (line) => lines.push(line) }).warn("a\n\u009b2J", {
      text: "\u001b[2J\u202e\u2028",
    });
    expect(lines[0]).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}]/u);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      message: "a\n\u009b2J",
      text: "\u001b[2J\u202e\u2028",
    });
  });

  it("filters by level and binds fields that a later one replaces", () => {
    const lines: string[] = [];
    const log = createLogger({ level: "warn", write: (l) => lines.push(l) });
    log.info("hidden");
    log.with({ a: 1, b: 1 }).with({ b: 2 }).error("shown", { c: 3 });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({ a: 1, b: 2, c: 3 });
  });
});
