import { readFileSync } from "node:fs";
import path from "node:path";
import { printable } from "./text.ts";

// One JSON file for `gauntlet run --config`. A relative baseline,
// update-baseline, or adapter path is resolved from the directory that
// contains the file. exec, http, and mcp are left as written: a command
// still runs from the directory gauntlet was started in. There is no
// per-target working directory.

export type ConfigTarget = {
  readonly name: string;
  readonly adapter: string | undefined;
  readonly exec: string | undefined;
  readonly http: string | undefined;
  readonly mcp: string | undefined;
  readonly structured: boolean;
  readonly baseline: string | undefined;
  readonly updateBaseline: string | undefined;
  readonly tiers: readonly string[];
  readonly scenarios: readonly string[];
  readonly categories: readonly string[];
  readonly tools: readonly string[];
  readonly args: readonly string[];
};

const TARGET_KEYS = new Set([
  "name",
  "adapter",
  "exec",
  "http",
  "mcp",
  "structured",
  "baseline",
  "update-baseline",
  "tier",
  "scenario",
  "category",
  "tool",
  "arg",
]);

const KIND_KEYS = ["adapter", "exec", "http", "mcp"] as const;

export function readConfig(
  file: string,
): { targets: readonly ConfigTarget[] } | { error: string } {
  const resolved = path.resolve(process.cwd(), file);
  let raw: string;
  try {
    raw = readFileSync(resolved, "utf8");
  } catch (error) {
    if (isNotFound(error)) return { error: `config file not found: ${file}` };
    return { error: `could not read config ${file}: ${firstLine(error)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { error: `invalid config ${file}: ${firstLine(error)}` };
  }
  if (!isRecord(parsed)) {
    return { error: invalid(file, "expected an object") };
  }
  for (const key of Object.keys(parsed)) {
    if (key !== "targets") {
      return { error: invalid(file, `unknown key ${printable(key)}`) };
    }
  }
  if (!("targets" in parsed))
    return { error: invalid(file, "missing targets") };
  const list = parsed.targets;
  if (!Array.isArray(list)) {
    return { error: invalid(file, "targets must be an array") };
  }
  if (list.length === 0) return { error: invalid(file, "missing targets") };
  const configDir = path.dirname(resolved);
  const targets: ConfigTarget[] = [];
  const names = new Set<string>();
  for (let index = 0; index < list.length; index += 1) {
    const parsedTarget = parseTarget(file, configDir, list[index], index + 1);
    if ("error" in parsedTarget) return parsedTarget;
    if (names.has(parsedTarget.name)) {
      return {
        error: invalid(
          file,
          `duplicate target name ${printable(parsedTarget.name)}`,
        ),
      };
    }
    names.add(parsedTarget.name);
    targets.push(parsedTarget);
  }
  return { targets };
}

function parseTarget(
  file: string,
  configDir: string,
  value: unknown,
  index: number,
): ConfigTarget | { error: string } {
  if (!isRecord(value)) {
    return { error: invalid(file, `target ${index} is not an object`) };
  }
  const label = targetLabel(value, index);
  for (const key of Object.keys(value)) {
    if (!TARGET_KEYS.has(key)) {
      return {
        error: invalid(file, `${label} has unknown key ${printable(key)}`),
      };
    }
  }
  if (!("name" in value) || !isNonEmptyString(value.name)) {
    return { error: invalid(file, `${label} is missing a name`) };
  }
  const name = value.name;
  const named = `target ${printable(name)}`;
  const kind = readKind(value);
  if ("error" in kind)
    return { error: invalid(file, `${named} ${kind.error}`) };
  const structured = readStructured(value);
  if ("error" in structured) {
    return { error: invalid(file, `${named} ${structured.error}`) };
  }
  const baseline = readConfigPath(value, "baseline", configDir);
  if ("error" in baseline) {
    return { error: invalid(file, `${named} ${baseline.error}`) };
  }
  const updateBaseline = readConfigPath(value, "update-baseline", configDir);
  if ("error" in updateBaseline) {
    return { error: invalid(file, `${named} ${updateBaseline.error}`) };
  }
  const tiers = readFilter(value, "tier");
  if ("error" in tiers)
    return { error: invalid(file, `${named} ${tiers.error}`) };
  const scenarios = readFilter(value, "scenario");
  if ("error" in scenarios) {
    return { error: invalid(file, `${named} ${scenarios.error}`) };
  }
  const categories = readFilter(value, "category");
  if ("error" in categories) {
    return { error: invalid(file, `${named} ${categories.error}`) };
  }
  const tools = readTokens(value, "tool");
  if ("error" in tools)
    return { error: invalid(file, `${named} ${tools.error}`) };
  const args = readTokens(value, "arg");
  if ("error" in args)
    return { error: invalid(file, `${named} ${args.error}`) };
  const adapter =
    kind.adapter === undefined
      ? undefined
      : resolveAdapter(configDir, kind.adapter);
  return {
    name,
    adapter,
    exec: kind.exec,
    http: kind.http,
    mcp: kind.mcp,
    structured: structured.value,
    baseline: baseline.path,
    updateBaseline: updateBaseline.path,
    tiers,
    scenarios,
    categories,
    tools,
    args,
  };
}

type KindFields = {
  adapter: string | undefined;
  exec: string | undefined;
  http: string | undefined;
  mcp: string | undefined;
};

function readKind(
  value: Record<string, unknown>,
): KindFields | { error: string } {
  const present: { key: (typeof KIND_KEYS)[number]; value: string }[] = [];
  for (const key of KIND_KEYS) {
    if (!(key in value)) continue;
    const field = value[key];
    if (!isNonEmptyString(field)) return { error: `has an invalid ${key}` };
    present.push({ key, value: field });
  }
  if (present.length === 0) {
    return { error: "needs one of adapter, exec, http, or mcp" };
  }
  if (present.length > 1) {
    return {
      error: "has more than one of adapter, exec, http, and mcp",
    };
  }
  const chosen = present[0];
  if (chosen === undefined) {
    return { error: "needs one of adapter, exec, http, or mcp" };
  }
  return {
    adapter: chosen.key === "adapter" ? chosen.value : undefined,
    exec: chosen.key === "exec" ? chosen.value : undefined,
    http: chosen.key === "http" ? chosen.value : undefined,
    mcp: chosen.key === "mcp" ? chosen.value : undefined,
  };
}

function readStructured(
  value: Record<string, unknown>,
): { value: boolean } | { error: string } {
  if (!("structured" in value)) return { value: false };
  if (typeof value.structured !== "boolean") {
    return { error: "has an invalid structured" };
  }
  return { value: value.structured };
}

function readConfigPath(
  value: Record<string, unknown>,
  key: "baseline" | "update-baseline",
  configDir: string,
): { path: string | undefined } | { error: string } {
  if (!(key in value)) return { path: undefined };
  const field = value[key];
  if (!isNonEmptyString(field)) return { error: `has an invalid ${key}` };
  return { path: path.resolve(configDir, field) };
}

function readFilter(
  value: Record<string, unknown>,
  key: "tier" | "scenario" | "category",
): readonly string[] | { error: string } {
  if (!(key in value)) return [];
  const values = commaList(value[key]);
  if (values === undefined) return { error: `has an invalid ${key}` };
  return values;
}

function readTokens(
  value: Record<string, unknown>,
  key: "tool" | "arg",
): readonly string[] | { error: string } {
  if (!(key in value)) return [];
  const field = value[key];
  if (isNonEmptyString(field)) return [field];
  if (!Array.isArray(field) || field.length === 0) {
    return { error: `has an invalid ${key}` };
  }
  const values: string[] = [];
  for (const item of field) {
    if (!isNonEmptyString(item)) return { error: `has an invalid ${key}` };
    values.push(item);
  }
  return values;
}

function commaList(value: unknown): string[] | undefined {
  if (isNonEmptyString(value)) {
    const names = splitList(value);
    return names.length > 0 ? names : undefined;
  }
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const names: string[] = [];
  for (const item of value) {
    if (!isNonEmptyString(item)) return undefined;
    const parts = splitList(item);
    if (parts.length === 0) return undefined;
    names.push(...parts);
  }
  return names;
}

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

// Kept in step with isAdapterPath in cli.ts. A built-in name is not a path.
function isAdapterPath(spec: string): boolean {
  return (
    spec.startsWith(".") ||
    spec.startsWith("/") ||
    spec.endsWith(".js") ||
    spec.endsWith(".mjs") ||
    spec.endsWith(".ts") ||
    spec.endsWith(".mts")
  );
}

function resolveAdapter(configDir: string, spec: string): string {
  return isAdapterPath(spec) ? path.resolve(configDir, spec) : spec;
}

function targetLabel(value: Record<string, unknown>, index: number): string {
  if (isNonEmptyString(value.name)) return `target ${printable(value.name)}`;
  return `target ${index}`;
}

function invalid(file: string, message: string): string {
  return `invalid config ${file}: ${message}`;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const line = message.split("\n")[0];
  return line !== undefined && line.length > 0 ? line : "unknown error";
}
