// What a log line must not carry. A name decides for a whole value, and a shape
// decides inside a string. Neither knows every secret: a password in a plain
// sentence looks like any other word.

// Matched against the key in lower case without separators, so that apiKey,
// API_KEY, and x-api-key are one name.
const SECRET_NAME =
  /(?:authorization|cookies?|passwords?|passwd|passphrases?|secrets?|credentials?|tokens?|(?:api|private|access|secret|signing|encryption)keys?)$/;
const TOKEN_COUNT =
  /(?:input|output|max|min|total|prompt|completion|cached?|reasoning|thinking|used|remaining|read|write|creation|budget|limit)tokens$/;

// A place in a list, or the name of a request. Without it nobody can ask for
// the next page, and a recorded answer cannot be played back. The whole name
// has to match: a facebookPageToken opens a page of another kind.
const PLACE =
  /^(?:(?:next|prev|previous)?(?:page|sync|continuation|cursor)|next|continue|progress)token$/;
// SYNC_TOKEN is how a variable is written, and what a variable holds is a key.
const VARIABLE = /^[A-Z][A-Z0-9_]*$/;

export function isSecret(key: string, value: unknown): boolean {
  const name = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!SECRET_NAME.test(name)) return false;
  if (PLACE.test(name) && !VARIABLE.test(key)) return false;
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
  // GitLab, npm, Slack, AWS, and Google.
  [
    /\b(?:[sr]k[-_][\w-]{8,}|gh[opusr]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{16,}|npm_\w{16,}|xox[a-z]-[\w-]{8,}|A[KS]IA[0-9A-Z]{16}\b|AIza[\w-]{30,})/g,
    REDACTED,
  ],
];

// A JSON Web Token is three parts with dots between them, and the first one
// starts with {" in base64. A pattern for that tries every eyJ in a run and
// reads to its end each time, so the parts are counted here.
const TOKEN_RUN = /[\w.-]{8,}/g;
const TOKEN_HEAD = "eyJ";
const MIN_TOKEN_PART = 8;

function scrubToken(run: string, cut: boolean): string {
  if (!run.includes(TOKEN_HEAD)) return run;
  const parts = run.split(".");
  const clean: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] as string;
    const start = part.indexOf(TOKEN_HEAD);
    const claims = parts[index + 1];
    const whole =
      part.length - start >= TOKEN_HEAD.length + MIN_TOKEN_PART &&
      claims !== undefined &&
      claims.length >= MIN_TOKEN_PART &&
      parts[index + 2] !== undefined;
    if (start !== -1 && (whole || (cut && index + 3 >= parts.length))) {
      clean.push(part.slice(0, start) + REDACTED);
      index += 2;
    } else {
      clean.push(part);
    }
  }
  return clean.join(".");
}

// A field in JSON text: arguments of a call, the body of a reply, a cassette.
// Read as text and not parsed, because the text may be cut short or have a key
// twice, and what is not a secret has to stay as it was written. The second
// form is JSON inside a JSON string.
const FIELDS: readonly { readonly name: RegExp; readonly quote: string }[] = [
  { name: /"([\w.$@ -]{1,128})"\s{0,8}:\s{0,8}/g, quote: '"' },
  { name: /\\"([\w.$@ -]{1,128})\\"\s{0,8}:\s{0,8}/g, quote: '\\"' },
];

function scrubFields(text: string, pattern: RegExp, quote: string): string {
  let clean = "";
  let done = 0;
  // A copy: lastIndex is state, and the pattern is shared.
  const names = new RegExp(pattern);
  for (let match = names.exec(text); match; match = names.exec(text)) {
    const start = names.lastIndex;
    const opened = text.startsWith(quote, start);
    // A list goes as a whole. What is in an object has names of its own.
    if (!opened && !/[[\d-]/.test(text[start] ?? "")) continue;
    const value = opened || text[start] === "[" ? "text" : 0;
    if (!isSecret(match[1] as string, value)) continue;
    const end = endOfValue(text, start, quote);
    if (end === start + 2 * quote.length && opened) continue;
    clean += `${text.slice(done, start)}${quote}${REDACTED}${quote}`;
    done = end;
    names.lastIndex = end;
  }
  return clean + text.slice(done);
}

// Where the string, list, or number that starts here ends. The end of the
// text, when it was cut short.
function endOfValue(text: string, start: number, quote: string): number {
  if (/[\d-]/.test(text[start] as string)) {
    let end = start + 1;
    while (/[\d.eE+-]/.test(text[end] ?? "")) end += 1;
    return end;
  }
  let depth = 0;
  let inside = false;
  for (let at = start; at < text.length; ) {
    if (text.startsWith(quote, at)) {
      inside = !inside;
      at += quote.length;
    } else if (text[at] === "\\") {
      // Escaped twice in the inner form: \\\" is a quote in the string.
      const wide = quote.length > 1 && text[at + 1] === "\\";
      at += wide ? (text[at + 2] === "\\" ? 4 : 2) : 2;
      continue;
    } else if (quote.length > 1 && text[at] === '"') {
      // The string around the inner JSON ends here, so that was cut short.
      return at;
    } else {
      if (!inside && text[at] === "[") depth += 1;
      if (!inside && text[at] === "]") depth -= 1;
      at += 1;
    }
    if (!inside && depth === 0) return at;
  }
  return text.length;
}

export function scrubSecrets(text: string): string {
  return scrub(text, false);
}

function scrub(text: string, cut: boolean): string {
  let clean = text;
  for (const [shape, instead] of SHAPES) clean = clean.replace(shape, instead);
  clean = clean.replace(TOKEN_RUN, (run, at: number, all: string) =>
    scrubToken(run, cut && at + run.length === all.length),
  );
  // The password of a URL whose @ is past the cut.
  if (cut) {
    clean = clean.replace(/:\/\/[^\s/?#"'<>]*$/, `://${REDACTED}`);
  }
  if (!clean.includes('"')) return clean;
  for (const { name, quote } of FIELDS) clean = scrubFields(clean, name, quote);
  return clean;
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
  const clean = scrub(text.slice(0, window), text.length > window);
  if (text.length <= window) {
    return { text: clean.slice(0, limit), whole: clean.length <= limit };
  }
  const safe = Math.max(0, clean.length - EDGE);
  return { text: clean.slice(0, Math.min(limit, safe)), whole: false };
}
