import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/index.ts";
import {
  bundledPrices,
  costFrom,
  type Fetch,
  type ModelSpec,
  type ModelUsage,
  modelFromConfig,
  parsePrices,
} from "../../src/models/index.ts";
import { KEY, REQUEST } from "./wire-server.ts";

const ENV = { ANTHROPIC_API_KEY: KEY, OPENAI_API_KEY: KEY, OTHER_KEY: "other" };

// Where a spec sends a request, and with which key.
async function destination(spec: string | ModelSpec) {
  let seen: { url: string; key: string | null; body: string } | undefined;
  const spy: Fetch = async (url, init) => {
    const headers = new Headers(init.headers);
    seen = { url, key: headers.get("authorization"), body: String(init.body) };
    return new Response("", { status: 500 });
  };
  const client = modelFromConfig(spec, ENV, {
    fetch: spy,
    clock: new VirtualClock(),
  });
  await client.generate(REQUEST).catch(() => {});
  return seen;
}

const build = (spec: unknown) =>
  modelFromConfig(spec as ModelSpec, ENV, {
    fetch: async () => new Response(),
    clock: new VirtualClock(),
  });

const usage = (more: Partial<ModelUsage>): ModelUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  ...more,
});

describe("modelFromConfig", () => {
  it("sends each provider to its own API", async () => {
    expect((await destination("anthropic/claude-opus-5-6"))?.url).toBe(
      "https://api.anthropic.com/v1/messages",
    );
    expect((await destination("openai/gpt-4.1"))?.url).toBe(
      "https://api.openai.com/v1/responses",
    );
    const chat = await destination({ model: "openai/gpt-4.1", api: "chat" });
    expect(chat?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(chat?.body).toContain("max_completion_tokens");
  });

  it("keeps slashes in the model name of a compatible server", async () => {
    const seen = await destination({
      model: "openai-compatible/meta/llama-3",
      baseUrl: "http://localhost:8000/v1/",
    });
    expect(seen?.url).toBe("http://localhost:8000/v1/chat/completions");
    expect(seen?.key).toBeNull();
    expect(JSON.parse(seen?.body ?? "")).toMatchObject({
      model: "meta/llama-3",
      max_tokens: 100,
    });
  });

  it("does not hand the key of a provider to another host", async () => {
    const baseUrl = "https://proxy.example";
    expect(() => build({ model: "openai/x", baseUrl })).toThrowError(
      /needs an apiKeyEnv/,
    );
    const model = "openai/x";
    const seen = await destination({ model, baseUrl, apiKeyEnv: "OTHER_KEY" });
    expect(seen?.key).toBe("Bearer other");
  });

  it.each([
    ["gpt-4", /is not one of/],
    ["mistral/x", /is not one of/],
    ["constructor/x", /is not one of/],
    ["openai/", /is not one of/],
    [{ model: "openai-compatible/x" }, /needs a baseUrl/],
    [{ model: "openai/x", apiKeyEnv: "MISSING" }, /MISSING is not set/],
    [{ model: "openai/x", apiKey: KEY }, /name a variable with apiKeyEnv/],
    [{ model: "openai/x", basUrl: "x" }, /unknown field "basUrl"/],
    [{ model: "openai/x", api: "legacy" }, /"chat" or "responses"/],
    [{ model: "anthropic/x", api: "chat" }, /api is for openai/],
    [{ model: "openai/x", eagerInputStreaming: false }, /are for anthropic/],
    [
      {
        model: "openai-compatible/x",
        baseUrl: "http://gpu.example",
        apiKeyEnv: "OTHER_KEY",
      },
      /without TLS/,
    ],
    [
      { model: "openai-compatible/x", baseUrl: "https://u:hunter2@h.example" },
      /cannot hold a user/,
    ],
    [{ model: "openai-compatible/x", baseUrl: "file:///etc" }, /https:/],
  ])("refuses %j", (spec, message) => {
    let text = "";
    try {
      build(spec);
    } catch (error) {
      text = String(error);
    }
    expect(text).toMatch(message);
    expect(text).not.toMatch(/hunter2|sk-test/);
  });

  it("uses the list price only where the list price is paid", () => {
    const million = usage({ outputTokens: 1_000_000 });
    const cost = (spec: unknown) => build(spec).cost(million);
    const model = "openai/gpt-4.1";
    expect(cost(model)).toBe(8);
    expect(cost({ model, extraBody: { reasoning: { effort: "low" } } })).toBe(
      8,
    );
    expect(
      cost({ model, extraBody: { service_tier: "priority" } }),
    ).toBeUndefined();
    expect(
      cost({ model, baseUrl: "https://eu.example", apiKeyEnv: "OTHER_KEY" }),
    ).toBeUndefined();
  });
});

describe("prices", () => {
  it("prices every kind of token on its own", () => {
    // By hand: 1000 plain at 4, 2000 read at 0.2, 3000 written at 5, and 500
    // out at 20 are 0.004 + 0.0004 + 0.015 + 0.01.
    const cost = costFrom(bundledPrices, "anthropic", "claude-opus-5-6");
    const spent = usage({
      inputTokens: 6000,
      cachedInputTokens: 2000,
      cacheWriteInputTokens: 3000,
      outputTokens: 500,
    });
    expect(cost(spent)).toBeCloseTo(0.0294, 12);
  });

  it("goes by the length of the whole prompt for the tier", () => {
    const cost = costFrom(bundledPrices, "anthropic", "claude-haiku-5-5");
    const prompt = (inputTokens: number) =>
      cost(usage({ inputTokens, cachedInputTokens: inputTokens - 10 }));
    expect(prompt(100_000)).toBeCloseTo((10 * 0.1 + 99_990 * 0.01) / 1e6, 12);
    expect(prompt(100_001)).toBeCloseTo((10 * 0.5 + 99_991 * 0.05) / 1e6, 12);
  });

  it("does not know what it has no price for", () => {
    const table = parsePrices({
      entries: [
        {
          provider: "p",
          model: "m",
          asOf: "2026-01-01",
          source: "contract",
          tiers: [{ maxInputTokens: 10, input: 1, output: 1 }],
        },
      ],
    });
    const cost = costFrom(table, "p", "m");
    expect(cost(usage({ inputTokens: 10 }))).toBeCloseTo(1e-5, 12);
    for (const spent of [
      { inputTokens: 11 },
      { inputTokens: 5, cachedInputTokens: 1 },
      { inputTokens: 5, cacheWriteInputTokens: 1 },
      // More cached than there is.
      { inputTokens: 1, cachedInputTokens: 2 },
      { inputTokens: Number.NaN },
    ]) {
      expect(cost(usage(spent)), JSON.stringify(spent)).toBeUndefined();
    }
    expect(costFrom(table, "p", "other")(usage({}))).toBeUndefined();
  });

  it("refuses a table with an entry nobody can check", () => {
    const entry = {
      provider: "p",
      model: "m",
      asOf: "2026-01-01",
      source: "x",
      tiers: [{ input: 1, output: 1 }],
    };
    const tier = { input: 1, output: 1 };
    const bad: [unknown, RegExp][] = [
      [{ ...entry, asOf: undefined }, /no date/],
      [{ ...entry, source: "" }, /no source/],
      [{ ...entry, tiers: [] }, /no tiers/],
      [{ ...entry, tiers: [{ input: -1, output: 1 }] }, /bad input/],
      [{ ...entry, tiers: [{ input: 1 }] }, /without input and output/],
      [{ ...entry, tiers: [tier, { ...tier, maxInputTokens: 5 }] }, /order/],
    ];
    for (const [item, message] of bad) {
      expect(() => parsePrices({ entries: [item] })).toThrowError(message);
    }
    expect(() => parsePrices({ entries: [entry, entry] })).toThrowError(
      /twice/,
    );
  });
});
