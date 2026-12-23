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

// Each pattern takes time linear in the text. A run that several matches could
// start in has one place where a match may start.
const SHAPES: readonly (readonly [RegExp, string])[] = [
  [
    /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?-----|$)/g,
    REDACTED,
  ],
  // Up to the last @ before the path: an unescaped @ belongs to the password.
  [/:\/\/[^\s/?#"'<>]*@/g, `://${REDACTED}@`],
  // The scheme says how to read what follows, and there are many. All of the
  // value goes: up to the quote that closes it, or to the end of the line.
  // First as a field of JSON, then of JSON that is inside a string.
  [
    /\b(authorization["']?\s{0,8}[:=]\s{0,8}")(?:\\.|[^"\\\r\n])*/gi,
    `$1${REDACTED}`,
  ],
  [
    /\b(authorization\\["']\s{0,8}[:=]\s{0,8}\\")(?:\\\\(?:\\?")?|\\(?!["\\])|[^\\\r\n])*/gi,
    `$1${REDACTED}`,
  ],
  [
    /\b(authorization["']?\s{0,8}[:=]\s{0,8}'?)(?!["\s]|\[redacted\])[^'\r\n]+/gi,
    `$1${REDACTED}`,
  ],
  [/\b(Bearer|BEARER)\s{1,8}[\w\-.~+/]+=*/g, `$1 ${REDACTED}`],
  [/\b(bearer)\s{1,8}[\w\-.~+/]{8,}=*/g, `$1 ${REDACTED}`],
  // Keys that say what they are: OpenAI and Anthropic, Stripe, GitHub,
  // GitLab, npm, Slack, AWS, Google, and a JSON Web Token.
  [
    /\b(?:[sr]k[-_][\w-]{8,}|gh[opusr]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{16,}|npm_\w{16,}|xox[a-z]-[\w-]{8,}|A[KS]IA[0-9A-Z]{16}\b|AIza[\w-]{30,}|(?<![\w-])eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*)/g,
    REDACTED,
  ],
];

// What has no end yet where a text was cut, and could be a secret with one.
const CUT: readonly (readonly [RegExp, string])[] = [
  [/:\/\/[^\s/?#"'<>]*$/, `://${REDACTED}`],
  [/(?<![\w-])eyJ[\w-]*(?:\.[\w-]*){0,2}$/, REDACTED],
];

// A field in JSON text: arguments of a call, the body of a reply, a cassette.
// Read as text and not parsed, because the text may be cut short or have a key
// twice, and what is not a secret has to stay as it was written. The second
// form is JSON inside a JSON string.
const FIELD =
  /"([\w.$@ -]{1,128})"(\s{0,8}:\s{0,8})(?:"((?:\\.|[^"\\])*)(?:"|\\?$)|(\[[^\]]*\]?)|-?\d[\d.eE+-]*)/g;
const INNER_FIELD =
  /\\"([\w.$@ -]{1,128})\\"(\s{0,8}:\s{0,8})\\"((?:\\\\(?:\\?")?|\\(?!["\\])|[^\\"])*)/g;

export function scrubSecrets(text: string): string {
  let clean = text;
  for (const [shape, instead] of SHAPES) clean = clean.replace(shape, instead);
  if (!clean.includes('"')) return clean;
  return clean
    .replace(
      FIELD,
      (field, name: string, colon: string, text?: string, list?: string) => {
        const value = text ?? list ?? Number.NaN;
        if (value === "" || !isSecret(name, value)) return field;
        return `"${name}"${colon}"${REDACTED}"`;
      },
    )
    .replace(INNER_FIELD, (field, name: string, colon: string, held: string) =>
      held === "" || !isSecret(name, held)
        ? field
        : `\\"${name}\\"${colon}\\"${REDACTED}`,
    );
}

// Longer than the shortest text any shape above needs to be known by.
const EDGE = 2048;

// The start of a text, scrubbed, without scrubbing all of it. Cutting first
// can leave part of a secret at the edge. One that could still end is taken
// for a secret, and one too short to be known is in the last stretch, which is
// read and never returned.
export function scrubbedPrefix(
  text: string,
  limit: number,
): { readonly text: string; readonly whole: boolean } {
  const window = 2 * limit + EDGE;
  let clean = scrubSecrets(text.slice(0, window));
  if (text.length <= window) {
    return { text: clean.slice(0, limit), whole: clean.length <= limit };
  }
  for (const [shape, instead] of CUT) clean = clean.replace(shape, instead);
  const safe = Math.max(0, clean.length - EDGE);
  return { text: clean.slice(0, Math.min(limit, safe)), whole: false };
}
