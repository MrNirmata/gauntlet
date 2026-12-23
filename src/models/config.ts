import type { Clock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import { isRecord, type JsonObject } from "../base/json.ts";
import { anthropicClient } from "./anthropic.ts";
import type { Fetch } from "./http.ts";
import { openAiChatClient } from "./openai-chat.ts";
import { openAiResponsesClient } from "./openai-responses.ts";
import { bundledPrices, costFrom, type PriceTable } from "./prices.ts";
import type { ModelClient } from "./types.ts";
import type { ClientOptions } from "./wire.ts";

export type ModelSpec = {
  // provider/model. The provider is anthropic, openai, or openai-compatible,
  // and the model is everything after the first slash.
  readonly model: string;
  readonly baseUrl?: string;
  // The name of the variable, never the key.
  readonly apiKeyEnv?: string;
  // For openai "responses", for openai-compatible "chat".
  readonly api?: "chat" | "responses";
  // For anthropic: the anthropic-version header.
  readonly apiVersion?: string;
  // For anthropic: see AnthropicOptions.
  readonly eagerInputStreaming?: boolean;
  // Sends the key without TLS to a host other than this machine.
  readonly allowHttp?: boolean;
  readonly extraBody?: JsonObject;
};

export type ModelDeps = {
  readonly fetch: Fetch;
  readonly clock: Clock;
  // Instead of the bundled table, which holds the list price of the two APIs.
  // It is not used with a baseUrl, or with an extraBody field that can change
  // the price.
  readonly prices?: PriceTable;
};

const PROVIDERS = {
  anthropic: {
    baseUrl: "https://api.anthropic.com",
    apiKeyEnv: "ANTHROPIC_API_KEY",
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
  },
  "openai-compatible": { baseUrl: undefined, apiKeyEnv: undefined },
} as const;

// A service tier, a region, or a cache lifetime has another price. This is the
// list of what does not, so that a new field makes the cost unknown and not
// wrong.
const PRICE_NEUTRAL: readonly string[] = [
  "metadata",
  "output_config",
  "parallel_tool_calls",
  "reasoning",
  "reasoning_effort",
  "thinking",
  "tool_choice",
  "top_p",
];

const FIELDS: Readonly<Record<string, "string" | "boolean" | "object">> = {
  model: "string",
  baseUrl: "string",
  apiKeyEnv: "string",
  api: "string",
  apiVersion: "string",
  eagerInputStreaming: "boolean",
  allowHttp: "boolean",
  extraBody: "object",
};

export function modelFromConfig(
  input: string | ModelSpec,
  env: Readonly<Record<string, string | undefined>>,
  deps: ModelDeps,
): ModelClient {
  const spec = checkSpec(typeof input === "string" ? { model: input } : input);
  const slash = spec.model.indexOf("/");
  const provider = spec.model.slice(0, Math.max(0, slash));
  const model = spec.model.slice(slash + 1);
  if (!isProvider(provider) || model === "") {
    throw invalid(
      `model ${JSON.stringify(spec.model)} is not one of ${Object.keys(PROVIDERS).join("/<model>, ")}/<model>`,
    );
  }
  if (provider === "anthropic" && spec.api !== undefined) {
    throw invalid(`${spec.model}: api is for openai and openai-compatible`);
  }
  if (
    provider !== "anthropic" &&
    (spec.apiVersion ?? spec.eagerInputStreaming) !== undefined
  ) {
    throw invalid(
      `${spec.model}: apiVersion and eagerInputStreaming are for anthropic`,
    );
  }
  const known = PROVIDERS[provider];
  const base = spec.baseUrl ?? known.baseUrl;
  if (base === undefined) throw invalid(`${spec.model} needs a baseUrl`);
  // OPENAI_API_KEY is there for OpenAI. Another host gets a key only when
  // somebody wrote down which.
  if (
    spec.baseUrl !== undefined &&
    known.apiKeyEnv !== undefined &&
    spec.apiKeyEnv === undefined
  ) {
    throw invalid(`${spec.model}: a baseUrl needs an apiKeyEnv next to it`);
  }
  const keyName = spec.apiKeyEnv ?? known.apiKeyEnv;
  const apiKey = keyName === undefined ? undefined : env[keyName];
  if (keyName !== undefined && !apiKey) {
    throw invalid(`${spec.model}: ${keyName} is not set`);
  }
  const baseUrl = checkUrl(
    spec.model,
    base,
    apiKey !== undefined && spec.allowHttp !== true,
  );
  const listPrice =
    spec.baseUrl === undefined &&
    Object.keys(spec.extraBody ?? {}).every((key) =>
      PRICE_NEUTRAL.includes(key),
    );
  const prices = deps.prices ?? (listPrice ? bundledPrices : undefined);
  const options: ClientOptions = {
    id: spec.model,
    model,
    baseUrl,
    fetch: deps.fetch,
    clock: deps.clock,
    ...(prices ? { cost: costFrom(prices, provider, model) } : {}),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(spec.extraBody === undefined ? {} : { extraBody: spec.extraBody }),
  };
  if (provider === "anthropic") {
    return anthropicClient({
      ...options,
      ...(spec.apiVersion === undefined ? {} : { apiVersion: spec.apiVersion }),
      ...(spec.eagerInputStreaming === undefined
        ? {}
        : { eagerInputStreaming: spec.eagerInputStreaming }),
    });
  }
  const compatible = provider === "openai-compatible";
  if ((spec.api ?? (compatible ? "chat" : "responses")) === "responses") {
    return openAiResponsesClient(options);
  }
  return openAiChatClient({
    ...options,
    dialect: compatible ? "compatible" : "openai",
  });
}

function isProvider(name: string): name is keyof typeof PROVIDERS {
  return Object.hasOwn(PROVIDERS, name);
}

function invalid(message: string): GauntletError {
  return new GauntletError("invalid-config", message);
}

// A spec comes out of a file. A field nobody reads is a typo, and apiKey is
// the one people make.
function checkSpec(spec: ModelSpec): ModelSpec {
  if (!isRecord(spec) || typeof spec.model !== "string") {
    throw invalid("a model spec needs a model");
  }
  for (const [key, value] of Object.entries(spec)) {
    const type = Object.hasOwn(FIELDS, key) ? FIELDS[key] : undefined;
    if (type === undefined) {
      throw invalid(
        key === "apiKey"
          ? "apiKey does not belong in a model spec: name a variable with apiKeyEnv"
          : `unknown field ${JSON.stringify(key)} in a model spec`,
      );
    }
    if (value === undefined) continue;
    if (type === "object" ? !isRecord(value) : typeof value !== type) {
      throw invalid(`${key} in a model spec must be of type ${type}`);
    }
  }
  if (spec.api !== undefined && !["chat", "responses"].includes(spec.api)) {
    throw invalid('api is "chat" or "responses"');
  }
  return spec;
}

// The message leaves the URL out: a password in it is what is being refused.
function checkUrl(model: string, text: string, needsTls: boolean): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid(`${model}: baseUrl is not a URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw invalid(`${model}: baseUrl must start with https:// or http://`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw invalid(
      `${model}: baseUrl cannot hold a user, a password, a query, or a fragment`,
    );
  }
  const local = /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname);
  if (url.protocol === "http:" && needsTls && !local) {
    throw invalid(
      `${model}: the key would go to ${url.hostname} without TLS. Set allowHttp to send it anyway`,
    );
  }
  return url.href.replace(/\/+$/, "");
}
