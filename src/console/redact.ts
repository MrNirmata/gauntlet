import { isRecord, type Json, setOwn } from "../base/json.ts";
import { isSecret, scrubSecrets } from "../base/secrets.ts";
import { printableJson } from "../text.ts";

const REDACTED = "[redacted]";

// A copy without what looks like a secret. A name decides for a whole value,
// and a shape decides inside a string. undefined is left out, as JSON does.
export function redacted(value: unknown): Json {
  if (typeof value === "string") return scrubSecrets(value);
  if (Array.isArray(value)) return value.map(redacted);
  if (!isRecord(value)) return (value ?? null) as Json;
  const clean: Record<string, Json> = {};
  for (const [name, item] of Object.entries(value)) {
    if (item === undefined) continue;
    // The name comes from a journal, and it can be "__proto__".
    setOwn(
      clean,
      scrubSecrets(name),
      isSecret(name, item) ? REDACTED : redacted(item),
    );
  }
  return clean;
}

// Everything the server sends goes through here. Control and bidirectional
// characters are escaped, so a response has none, wherever it is shown.
export function safeJson(value: unknown): string {
  return printableJson(JSON.stringify(redacted(value)));
}

const MAX_SHOWN = 4000;

// The start of a long text. The whole of it is one link away.
export function cutBlock(
  label: string,
  text: string,
): { readonly label: string; readonly text: string; readonly cut: number } {
  // Scrubbed before the cut: half a key at the edge has no known shape.
  const clean = scrubSecrets(text);
  let end = Math.min(clean.length, MAX_SHOWN);
  // Not between the two halves of one character.
  if (end < clean.length && /[\ud800-\udbff]/.test(clean[end - 1] ?? "")) {
    end -= 1;
  }
  return { label, text: clean.slice(0, end), cut: clean.length - end };
}
