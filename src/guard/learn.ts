import path from "node:path";
import { GauntletError } from "../base/errors.ts";
import { isRecord, type Json, type JsonObject } from "../base/json.ts";
import type { JournalRecord } from "../journal/index.ts";
import { compilePolicy } from "../policy/index.ts";
import type { ToolEffect } from "../policy/types.ts";
import { hiddenCharacters } from "./inspect.ts";
import { REDACTED } from "./secrets.ts";

// Writes the narrowest policy that lets through what a journal has seen. It
// is a draft: what was seen is not what is needed, and an attack that was in
// the journal is in the policy.

type SeenCall = {
  readonly session: string;
  readonly at: number;
  readonly server: string;
  readonly tool: string;
  readonly effect: ToolEffect;
  readonly args: JsonObject;
  readonly approved: boolean;
};

export type Draft = {
  readonly text: string;
  readonly calls: number;
  // Calls that the draft denies all the same: a path that no root can hold,
  // for one.
  readonly uncovered: number;
};

const MAX_CALLS = 50_000;
const MAX_TOOLS = 500;
const MAX_ROOTS = 4;
const MAX_LISTED = 8;
const MAX_PATHS = 32;
const MAX_LISTED_CHARS = 80;
const MIN_LIMIT = 10;
const MINUTE = 60_000;

export async function learnPolicy(
  records: AsyncIterable<JournalRecord>,
): Promise<Draft> {
  const calls: SeenCall[] = [];
  let withoutArgs = 0;
  let left = 0;
  for await (const { stream, type, data, ts } of records) {
    if (type !== "call" || !isRecord(data)) continue;
    if (!stream.startsWith("guard:") || data.action !== "forwarded") continue;
    // Resources and prompts have a switch and no rule.
    if (data.definition === "") continue;
    if (!isRecord(data.args)) {
      withoutArgs += 1;
      continue;
    }
    if (calls.length >= MAX_CALLS) {
      left += 1;
      continue;
    }
    calls.push({
      session: stream,
      at: ts,
      server: String(data.server),
      tool: String(data.tool),
      effect: data.effect as ToolEffect,
      args: data.args as JsonObject,
      approved: typeof data.approval === "string",
    });
  }
  if (calls.length === 0) {
    throw new GauntletError(
      "not-found",
      withoutArgs > 0
        ? "the journal has no arguments. Set journal.args to true and collect calls again"
        : "the journal has no calls that ran. Run the gateway with --observe first",
    );
  }
  const groups = new Map<string, SeenCall[]>();
  for (const call of calls) {
    const key = JSON.stringify([call.server, call.tool]);
    const group = groups.get(key);
    if (group) group.push(call);
    else groups.set(key, [call]);
  }
  if (groups.size > MAX_TOOLS) {
    throw new GauntletError(
      "limit-exceeded",
      `the journal has calls to more than ${MAX_TOOLS} tools`,
    );
  }
  const names = new Set<string>();
  const rules = [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, group]) => ruleFor(group, names));
  const times = calls.map((call) => call.at);
  const [first, last] = [times.reduce(least), times.reduce(most)].map((at) =>
    new Date(at).toISOString(),
  );
  const text = `# A draft, made from ${calls.length} calls between ${first} and ${last}.
# Read every rule before you use it. It allows what was seen, the mistakes and
# the attacks among it, and denies what was not seen yet.
${left > 0 ? `# ${left} calls more were left out.\n` : ""}
policy "learned"

${rules.join("\n\n")}

# Worth having once the sessions read text from outside:
#
# rule after-outside-text {
#   when tainted and effect != "read"
#   ask "the session has read text from outside"
# }

default deny "not seen when this policy was made"
`;
  const policy = compilePolicy(text);
  const uncovered = calls.filter((call) => {
    const decision = policy.evaluate({
      server: call.server,
      tool: call.tool,
      toolEffect: call.effect,
      args: call.args,
      principal: "",
      session: call.session,
      taint: "trusted",
      now: call.at,
      labels: {},
    });
    return decision.effect === "deny";
  }).length;
  return { text, calls: calls.length, uncovered };
}

const least = (a: number, b: number): number => Math.min(a, b);
const most = (a: number, b: number): number => Math.max(a, b);

function ruleFor(calls: readonly SeenCall[], names: Set<string>): string {
  const [{ server, tool, effect }] = calls as [SeenCall];
  const base =
    `${server}-${tool}`
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .replace(/^(?=\d)/, "t") || "tool";
  let name = base;
  for (let index = 2; names.has(name); index += 1) name = `${base}-${index}`;
  names.add(name);

  const seen = new Map<string, Json[]>();
  for (const { args } of calls) {
    for (const [key, value] of Object.entries(args)) {
      const values = seen.get(key);
      if (values) values.push(value);
      else seen.set(key, [value]);
    }
  }
  const lines = [`server == ${quoted(server)}`, `tool == ${quoted(tool)}`];
  const keys = [...seen.keys()].sort();
  lines.push(
    keys.length === 0
      ? "count(args) == 0"
      : `all(name in keys(args), name in [${keys.map(quoted).join(", ")}])`,
  );
  for (const key of keys) {
    const values = seen.get(key) ?? [];
    const field = /^[A-Za-z_]\w*$/.test(key)
      ? `args.${key}`
      : `args[${quoted(key)}]`;
    const condition = conditionFor(key, field, values);
    if (condition === undefined) continue;
    lines.push(
      values.length === calls.length
        ? condition
        : `(not has(${field}) or (${condition}))`,
    );
  }
  // What cannot be taken back is not allowed on the ground that it happened.
  // Nor is what a person let through once.
  const approved = calls.some((call) => call.approved);
  const verdict = approved
    ? `ask ${quoted(`a person approved ${tool} before`)}`
    : effect === "read" || effect === "write"
      ? "allow"
      : `ask ${quoted(`${tool} is ${effect === "unknown" ? "of unknown effect" : effect}`)}`;
  return `# ${calls.length} ${calls.length === 1 ? "call" : "calls"}, effect ${effect}
rule ${name} {
  when ${lines.join("\n    and ")}
  ${verdict}
  limit ${Math.max(MIN_LIMIT, 2 * busiest(calls))} per 1m by session
}`;
}

const PATHLIKE =
  /(?:^|[_-])(?:path|file|filename|dir|directory|folder|cwd|root|source|src|destination|dest|target)s?$|(?:Path|File|Dir|Directory|Folder)$/;

function conditionFor(
  key: string,
  field: string,
  values: readonly Json[],
): string | undefined {
  // The journal has no secrets, so nothing can be said about them.
  if (values.some((value) => JSON.stringify(value).includes(REDACTED))) {
    return undefined;
  }
  if (values.every((value) => typeof value === "string")) {
    return forStrings(key, field, values);
  }
  if (values.every((value) => typeof value === "number")) {
    const [low, high] = [values.reduce(least), values.reduce(most)].map(String);
    // The language writes no exponents.
    if (/e/.test(`${low}${high}`)) return `type(${field}) == "number"`;
    return low === high
      ? `${field} == ${low}`
      : `${field} >= ${low} and ${field} <= ${high}`;
  }
  if (values.every((value) => typeof value === "boolean")) {
    return new Set(values).size === 1
      ? `${field} == ${values[0]}`
      : `type(${field}) == "bool"`;
  }
  const paths = values.flat();
  if (
    PATHLIKE.test(key) &&
    values.every(Array.isArray) &&
    paths.every((item) => typeof item === "string")
  ) {
    const roots = rootsOf(paths.filter(canBeRoot));
    if (roots) return `all(item in ${field}, item within ${list(roots)})`;
  }
  return sizeLimit(field, values);
}

function forStrings(
  key: string,
  field: string,
  values: readonly string[],
): string {
  const urls = values.map(readUrl);
  if (urls.every((url) => url !== undefined)) {
    const schemes = distinct(urls.map((url) => url.protocol.slice(0, -1)));
    const hosts = distinct(urls.map((url) => url.hostname));
    return `scheme(${field}) in ${list(schemes)}\n    and host(${field}) in ${list(hosts)}`;
  }
  if (
    PATHLIKE.test(key) ||
    values.every((value) => value.startsWith("/") || value.startsWith("./"))
  ) {
    // Without a directory that holds them, only the paths themselves. How
    // long a path is says nothing about where it goes.
    const roots = rootsOf(values.filter(canBeRoot));
    return roots
      ? `${field} within ${list(roots)}`
      : `${field} in ${list(distinct(values).slice(0, MAX_PATHS))}`;
  }
  const found = distinct(values);
  const short = found.every((value) => value.length <= MAX_LISTED_CHARS);
  const isCommand = /^(?:command|cmd|script)$/i.test(key);
  // Three values in three calls say nothing about the fourth. A command is
  // listed anyway, since the length of one is no limit at all.
  if (
    isCommand ||
    (short && found.length <= MAX_LISTED && values.length >= 3 * found.length)
  ) {
    return `${field} in ${list(found)}`;
  }
  return sizeLimit(field, values);
}

function sizeLimit(field: string, values: readonly Json[]): string {
  const largest = values
    .map((value) =>
      Buffer.byteLength(
        typeof value === "string" ? value : JSON.stringify(value),
      ),
    )
    .reduce(most);
  return `size(${field}) <= ${2 ** Math.ceil(Math.log2(Math.max(64, largest)))}B`;
}

// The policy language takes no root that two systems read differently.
function canBeRoot(value: string): boolean {
  return (
    value !== "" &&
    !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) &&
    !/[\\\p{C}\p{Z}]/u.test(value.replaceAll(" ", "")) &&
    hiddenCharacters(value).length === 0
  );
}

// The directories that hold all of the paths, a few of them at most. A root
// that would be the whole disk is no root, and then there is none.
export function rootsOf(paths: readonly string[]): string[] | undefined {
  if (paths.length === 0) return undefined;
  let roots = distinct(
    paths.map((value) => {
      const clean = path.posix.normalize(value).replace(/(?<=.)\/$/, "");
      // A name with a dot in it is taken for a file, and its directory is the
      // root. Anything else can be the directory itself.
      return path.posix.basename(clean).lastIndexOf(".") > 0
        ? path.posix.dirname(clean)
        : clean;
    }),
  );
  const covers = (root: string, other: string): boolean =>
    root === "."
      ? !other.startsWith("/") && !other.startsWith("..")
      : other === root ||
        other.startsWith(root.endsWith("/") ? root : `${root}/`);
  const outermost = (): string[] =>
    roots.filter(
      (root) => !roots.some((other) => other !== root && covers(other, root)),
    );
  roots = outermost();
  while (roots.length > MAX_ROOTS) {
    // Joins the two that have the most in common.
    let best: { readonly depth: number; readonly join: string } | undefined;
    for (const [index, a] of roots.entries()) {
      for (const b of roots.slice(index + 1)) {
        const join = common(a, b);
        const depth = join.split("/").length;
        if (!best || depth > best.depth) best = { depth, join };
      }
    }
    roots = distinct([...roots, best?.join ?? "/"]);
    roots = outermost();
  }
  return roots.some((root) => root === "/" || root.startsWith(".."))
    ? undefined
    : roots;
}

function common(a: string, b: string): string {
  const [left, right] = [a.split("/"), b.split("/")];
  const same: string[] = [];
  for (const [index, part] of left.entries()) {
    if (part !== right[index]) break;
    same.push(part);
  }
  if (same.length === 0) return a.startsWith("/") ? "/" : ".";
  return same.join("/") || "/";
}

function readUrl(value: string): URL | undefined {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return undefined;
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

// The most calls of one session in a minute.
function busiest(calls: readonly SeenCall[]): number {
  const sessions = new Map<string, number[]>();
  for (const { session, at } of calls) {
    const times = sessions.get(session);
    if (times) times.push(at);
    else sessions.set(session, [at]);
  }
  let peak = 0;
  for (const times of sessions.values()) {
    times.sort((a, b) => a - b);
    let start = 0;
    for (const [end, at] of times.entries()) {
      while (at - (times[start] as number) >= MINUTE) start += 1;
      peak = Math.max(peak, end - start + 1);
    }
  }
  return peak;
}

function distinct(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function list(values: readonly string[]): string {
  return `[${values.map(quoted).join(", ")}]`;
}

// A string of the policy language, where a character that does not show has
// to be written out.
function quoted(text: string): string {
  const hidden = new Set(hiddenCharacters(text));
  let out = "";
  for (const character of text) {
    if (character === "\\" || character === '"') out += `\\${character}`;
    else if (/[\s\p{C}\p{Z}]/u.test(character) && character !== " ") {
      out += escaped(character);
    } else out += hidden.has(character) ? escaped(character) : character;
  }
  return `"${out}"`;
}

function escaped(character: string): string {
  return `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`;
}
