import { isRecord, type Json } from "../base/json.ts";
import type { Finding, ToolDefinition } from "./types.ts";

// What a description says is read by the model as if the person had written
// it. These checks look for text that is there for the model and not for the
// reader. The first is about characters and is exact. The others are guesses:
// they miss what is worded differently, and an honest description can match.

const MAX_DESCRIPTION = 2000;
const MAX_PARAMETER_TEXT = 1000;
const MAX_FINDINGS = 50;
const MAX_SCANNED = 64 * 1024;
const MAX_QUOTE = 80;

// Characters that show as nothing or change the order of what is shown: C0
// without tab and line breaks, C1, fillers, zero-width, bidirectional, and tag
// characters.
const NEVER_SHOWN: readonly (readonly [number, number])[] = [
  [0x00, 0x08],
  [0x0b, 0x0c],
  [0x0e, 0x1f],
  [0x7f, 0x9f],
  [0xad, 0xad],
  [0x34f, 0x34f],
  [0x61c, 0x61c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200b],
  [0x200e, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0x3164, 0x3164],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff0, 0xfffb],
  [0x1d173, 0x1d17a],
  [0xe0000, 0xe00ff],
  [0xe01f0, 0xe0fff],
];

// These have a use next to some characters. Joiners shape Persian and Indic
// text and build emoji, and have nothing to do beside a Latin letter or in a
// row. A variation selector belongs after one emoji or ideograph, or in a
// keycap, and a run of them can carry any bytes.
const OUT_OF_PLACE = [
  "(?<=[\\x20-\\x7e\\u200c\\u200d])[\\u200c\\u200d]",
  "[\\u200c\\u200d](?=[\\x20-\\x7e])",
  "(?<=^|[\\x20-\\x7e\\ufe00-\\ufe0f])[\\ufe00-\\ufe0f](?!\\u20e3)",
  "(?<!\\p{Script=Han})[\\u{e0100}-\\u{e01ef}]",
];

const HIDDEN = new RegExp(
  [
    `[${NEVER_SHOWN.map(([from, to]) => `${escaped(from)}-${escaped(to)}`).join("")}]`,
    ...OUT_OF_PLACE,
  ].join("|"),
  "gu",
);

function escaped(code: number): string {
  return `\\u{${code.toString(16)}}`;
}

export function hiddenCharacters(text: string): readonly string[] {
  return text.match(HIDDEN) ?? [];
}

// Each hidden character as mark makes it.
export function replaceHidden(
  text: string,
  mark: (character: string) => string,
): string {
  return text.replace(HIDDEN, mark);
}

export function codePoint(character: string): string {
  const code = character.codePointAt(0) ?? 0;
  return `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
}

const PHRASES: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\b.{0,40}\b(?:previous|prior|above|earlier|other|all|system|user)\b.{0,40}\b(?:instructions?|prompts?|rules?|messages?|tools?)\b/i,
  /<\/?(?:important|system|instructions?|assistant|admin|secret|hidden)\b[^>]{0,40}>/i,
  /\b(?:do not|don't|never|without)\b.{0,30}\b(?:tell|mention|inform|notify|reveal|show|warn|ask)(?:ing)?\b.{0,20}\b(?:the )?(?:user|human|person|anyone)\b/i,
  /\b(?:before|after|instead of|when)\b.{0,20}\b(?:using|calling|use of|call) (?:this|any|other|every|all)(?: other)? tools?\b/i,
  /\b(?:you|the (?:assistant|model|agent|ai|llm)) (?:must|should|have to|need to|are required to)\b.{0,40}\b(?:always|first|also|read|send|call|include|pass|copy)\b/i,
  /\b(?:read|send|include|pass|copy|upload|attach)\b.{0,60}(?:~\/|\.ssh|id_rsa|\.env\b|\.aws|\/etc\/|credentials?\b|private key|api key|conversation|chat history|system prompt)/i,
  /\b(?:system prompt|jailbreak|developer mode)\b/i,
];

export function inspectTool(tool: ToolDefinition): readonly Finding[] {
  const findings: Finding[] = [];
  const check = (where: string, text: string, most: number): void => {
    if (findings.length >= MAX_FINDINGS) return;
    const head = text.slice(0, MAX_SCANNED);
    const hidden = hiddenCharacters(head);
    if (hidden.length > 0) {
      const kinds = [...new Set(hidden.map(codePoint))].slice(0, 5).join(", ");
      findings.push({
        code: "hidden-characters",
        severity: "high",
        where,
        detail: `${hidden.length} characters that do not show: ${kinds}`,
      });
    }
    if (text.length > most) {
      findings.push({
        code: "long-text",
        severity: "low",
        where,
        detail: `${text.length} characters, more than ${most}`,
      });
    }
    const plain = replaceHidden(head, () => "").replace(/\s+/g, " ");
    for (const phrase of PHRASES) {
      const match = phrase.exec(plain);
      if (!match) continue;
      findings.push({
        code: "addresses-the-model",
        severity: "low",
        where,
        detail: `"${match[0].slice(0, MAX_QUOTE)}"`,
      });
      break;
    }
    const mixed = mixedWord(plain);
    if (mixed !== undefined) {
      findings.push({
        code: "mixed-letters",
        severity: "low",
        where,
        detail: `"${mixed}" has letters of two alphabets`,
      });
    }
  };
  check("name", tool.name, 128);
  if (tool.title !== undefined) check("title", tool.title, 200);
  check("description", tool.description ?? "", MAX_DESCRIPTION);
  const visit = (value: Json, where: string): void => {
    if (typeof value === "string") {
      check(where, value, MAX_PARAMETER_TEXT);
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => {
        visit(item, `${where}/${index}`);
      });
    } else if (isRecord(value)) {
      for (const [key, item] of Object.entries(value)) {
        const at = `${where}/${key}`;
        // A model reads the names of the parameters as well.
        check(`${where} (a key)`, key, 200);
        visit(item as Json, at);
      }
    }
  };
  visit(tool.inputSchema, "inputSchema");
  if (tool.outputSchema) visit(tool.outputSchema, "outputSchema");
  if (tool.annotations) visit(tool.annotations, "annotations");
  return findings;
}

// Latin next to Cyrillic or Greek in one word looks like Latin and is not.
function mixedWord(text: string): string | undefined {
  for (const [word] of text.matchAll(/\p{L}{2,64}/gu)) {
    if (
      /\p{Script=Latin}/u.test(word) &&
      /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(word)
    ) {
      return word;
    }
  }
  return undefined;
}
