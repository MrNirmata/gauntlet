import { compileRegex } from "./pattern.ts";

// The other half of a redact obligation: its patterns are in the notation of
// this module, and a gateway that handed them to RegExp would read some of
// them differently and give an attacker a pattern to hang.

export const REDACTED = "[redacted]";
const DEFAULT_STEPS = 50_000_000;

class Spent extends Error {}

// Replaces every match of every pattern. When the steps run out, all of the
// text that was not searched yet goes too.
export function redactText(
  text: string,
  patterns: readonly string[],
  maxSteps = DEFAULT_STEPS,
): string {
  let left = maxSteps;
  const meter = (steps: number): void => {
    left -= steps;
    if (left < 0) throw new Spent();
  };
  const spans: { start: number; end: number }[] = [];
  for (const pattern of patterns) {
    const matcher = compileRegex(pattern);
    let from = 0;
    try {
      while (from <= text.length) {
        const match = matcher.find(text, from, meter);
        if (!match) break;
        if (match.end > match.start) spans.push(match);
        // An empty match hides nothing, and the search has to move on, by a
        // whole character.
        const step = (text.codePointAt(match.start) ?? 0) > 0xffff ? 2 : 1;
        from = match.end > match.start ? match.end : match.start + step;
      }
    } catch (error) {
      if (!(error instanceof Spent)) throw error;
      spans.push({ start: from, end: text.length });
    }
  }
  spans.sort((a, b) => a.start - b.start);
  let out = "";
  let at = 0;
  for (const { start, end } of spans) {
    if (end <= at) continue;
    // Matches that touch or overlap leave one mark.
    if (start > at || at === 0) out += text.slice(at, start) + REDACTED;
    at = end;
  }
  return out + text.slice(at);
}
