import { GauntletError } from "../base/errors.ts";
import {
  canonicalJson,
  isRecord,
  type Json,
  type JsonObject,
} from "../base/json.ts";
import { parseJsonAt } from "../base/strict-json.ts";

// The revision without a handshake: every request says which revision it is
// in. And the ones that start with initialize.
export const MODERN = "2026-07-28";
export const LEGACY = ["2025-11-25", "2025-06-18"] as const;
export const LATEST_LEGACY = LEGACY[0];

export type Era = "modern" | "legacy";

export const META = {
  version: "io.modelcontextprotocol/protocolVersion",
  clientInfo: "io.modelcontextprotocol/clientInfo",
  clientCapabilities: "io.modelcontextprotocol/clientCapabilities",
  serverInfo: "io.modelcontextprotocol/serverInfo",
  subscription: "io.modelcontextprotocol/subscriptionId",
} as const;

export const ERROR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  headerMismatch: -32020,
  unsupportedVersion: -32022,
  // Our own. The specification asks for new codes to be outside the range
  // that JSON-RPC reserves.
  refused: 4030,
  busy: 4290,
} as const;

export type RequestId = string | number;

export type RpcError = {
  readonly code: number;
  readonly message: string;
  readonly data?: Json;
};

export type Message =
  | {
      readonly kind: "request";
      readonly id: RequestId;
      readonly method: string;
      readonly params: JsonObject;
    }
  | {
      readonly kind: "notification";
      readonly method: string;
      readonly params: JsonObject;
    }
  | {
      readonly kind: "result";
      readonly id: RequestId;
      readonly result: JsonObject;
    }
  | {
      readonly kind: "error";
      // null when the other side could not tell which request it was.
      readonly id: RequestId | null;
      readonly error: RpcError;
    };

export type ParsedMessage =
  | { readonly ok: true; readonly message: Message }
  | {
      readonly ok: false;
      readonly id: RequestId | null;
      readonly error: RpcError;
    };

// An error that is an answer to a request, on either side of the gateway.
export class RpcFailure extends Error {
  readonly error: RpcError;

  constructor(code: number, message: string, data?: Json) {
    super(message);
    this.name = "RpcFailure";
    this.error = { code, message, ...(data === undefined ? {} : { data }) };
  }
}

// An error whose text a server wrote.
export class ServerFailure extends RpcFailure {}

const MAX_DEPTH = 100;
const MAX_ID_CHARS = 256;
const MAX_METHOD_CHARS = 128;

const STRICT = {
  allowTrailingCommas: false,
  rejectDuplicateKeys: true,
  rejectInexactNumbers: true,
  maxDepth: MAX_DEPTH,
};

// One line of text to one message. This is the only parser a message goes
// through. Everything after it works on the value, and what is sent on is
// written anew from the value, so the server cannot read a call that differs
// from the one that was checked.
export function parseMessage(text: string): ParsedMessage {
  const parsed = parseJsonAt(text, STRICT);
  if (!parsed.ok) {
    return refuse(
      salvageId(text),
      ERROR.parse,
      `Parse error: ${parsed.reason}`,
    );
  }
  const { value } = parsed;
  // A lone surrogate has no UTF-8. Each writer makes something else of it.
  // Raw text cannot hold one, so only an escape can bring it in.
  if (/\\u[dD][89a-fA-F]/.test(text) && !isWellFormed(value)) {
    return refuse(
      isRecord(value) ? readId(value.id) : null,
      ERROR.parse,
      "Parse error: a string holds half a character",
    );
  }
  if (Array.isArray(value)) {
    return refuse(null, ERROR.invalidRequest, "Batches are not supported");
  }
  if (!isRecord(value)) {
    return refuse(null, ERROR.invalidRequest, "A message is a JSON object");
  }
  const hasId = Object.hasOwn(value, "id");
  const id = readId(value.id);
  const invalid = (message: string): ParsedMessage =>
    refuse(id, ERROR.invalidRequest, message);
  if (value.jsonrpc !== "2.0") return invalid('jsonrpc must be "2.0"');
  const { method, params, result, error } = value;
  const forms = [method, result, error].filter((form) => form !== undefined);
  if (forms.length !== 1) {
    return invalid("A message has one of method, result, and error");
  }
  if (method !== undefined) {
    if (typeof method !== "string" || method.length > MAX_METHOD_CHARS) {
      return invalid("method must be a string");
    }
    if (params !== undefined && !isRecord(params)) {
      return refuse(id, ERROR.invalidParams, "params must be an object");
    }
    const given = (params ?? {}) as JsonObject;
    if (!hasId) {
      return {
        ok: true,
        message: { kind: "notification", method, params: given },
      };
    }
    if (id === null) return invalid("id must be a string or a whole number");
    return {
      ok: true,
      message: { kind: "request", id, method, params: given },
    };
  }
  if (error !== undefined) {
    if (
      !isRecord(error) ||
      !Number.isSafeInteger(error.code) ||
      typeof error.message !== "string"
    ) {
      return invalid("error must have a code and a message");
    }
    return {
      ok: true,
      message: {
        kind: "error",
        id,
        error: { code: error.code as number, message: error.message },
      },
    };
  }
  if (id === null) return invalid("id must be a string or a whole number");
  if (!isRecord(result)) return invalid("result must be an object");
  return {
    ok: true,
    message: { kind: "result", id, result: result as JsonObject },
  };
}

function refuse(
  id: RequestId | null,
  code: number,
  message: string,
): ParsedMessage {
  return { ok: false, id, error: { code, message } };
}

export function readId(value: unknown): RequestId | null {
  if (typeof value === "string" && value.length <= MAX_ID_CHARS) return value;
  return Number.isSafeInteger(value) ? (value as number) : null;
}

// A client that sent a duplicate key waits for an answer to its id, and most
// clients pass over an answer with a null id. The id is read here only to
// address the refusal. Nothing else is taken from this reading.
function salvageId(text: string): RequestId | null {
  const parsed = parseJsonAt(text, {
    allowTrailingCommas: false,
    rejectDuplicateKeys: false,
    maxDepth: MAX_DEPTH,
  });
  if (!parsed.ok || !isRecord(parsed.value)) return null;
  const id = readId(parsed.value.id);
  return typeof id === "string" && !id.isWellFormed() ? null : id;
}

function isWellFormed(value: unknown): boolean {
  if (typeof value === "string") return value.isWellFormed();
  if (typeof value !== "object" || value === null) return true;
  return Object.entries(value).every(
    ([key, item]) => key.isWellFormed() && isWellFormed(item),
  );
}

export function encodeMessage(message: Message): string {
  switch (message.kind) {
    case "request":
      return canonicalJson({
        jsonrpc: "2.0",
        id: message.id,
        method: message.method,
        params: message.params,
      });
    case "notification":
      return canonicalJson({
        jsonrpc: "2.0",
        method: message.method,
        params: message.params,
      });
    case "result":
      return canonicalJson({
        jsonrpc: "2.0",
        id: message.id,
        result: message.result,
      });
    case "error":
      return canonicalJson({
        jsonrpc: "2.0",
        id: message.id,
        error: message.error,
      });
  }
}

// 1 and "1" are two ids.
export function idKey(id: RequestId): string {
  return `${typeof id}:${id}`;
}

export function objectAt(value: JsonObject, key: string): JsonObject {
  const found = Object.hasOwn(value, key) ? value[key] : undefined;
  return isRecord(found) ? (found as JsonObject) : {};
}

// Whatever went wrong, as an answer. A bug here says nothing about itself to
// the client.
export function toRpcError(error: unknown): RpcError {
  if (error instanceof RpcFailure) return error.error;
  if (error instanceof GauntletError && error.code !== "internal") {
    return { code: ERROR.internal, message: error.message };
  }
  return { code: ERROR.internal, message: "Internal error" };
}
