import { GauntletError } from "../base/errors.ts";
import { isRecord } from "../base/json.ts";
import type { ModelUsage } from "./parts.ts";
import bundled from "./prices.json" with { type: "json" };
import type { Usage } from "./types.ts";

export type CostFunction = (usage: Usage) => number | undefined;

// US dollars for a million tokens.
export type PriceTier = {
  // The longest prompt this tier is for, cached tokens included. The last
  // tier has none when the price has no upper end.
  readonly maxInputTokens?: number;
  readonly input: number;
  readonly output: number;
  // Left out when the page lists no such price.
  readonly cachedInput?: number;
  readonly cacheWrite?: number;
};

export type PriceEntry = {
  readonly provider: string;
  readonly model: string;
  // The day somebody read it off the page.
  readonly asOf: string;
  readonly source: string;
  // By length of prompt, shortest first.
  readonly tiers: readonly PriceTier[];
};

export type PriceTable = { readonly entries: readonly PriceEntry[] };

export const bundledPrices: PriceTable = parsePrices(bundled);

export function parsePrices(value: unknown): PriceTable {
  const refuse = (where: string, problem: string): never => {
    throw new GauntletError("invalid-config", `prices: ${where} ${problem}`);
  };
  if (!isRecord(value) || !Array.isArray(value.entries)) {
    return refuse("the table", "has no list of entries");
  }
  const seen = new Set<string>();
  const entries = value.entries.map((entry: unknown, index): PriceEntry => {
    if (!isRecord(entry)) return refuse(`entry ${index}`, "is not an object");
    const { provider, model, asOf, source, tiers } = entry;
    if (typeof provider !== "string" || typeof model !== "string") {
      return refuse(`entry ${index}`, "names no provider and model");
    }
    const name = `${provider}/${model}`;
    if (seen.has(name)) refuse(name, "is there twice");
    seen.add(name);
    if (typeof asOf !== "string" || !/^\d{4}-\d\d-\d\d$/.test(asOf)) {
      return refuse(name, "has no date (asOf, YYYY-MM-DD)");
    }
    if (typeof source !== "string" || source === "") {
      return refuse(name, "has no source");
    }
    if (!Array.isArray(tiers) || tiers.length === 0) {
      return refuse(name, "has no tiers");
    }
    let reach = 0;
    const parsed = tiers.map((tier: unknown): PriceTier => {
      if (!isRecord(tier)) return refuse(name, "has a tier that is no object");
      const price = (key: string): number | undefined => {
        const amount = tier[key];
        if (amount === undefined) return undefined;
        if (
          typeof amount !== "number" ||
          !Number.isFinite(amount) ||
          amount < 0
        ) {
          return refuse(name, `has a bad ${key}`);
        }
        return amount;
      };
      const input = price("input");
      const output = price("output");
      if (input === undefined || output === undefined) {
        return refuse(name, "has a tier without input and output");
      }
      const limit = price("maxInputTokens");
      if ((limit ?? Number.POSITIVE_INFINITY) <= reach) {
        refuse(name, "has tiers out of order");
      }
      reach = limit ?? Number.POSITIVE_INFINITY;
      const cachedInput = price("cachedInput");
      const cacheWrite = price("cacheWrite");
      return {
        ...(limit === undefined ? {} : { maxInputTokens: limit }),
        input,
        output,
        ...(cachedInput === undefined ? {} : { cachedInput }),
        ...(cacheWrite === undefined ? {} : { cacheWrite }),
      };
    });
    return { provider, model, asOf, source, tiers: parsed };
  });
  return { entries };
}

// undefined for a model that is not in the table, and for tokens of a kind
// the table has no price for. The usage has to be that of one response: a
// tier goes by the length of one prompt.
export function costFrom(
  table: PriceTable,
  provider: string,
  model: string,
): CostFunction {
  const entry = table.entries.find(
    (item) => item.provider === provider && item.model === model,
  );
  return (usage: ModelUsage) => {
    const { inputTokens, outputTokens, cachedInputTokens } = usage;
    const written = usage.cacheWriteInputTokens ?? 0;
    const plain = inputTokens - cachedInputTokens - written;
    if (!(plain >= 0) || !(outputTokens >= 0)) return undefined;
    const tier = entry?.tiers.find(
      (item) => inputTokens <= (item.maxInputTokens ?? Infinity),
    );
    if (!tier) return undefined;
    const cached = share(cachedInputTokens, tier.cachedInput);
    const write = share(written, tier.cacheWrite);
    if (cached === undefined || write === undefined) return undefined;
    return (
      (plain * tier.input + cached + write + outputTokens * tier.output) / 1e6
    );
  };
}

function share(tokens: number, price: number | undefined): number | undefined {
  return tokens === 0 ? 0 : price === undefined ? undefined : tokens * price;
}
