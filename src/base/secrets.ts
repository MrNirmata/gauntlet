// What a log line must not carry. A name decides for a whole value, and a shape
// decides inside a string. Neither knows every secret: a password in a plain
// sentence looks like any other word.

// Matched against the key in lower case without separators, so that apiKey,
// API_KEY, and x-api-key are one name.
const SECRET_NAME =
  /(?:authorization|cookies?|passwords?|passwd|passphrases?|secrets?|credentials?|tokens?|(?:api|private|access|secret|signing|encryption)keys?)$/;
const TOKEN_COUNT =
  /(?:input|output|max|min|total|prompt|completion|cached?|reasoning|thinking|used|remaining|read|write|creation|budget|limit)tokens$/;

export function isSecret(key: string, value: unknown): boolean {
  const name = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!SECRET_NAME.test(name)) return false;
  if (!name.endsWith("tokens")) return true;
  // The plural is also how a model counts.
  return typeof value !== "number" && !TOKEN_COUNT.test(name);
}

const REDACTED = "[redacted]";

// Each pattern takes time linear in the text, or is bounded by the length its
// caller cuts the text to.
const SHAPES: readonly (readonly [RegExp, string])[] = [
  [
    /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?-----|$)/g,
    REDACTED,
  ],
  // Up to the last @ before the path: an unescaped @ belongs to the password.
  [/:\/\/[^\s/?#"'<>]*@/g, `://${REDACTED}@`],
  [
    /\b(authorization["']?\s{0,8}[:=]\s{0,8}["']?(?:(?:basic|bearer|digest|token)\s{1,8})?)[^\s"',;]+/gi,
    `$1${REDACTED}`,
  ],
  [/\b(Bearer|BEARER)\s{1,8}[\w\-.~+/]+=*/g, `$1 ${REDACTED}`],
  [/\b(bearer)\s{1,8}[\w\-.~+/]{8,}=*/g, `$1 ${REDACTED}`],
  // Keys that say what they are: OpenAI and Anthropic, Stripe, GitHub,
  // GitLab, npm, Slack, AWS, Google, and a JSON Web Token.
  [
    /\b(?:[sr]k[-_][\w-]{8,}|gh[opusr]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{16,}|npm_\w{16,}|xox[a-z]-[\w-]{8,}|A[KS]IA[0-9A-Z]{16}\b|AIza[\w-]{30,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*)/g,
    REDACTED,
  ],
];

export function scrubSecrets(text: string): string {
  let clean = text;
  for (const [shape, instead] of SHAPES) clean = clean.replace(shape, instead);
  return clean;
}

// No secret with a known shape is longer than this, apart from a private key
// block, which is recognised without its end.
const LONGEST_SECRET = 2048;

// The start of a text, scrubbed, without scrubbing all of it. Cutting first
// can leave half a secret at the edge, which has no known shape. So the last
// stretch before the cut is read and never returned.
export function scrubbedPrefix(
  text: string,
  limit: number,
): { readonly text: string; readonly whole: boolean } {
  const window = 2 * limit + LONGEST_SECRET;
  const clean = scrubSecrets(text.slice(0, window));
  if (text.length <= window) {
    return { text: clean.slice(0, limit), whole: clean.length <= limit };
  }
  const safe = Math.max(0, clean.length - LONGEST_SECRET);
  return { text: clean.slice(0, Math.min(limit, safe)), whole: false };
}
