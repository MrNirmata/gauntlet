import { isUtf8 } from "node:buffer";
import { GauntletError } from "../base/errors.ts";
import {
  canonicalJson,
  isRecord,
  type Json,
  type JsonObject,
  setOwn,
} from "../base/json.ts";
import type { CompiledSchema } from "../base/schema.ts";
import { redactText } from "../policy/index.ts";
import { codePoint, replaceHidden } from "./inspect.ts";
import { redactAll, redactJson } from "./secrets.ts";

export type ResultRules = {
  readonly maxBytes: number;
  readonly hidden: "escape" | "strip" | "keep";
  readonly redactSecrets: boolean;
  // From the policy, in its notation.
  readonly patterns: readonly string[];
};

export type Cleaned<T> = {
  readonly value: T;
  readonly bytes: number;
  readonly cut: boolean;
  // How many characters that do not show there were, and how many strings
  // held a secret.
  readonly hidden: number;
  readonly secrets: number;
};

export const UNTRUSTED_META = "gauntlet/untrusted";

const MAX_BLOCKS = 1000;
const MAX_MESSAGE_CHARS = 2000;
// Kept free under the limit for the note that something was cut.
const NOTE_BYTES = 128;

// The strings of a result, made safe to show to a model and to a person.
export class Cleaner {
  hidden = 0;
  secrets = 0;
  readonly #rules: ResultRules;

  constructor(rules: ResultRules) {
    this.#rules = rules;
  }

  // Secrets go first: a zero-width space inside a key would hide the key from
  // the detector, so the detector sees the text without them as well.
  text(text: string): string {
    const { hidden, redactSecrets, patterns } = this.#rules;
    let count = 0;
    let shown = text;
    if (hidden !== "keep") {
      const bare = replaceHidden(text, () => {
        count += 1;
        return "";
      });
      this.hidden += count;
      if (hidden === "strip" || (count > 0 && this.#redact(bare) !== bare)) {
        shown = bare;
      } else if (count > 0) {
        shown = replaceHidden(text, (character) => `[${codePoint(character)}]`);
      }
    }
    if (!redactSecrets && patterns.length === 0) return shown;
    const clean = this.#redact(shown);
    if (clean !== shown) this.secrets += 1;
    return clean;
  }

  // Also hides what stands under a name that says secret.
  json(value: Json): Json {
    const { redactSecrets, patterns } = this.#rules;
    const visible = this.shapes(value);
    if (!redactSecrets) return visible;
    const { value: clean, count } = redactJson(visible, patterns);
    this.secrets += count;
    return clean;
  }

  #redact(text: string): string {
    const { redactSecrets, patterns } = this.#rules;
    if (redactSecrets) return redactAll(text, patterns);
    return patterns.length > 0 ? redactText(text, patterns) : text;
  }

  // Each string on its own, and nothing by its name. For a schema, where what
  // stands under "password" describes a password and is none.
  shapes(value: Json): Json {
    if (typeof value === "string") return this.text(value);
    if (Array.isArray(value)) return value.map((item) => this.shapes(item));
    if (!isRecord(value)) return value;
    const result: Record<string, Json> = {};
    for (const [key, item] of Object.entries(value) as [string, Json][]) {
      setOwn(result, this.text(key), this.shapes(item));
    }
    return result;
  }
}

// What a tool answered, checked and made anew from the fields the
// specification has. Throws when it is not a result at all, or not the one
// the tool's schema promises.
export function cleanToolResult(
  raw: JsonObject,
  output: CompiledSchema | undefined,
  rules: ResultRules,
): Cleaned<JsonObject> {
  const { content = [], structuredContent, isError } = raw;
  if (!Array.isArray(content) || !content.every(isRecord)) {
    throw invalid("has no list of content");
  }
  if (isError !== undefined && typeof isError !== "boolean") {
    throw invalid("has an isError that is not true or false");
  }
  if (output && isError !== true) {
    if (structuredContent === undefined) {
      throw invalid("lacks the structured content its schema promises");
    }
    const checked = output.validate(structuredContent);
    if (!checked.ok) {
      const [first] = checked.errors;
      throw invalid(
        `does not match the schema of the tool: ${first?.path || "it"} ${first?.message ?? ""}`,
      );
    }
  }
  const cleaner = new Cleaner(rules);
  let left = rules.maxBytes;
  let total = 0;
  let cut = false;
  const blocks: JsonObject[] = [];
  let structured: Json | undefined;
  if (structuredContent !== undefined) {
    const clean = cleaner.json(structuredContent);
    const size = Buffer.byteLength(canonicalJson(clean));
    total += size;
    if (size + NOTE_BYTES > left) {
      if (output) {
        throw invalid(
          `holds ${size} bytes of structured content, over the limit of ${rules.maxBytes}`,
        );
      }
      cut = true;
    } else {
      structured = clean;
      left -= size;
    }
  }
  for (const item of content.slice(0, MAX_BLOCKS) as JsonObject[]) {
    const block = cleanBlock(item, cleaner);
    if (typeof block.text === "string" && block.type === "text") {
      const size = Buffer.byteLength(block.text);
      total += size;
      if (size + NOTE_BYTES <= left) {
        left -= size;
        blocks.push(block);
        continue;
      }
      cut = true;
      const text = headBytes(block.text, Math.max(0, left - NOTE_BYTES));
      left = NOTE_BYTES;
      if (text !== "") blocks.push({ ...block, text });
      continue;
    }
    const size = Buffer.byteLength(canonicalJson(block));
    total += size;
    if (size + NOTE_BYTES <= left) {
      left -= size;
      blocks.push(block);
    } else {
      cut = true;
    }
  }
  if (content.length > MAX_BLOCKS) cut = true;
  if (cut) {
    blocks.push({
      type: "text",
      text: `[gauntlet: the result was cut. It has ${total} bytes, and the limit is ${rules.maxBytes}]`,
    });
  }
  return {
    value: {
      content: blocks,
      ...(structured === undefined ? {} : { structuredContent: structured }),
      ...(isError === undefined ? {} : { isError }),
    },
    bytes: total,
    cut,
    hidden: cleaner.hidden,
    secrets: cleaner.secrets,
  };
}

export function cleanBlock(item: JsonObject, cleaner: Cleaner): JsonObject {
  const { type, text, data, mimeType, resource } = item;
  if (type === "text" && typeof text === "string") {
    return { type, text: cleaner.text(text) };
  }
  if (
    (type === "image" || type === "audio") &&
    typeof data === "string" &&
    typeof mimeType === "string"
  ) {
    return {
      type,
      data: cleanBytes(data, cleaner),
      mimeType: cleaner.text(mimeType),
    };
  }
  if (type === "resource" && isRecord(resource)) {
    return { type, resource: cleanContents(resource as JsonObject, cleaner) };
  }
  if (type === "resource_link") {
    return { type, ...cleanFields(item, LINK_FIELDS, cleaner) };
  }
  return {
    type: "text",
    text: "[gauntlet: left out content of a type that is not known]",
  };
}

const LINK_FIELDS = ["uri", "name", "title", "description", "mimeType"];

export function cleanContents(
  resource: JsonObject,
  cleaner: Cleaner,
): JsonObject {
  const { blob } = resource;
  return {
    ...cleanFields(resource, ["uri", "mimeType", "text"], cleaner),
    ...(typeof blob === "string" ? { blob: cleanBytes(blob, cleaner) } : {}),
  };
}

// base64 that is text underneath is cleaned as text. A picture is not looked
// at. What is no base64 is an answer in the wrong field.
function cleanBytes(data: string, cleaner: Cleaner): string {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 !== 0) {
    throw invalid("has bytes that are not base64");
  }
  const bytes = Buffer.from(data, "base64");
  if (!isUtf8(bytes)) return data;
  const text = bytes.toString("utf8");
  const clean = cleaner.text(text);
  return clean === text ? data : Buffer.from(clean).toString("base64");
}

function cleanFields(
  source: JsonObject,
  fields: readonly string[],
  cleaner: Cleaner,
): JsonObject {
  const result: Record<string, Json> = {};
  for (const field of fields) {
    const value = source[field];
    if (typeof value === "string") result[field] = cleaner.text(value);
  }
  return result;
}

// The message of an error is text from the server like any other.
export function cleanMessage(text: string, rules: ResultRules): string {
  const clean = new Cleaner(rules).text(text);
  return clean.length > MAX_MESSAGE_CHARS
    ? `${clean.slice(0, MAX_MESSAGE_CHARS)} [gauntlet: cut]`.toWellFormed()
    : clean;
}

// The longest start of a text that fits, without half a character.
export function headBytes(text: string, limit: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  let end = limit;
  // 10xxxxxx continues a character.
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end -= 1;
  return bytes.toString("utf8", 0, end);
}

function invalid(why: string): GauntletError {
  return new GauntletError("corrupt", `the answer ${why}`);
}
