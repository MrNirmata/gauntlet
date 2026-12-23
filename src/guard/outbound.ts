import { GauntletError } from "../base/errors.ts";
import { canonicalJson, isRecord, type JsonObject } from "../base/json.ts";
import { clientFeature } from "./features.ts";
import {
  type Cleaned,
  Cleaner,
  cleanBlock,
  cleanContents,
  cleanMessage,
  cleanToolResult,
  type ResultRules,
  UNTRUSTED_META,
} from "./response.ts";
import type { Session } from "./session.ts";

// Everything a server can say that a client gets to see, by kind. Nothing a
// server wrote goes to a client on another way. Each kind is built from the
// fields the specification gives it, so a field that is not known here does
// not get through.

type Clean = (value: JsonObject, cleaner: Cleaner) => JsonObject;
type Kind = {
  readonly clean: Clean;
  // Instead of the limit for results.
  readonly limit?: number;
};

// A tool definition is a text the model reads in every turn.
const MAX_DEFINITION = 128 * 1024;
const MAX_LISTED = 4 * 1024 * 1024;
// Handed back to the server as it is, so it cannot be cleaned.
const MAX_STATE = 64 * 1024;
const MAX_KEY = 128;
const MAX_INPUT_REQUESTS = 16;

const KINDS = {
  "tools/list": { clean: definition, limit: MAX_DEFINITION },
  "resources/list": {
    clean: listOf("resources", [
      "uri",
      "name",
      "title",
      "description",
      "mimeType",
    ]),
    limit: MAX_LISTED,
  },
  "resources/templates/list": {
    clean: listOf("resourceTemplates", [
      "uriTemplate",
      "name",
      "title",
      "description",
      "mimeType",
    ]),
    limit: MAX_LISTED,
  },
  "prompts/list": { clean: prompts, limit: MAX_LISTED },
  "resources/read": { clean: contents },
  "prompts/get": { clean: messages },
  input_required: { clean: inputRequired },
  "elicitation/create": { clean: elicitation },
  "sampling/createMessage": { clean: sampling },
  "roots/list": { clean: () => ({}) },
} as const satisfies Record<string, Kind>;

export type OutboundKind =
  | keyof typeof KINDS
  // These are cut when they are too long, and the others are refused.
  | "tools/call"
  | "progress"
  | "error";

export const OUTBOUND_KINDS: readonly OutboundKind[] = [
  ...(Object.keys(KINDS) as (keyof typeof KINDS)[]),
  "tools/call",
  "progress",
  "error",
];

// Whose words are in a message. "server": a third party's, whatever anyone
// says. "vouched": the same, unless the tool is configured as trusted, or, for
// definitions, the lock file has every one of them. "gateway": nothing of the
// server is left in it.
const SOURCES: Readonly<
  Record<OutboundKind, "server" | "vouched" | "gateway">
> = {
  "tools/list": "vouched",
  "resources/list": "server",
  "resources/templates/list": "server",
  "prompts/list": "server",
  "resources/read": "server",
  "prompts/get": "server",
  input_required: "vouched",
  "elicitation/create": "server",
  "sampling/createMessage": "server",
  "roots/list": "gateway",
  "tools/call": "vouched",
  progress: "vouched",
  error: "vouched",
};

// The last step before the client. The session counts as tainted before it has
// the text, and the text says that it is not trusted.
export function deliver(
  session: Session,
  kind: OutboundKind,
  value: JsonObject,
  vouched = false,
): { readonly value: JsonObject; readonly untrusted: boolean } {
  const source = SOURCES[kind];
  if (source === "gateway" || (source === "vouched" && vouched)) {
    return { value, untrusted: false };
  }
  session.taint();
  const mark = { [UNTRUSTED_META]: true };
  // An error of the protocol has no _meta. What the server had in data is
  // gone by now.
  return {
    value: { ...value, [kind === "error" ? "data" : "_meta"]: mark },
    untrusted: true,
  };
}

// Throws when the value is not what its kind says, or is over the limit.
export function cleanOutbound(
  kind: OutboundKind,
  value: JsonObject,
  rules: ResultRules,
): Cleaned<JsonObject> {
  if (kind === "tools/call") return cleanToolResult(value, undefined, rules);
  const cleaner = new Cleaner(rules);
  let clean: JsonObject;
  let limit = rules.maxBytes;
  if (kind === "progress" || kind === "error") {
    const { message, progress, total } = value;
    clean = {
      ...(typeof progress === "number" ? { progress } : {}),
      ...(typeof total === "number" ? { total } : {}),
      ...(typeof message === "string"
        ? { message: cleanMessage(message, rules) }
        : {}),
    };
  } else {
    const entry: Kind = KINDS[kind];
    clean = entry.clean(value, cleaner);
    limit = entry.limit ?? limit;
  }
  const bytes = Buffer.byteLength(canonicalJson(clean));
  if (bytes > limit) {
    throw new GauntletError(
      "limit-exceeded",
      `${kind} has ${bytes} bytes, and the limit is ${limit}`,
    );
  }
  const { hidden, secrets } = cleaner;
  return { value: clean, bytes, cut: false, hidden, secrets };
}

// Without a look at names: a schema that has a property called password says
// what a password looks like.
function definition(tool: JsonObject, cleaner: Cleaner): JsonObject {
  const clean = cleaner.shapes(
    only(tool, [
      "name",
      "title",
      "description",
      "inputSchema",
      "outputSchema",
      "annotations",
    ]),
  ) as JsonObject;
  // The client calls it by this name. With another one the call finds nothing.
  if (clean.name !== tool.name) {
    throw invalid("the name of the tool holds something that cannot be shown");
  }
  return clean;
}

function listOf(field: string, fields: readonly string[]): Clean {
  return (value, cleaner) => ({
    [field]: records(value[field], field).map((item) =>
      cleaner.shapes(only(item, fields)),
    ),
  });
}

function prompts(value: JsonObject, cleaner: Cleaner): JsonObject {
  return {
    prompts: records(value.prompts, "prompts").map((item) =>
      cleaner.shapes({
        ...only(item, ["name", "title", "description"]),
        ...(item.arguments === undefined
          ? {}
          : {
              arguments: records(item.arguments, "arguments").map((argument) =>
                only(argument, ["name", "title", "description", "required"]),
              ),
            }),
      }),
    ),
  };
}

function contents(value: JsonObject, cleaner: Cleaner): JsonObject {
  return {
    contents: records(value.contents, "contents").map((item) =>
      cleanContents(item, cleaner),
    ),
  };
}

function messages(value: JsonObject, cleaner: Cleaner): JsonObject {
  const { description } = value;
  return {
    ...(typeof description === "string"
      ? { description: cleaner.text(description) }
      : {}),
    messages: records(value.messages, "messages").map(({ role, content }) => {
      if ((role !== "user" && role !== "assistant") || !isRecord(content)) {
        throw invalid("a message has no role or no content");
      }
      return { role, content: cleanBlock(content as JsonObject, cleaner) };
    }),
  };
}

// The server asks for more before it goes on. The client sends the keys and
// the state back, so neither can be changed. A key that would have to be is
// refused. The state can hold anything, and is only bounded.
function inputRequired(value: JsonObject, cleaner: Cleaner): JsonObject {
  const { inputRequests, requestState } = value;
  if (inputRequests === undefined && requestState === undefined) {
    throw invalid("the server asks for input and does not say which");
  }
  if (
    requestState !== undefined &&
    (typeof requestState !== "string" ||
      Buffer.byteLength(requestState) > MAX_STATE)
  ) {
    throw invalid(`requestState is not a text of at most ${MAX_STATE} bytes`);
  }
  const asked = Object.entries(inputRequests ?? {});
  if (
    (inputRequests !== undefined && !isRecord(inputRequests)) ||
    asked.length > MAX_INPUT_REQUESTS
  ) {
    throw invalid(
      `inputRequests is not a map of ${MAX_INPUT_REQUESTS} or less`,
    );
  }
  const requests = asked.map(([key, request]) => {
    const method = isRecord(request) ? request.method : undefined;
    if (
      key.length > MAX_KEY ||
      cleaner.text(key) !== key ||
      typeof method !== "string" ||
      clientFeature(method) === undefined
    ) {
      throw invalid("one of the inputRequests is not valid");
    }
    const params = isRecord(request) ? request.params : undefined;
    const { clean }: Kind = KINDS[method as "roots/list"];
    const given = (isRecord(params) ? params : {}) as JsonObject;
    return [key, { method, params: clean(given, cleaner) }] as const;
  });
  return {
    resultType: "input_required",
    ...(inputRequests === undefined
      ? {}
      : { inputRequests: Object.fromEntries(requests) }),
    ...(requestState === undefined ? {} : { requestState }),
  };
}

function elicitation(params: JsonObject, cleaner: Cleaner): JsonObject {
  if (typeof params.message !== "string") {
    throw invalid("the question to the person has no message");
  }
  return cleaner.shapes(
    only(params, [
      "mode",
      "message",
      "requestedSchema",
      "url",
      "elicitationId",
    ]),
  ) as JsonObject;
}

function sampling(params: JsonObject, cleaner: Cleaner): JsonObject {
  return cleaner.shapes(
    only(params, [
      "messages",
      "modelPreferences",
      "systemPrompt",
      "includeContext",
      "temperature",
      "maxTokens",
      "stopSequences",
      "tools",
      "toolChoice",
    ]),
  ) as JsonObject;
}

function only(source: JsonObject, fields: readonly string[]): JsonObject {
  return Object.fromEntries(
    fields.flatMap((field) => {
      const value = Object.hasOwn(source, field) ? source[field] : undefined;
      return value === undefined ? [] : [[field, value]];
    }),
  );
}

function records(value: unknown, what: string): readonly JsonObject[] {
  if (Array.isArray(value) && value.every(isRecord)) {
    return value as JsonObject[];
  }
  throw invalid(`${what} is not a list of objects`);
}

function invalid(why: string): GauntletError {
  return new GauntletError("corrupt", why);
}
