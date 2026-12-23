import path from "node:path";
import { GauntletError } from "../base/errors.ts";
import { isRecord, type Json, type JsonObject } from "../base/json.ts";
import { parseJsonAt } from "../base/strict-json.ts";

// Rewrites the servers of a client's configuration, so that each one runs
// behind the gateway:
//
//   { "command": "node", "args": ["server.js"], "env": { "KEY": "..." } }
//   { "command": "gauntlet",
//     "args": ["guard", "--name", "files", "--pass-env", "KEY", "--",
//              "node", "server.js"], "env": { "KEY": "..." } }
//
// Everything the entry had is still in it, so unwrap needs no other file.

export type WrapOptions = {
  // What starts the gateway: gauntlet, or npx and gauntlet.
  readonly launcher: readonly string[];
  readonly policy?: string;
  readonly observe?: boolean;
};

export type Rewrite = {
  readonly text: string;
  readonly changed: readonly string[];
  // Servers that stay as they are, and why.
  readonly kept: readonly { readonly name: string; readonly reason: string }[];
};

const KEYS = ["mcpServers", "servers"];
// For --was, which remembers what unwrap could not know otherwise.
const NO_ARGS = "no-args";
const HEADER_PREFIX = "GAUNTLET_HEADER_";

export function wrapConfig(text: string, options: WrapOptions): Rewrite {
  return rewrite(text, (name, entry) => {
    if (isWrapped(entry)) return "it is behind the gateway already";
    const flags = ["guard", "--name", serverName(name)];
    if (options.policy !== undefined) flags.push("--policy", options.policy);
    if (options.observe) flags.push("--observe");
    const [launcher = "gauntlet", ...before] = options.launcher;
    const { command, args = [], url, headers = {}, env = {}, ...rest } = entry;
    if (!isRecord(env) || !isRecord(headers)) return "it is not understood";
    if (typeof command === "string" && isStrings(args)) {
      const passed = Object.keys(env);
      if (passed.some((key) => key.includes(",")))
        return "it is not understood";
      if (passed.length > 0) flags.push("--pass-env", passed.join(","));
      if (entry.args === undefined) flags.push("--was", NO_ARGS);
      return {
        ...entry,
        command: launcher,
        args: [...before, ...flags, "--", command, ...args],
      };
    }
    if (typeof url !== "string") return "it has no command and no url";
    if (rest.type === "sse") {
      return "it uses the HTTP+SSE transport of 2024, which the gateway does not speak";
    }
    // On a command line every user of the machine can read them.
    const secrets: Record<string, Json> = {};
    for (const [index, [header, value]] of Object.entries(headers).entries()) {
      const variable = `${HEADER_PREFIX}${index + 1}`;
      if (typeof value !== "string") return "it is not understood";
      secrets[variable] = value;
      flags.push("--header-env", `${header}=${variable}`);
    }
    const { type, ...others } = rest;
    // Remembered for unwrap, since "http" and nothing mean the same.
    if (typeof type === "string") flags.push("--was", type);
    return {
      ...others,
      command: launcher,
      args: [...before, ...flags, "--url", url],
      ...(Object.keys({ ...env, ...secrets }).length > 0
        ? { env: { ...(env as JsonObject), ...secrets } }
        : {}),
    };
  });
}

export function unwrapConfig(text: string): Rewrite {
  return rewrite(text, (_name, entry) => {
    if (!isWrapped(entry)) return "it is not behind the gateway";
    const args = entry.args as readonly string[];
    const from = args.indexOf("guard");
    const flags = args.slice(from);
    const end = flags.indexOf("--");
    if (end !== -1) {
      const [command, ...given] = flags.slice(end + 1);
      if (command === undefined) return "it has no command after --";
      const { args: _none, ...rest } = entry;
      const was = flags.slice(0, end).includes(NO_ARGS);
      return was ? { ...rest, command } : { ...entry, command, args: given };
    }
    const value = (flag: string): string | undefined =>
      flags[flags.indexOf(flag) + 1];
    const url = flags.includes("--url") ? value("--url") : undefined;
    if (url === undefined) return "it has no url";
    const { command: _c, args: _a, env = {}, ...rest } = entry;
    const kept = new Map(Object.entries(env as JsonObject));
    const headers: Record<string, Json> = {};
    for (const [index, flag] of flags.entries()) {
      if (flag !== "--header-env") continue;
      const pair = flags[index + 1] ?? "";
      const at = pair.lastIndexOf("=");
      const variable = pair.slice(at + 1);
      headers[pair.slice(0, at)] = kept.get(variable) ?? "";
      kept.delete(variable);
    }
    return {
      ...rest,
      ...(flags.includes("--was") ? { type: value("--was") ?? "" } : {}),
      url,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(kept.size > 0 ? { env: Object.fromEntries(kept) } : {}),
    };
  });
}

function rewrite(
  text: string,
  change: (name: string, entry: JsonObject) => JsonObject | string,
): Rewrite {
  const parsed = parseJsonAt(text, {
    allowTrailingCommas: false,
    rejectDuplicateKeys: true,
    maxDepth: 64,
  });
  if (!parsed.ok) {
    throw new GauntletError(
      "invalid-config",
      `the file is not plain JSON: ${parsed.reason}. A file with comments would lose them, so change it by hand`,
    );
  }
  const root = parsed.value;
  const key = isRecord(root)
    ? KEYS.find((name) => isRecord(root[name]))
    : undefined;
  if (!isRecord(root) || key === undefined) {
    throw new GauntletError(
      "invalid-config",
      "the file has no mcpServers. Only that format is understood",
    );
  }
  const changed: string[] = [];
  const kept: { name: string; reason: string }[] = [];
  const entries = Object.entries(root[key] as JsonObject).map(
    ([name, entry]): [string, Json] => {
      const next = isRecord(entry)
        ? change(name, entry as JsonObject)
        : "it is not an object";
      if (typeof next === "string") {
        kept.push({ name, reason: next });
        return [name, entry];
      }
      changed.push(name);
      return [name, next];
    },
  );
  const result = Object.fromEntries(
    Object.entries(root).map(([name, value]) =>
      name === key ? [name, Object.fromEntries(entries)] : [name, value],
    ),
  );
  const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? "  ";
  const end = text.endsWith("\n") ? "\n" : "";
  return { text: JSON.stringify(result, null, indent) + end, changed, kept };
}

function isWrapped(entry: JsonObject): boolean {
  const { command, args } = entry;
  if (typeof command !== "string" || !isStrings(args)) return false;
  const at = args.indexOf("guard");
  // --name is what wrap writes first, and a server of that name has not.
  if (at === -1 || args[at + 1] !== "--name") return false;
  return [command, ...args.slice(0, at)].some((part) =>
    /^gauntlet(?:$|\.|@)/.test(path.basename(part)),
  );
}

function isStrings(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

// Any text can be the name in a client. The gateway takes letters, digits, and
// hyphens.
export function serverName(name: string): string {
  const clean = name
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "");
  return clean === "" ? "server" : clean;
}

// The lines that differ. Values of env and headers are left out: a terminal
// keeps what it shows.
export function diffText(before: string, after: string): readonly string[] {
  const [left, right] = [before, after].map((text) =>
    hideValues(text).split("\n"),
  ) as [string[], string[]];
  let start = 0;
  while (start < left.length && left[start] === right[start]) start += 1;
  // The longest common subsequence, on what is left. A configuration has some
  // hundred lines.
  const [a, b] = [left.slice(start), right.slice(start)];
  if (a.length * b.length > MAX_DIFF_CELLS) {
    return [...a.map((line) => `- ${line}`), ...b.map((line) => `+ ${line}`)];
  }
  const table = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  const cell = (i: number, j: number): number => table[i]?.[j] ?? 0;
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      (table[i] as number[])[j] =
        a[i] === b[j]
          ? cell(i + 1, j + 1) + 1
          : Math.max(cell(i + 1, j), cell(i, j + 1));
    }
  }
  const lines: string[] = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (
      j >= b.length ||
      (i < a.length && cell(i + 1, j) >= cell(i, j + 1))
    ) {
      lines.push(`- ${a[i]}`);
      i += 1;
    } else {
      lines.push(`+ ${b[j]}`);
      j += 1;
    }
  }
  return lines;
}

const MAX_DIFF_CELLS = 4_000_000;

function hideValues(text: string): string {
  const visit = (value: Json, hidden: boolean): Json => {
    if (Array.isArray(value)) return value.map((item) => visit(item, hidden));
    if (!isRecord(value)) return hidden && value !== null ? "..." : value;
    return Object.fromEntries(
      (Object.entries(value) as [string, Json][]).map(([key, item]) => [
        key,
        visit(item, hidden || key === "env" || key === "headers"),
      ]),
    );
  };
  return JSON.stringify(visit(JSON.parse(text) as Json, false), null, 2);
}
