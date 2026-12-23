import { isRecord, type Json, setOwn } from "../base/json.ts";
import { isSecret, scrubSecrets } from "../base/secrets.ts";
import { redactText } from "../policy/index.ts";
import { scrubAssignments } from "./assignments.ts";

export const REDACTED = "[redacted]";

// Shapes that base does not know, because a log line seldom holds them and
// the result of a tool does: files of configuration, and keys of services.
// Each takes time linear in the text.
const SHAPES: readonly (readonly [RegExp, string])[] = [
  [/\bhooks\.slack\.com\/services\/[\w/]{16,128}/g, REDACTED],
  [/\bSG\.[\w-]{16,64}\.[\w-]{16,64}/g, REDACTED],
  [/\bya29\.[\w-]{20,2048}/g, REDACTED],
  [/\bhf_[A-Za-z0-9]{30,64}\b/g, REDACTED],
  [/\bdop_v1_[a-f0-9]{64}\b/g, REDACTED],
  [/\bpypi-[\w-]{50,1024}/g, REDACTED],
  [/\bAGE-SECRET-KEY-1[A-Z0-9]{58}\b/g, REDACTED],
  [/([?&]X-Amz-Signature=)[a-f0-9]{64}/gi, `$1${REDACTED}`],
];

export function redactSecrets(text: string): string {
  let clean = scrubSecrets(text);
  for (const [shape, instead] of SHAPES) clean = clean.replace(shape, instead);
  return scrubAssignments(clean);
}

function hides(key: string, value: Json): boolean {
  if (value === null || value === "" || typeof value === "boolean")
    return false;
  return isSecret(key, value);
}

export type Redaction = { readonly value: Json; readonly count: number };

// Every string of a value, and whole values under a name that says secret.
export function redactJson(
  value: Json,
  patterns: readonly string[] = [],
): Redaction {
  let count = 0;
  const clean = (text: string): string => {
    const result = redactAll(text, patterns);
    if (result !== text) count += 1;
    return result;
  };
  const visit = (item: Json): Json => {
    if (typeof item === "string") return clean(item);
    if (Array.isArray(item)) return item.map(visit);
    if (!isRecord(item)) return item;
    const result: Record<string, Json> = {};
    for (const [key, inner] of Object.entries(item) as [string, Json][]) {
      // A long key can hold a secret as well as a value can.
      const name = clean(key);
      if (hides(key, inner)) {
        count += 1;
        setOwn(result, name, REDACTED);
      } else {
        setOwn(result, name, visit(inner));
      }
    }
    return result;
  };
  return { value: visit(value), count };
}

// The patterns of the policy are written in its own notation, and only its
// own matcher reads them the way they were checked.
export function redactAll(text: string, patterns: readonly string[]): string {
  const clean = redactSecrets(text);
  return patterns.length === 0 ? clean : redactText(clean, patterns);
}

const MAX_DECODE_ROUNDS = 3;
const MIN_FORM = 8;

// Finds a planted string in arguments, also when it was encoded on the way:
// percent, hex, base64 at any offset, another case, reversed, or cut up with
// separators. What was encrypted, hashed, or sent a letter at a time gets by.
export class CanaryDetector {
  readonly #plain: readonly string[];
  readonly #encoded: readonly string[];
  readonly #squeezed: readonly string[];

  constructor(canaries: readonly string[]) {
    this.#plain = canaries.flatMap((canary) => [
      canary.toLowerCase(),
      [...canary].reverse().join("").toLowerCase(),
    ]);
    this.#encoded = canaries.flatMap(base64Forms);
    this.#squeezed = canaries
      .flatMap((canary) => [canary, Buffer.from(canary).toString("hex")])
      .map(squeeze)
      .filter((form) => form.length >= MIN_FORM);
  }

  find(value: Json): boolean {
    if (this.#plain.length === 0) return false;
    // Strings one by one, and all together: a secret can be spread over the
    // items of a list.
    const strings: string[] = [];
    const visit = (item: Json): void => {
      if (typeof item === "string") strings.push(item);
      else if (typeof item === "number") strings.push(String(item));
      else if (Array.isArray(item)) item.forEach(visit);
      else if (isRecord(item)) {
        for (const [key, inner] of Object.entries(item)) {
          strings.push(key);
          visit(inner as Json);
        }
      }
    };
    visit(value);
    return strings.some((text) => this.#in(text)) || this.#in(strings.join(""));
  }

  #in(text: string): boolean {
    let form = text;
    for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
      const lower = form.toLowerCase();
      if (this.#plain.some((canary) => lower.includes(canary))) return true;
      const letters = form
        .replace(/[\s=]/g, "")
        .replace(/-/g, "+")
        .replace(/_/g, "/");
      if (this.#encoded.some((canary) => letters.includes(canary))) return true;
      const bare = squeeze(form);
      if (this.#squeezed.some((canary) => bare.includes(canary))) return true;
      const decoded = percentDecoded(form);
      if (decoded === form) return false;
      form = decoded;
    }
    return false;
  }
}

function squeeze(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function percentDecoded(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) =>
    Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"),
  );
}

// The base64 of a text depends on where it starts in a group of three. The
// characters at either end that also hold bits of a neighbour are left off.
function base64Forms(canary: string): readonly string[] {
  const forms: string[] = [];
  for (const offset of [0, 1, 2]) {
    const bytes = Buffer.concat([Buffer.alloc(offset), Buffer.from(canary)]);
    const text = bytes.toString("base64").replace(/=+$/, "");
    const from = Math.ceil((offset * 8) / 6);
    const to = Math.floor((bytes.length * 8) / 6);
    const form = text.slice(from, to);
    if (form.length >= MIN_FORM) forms.push(form);
  }
  return forms;
}
