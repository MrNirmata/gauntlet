import { open } from "node:fs/promises";
import {
  configError,
  type Decoder,
  join,
  type Problem,
  tryDecode,
} from "./decode.ts";
import { GauntletError } from "./errors.ts";
import { isPlainObject, setOwn } from "./json.ts";
import { parseJsonAt } from "./strict-json.ts";

export type ConfigOptions = {
  // The only place that ${env:NAME} reads from.
  readonly env: Readonly<Record<string, string | undefined>>;
};

const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
const MAX_CONFIG_DEPTH = 64;

// JSON with comments and trailing commas. ${env:NAME} in a string value is
// replaced by that variable, once: what the variable holds is not expanded
// again, and a key is never expanded. An error names the variable and the
// place, and no error here repeats a value.
export async function loadConfig<T>(
  path: string,
  decoder: Decoder<T>,
  options: ConfigOptions,
): Promise<T> {
  const text = await readText(path);
  const parsed = parseJsonAt(text, {
    allowComments: true,
    allowTrailingCommas: true,
    rejectDuplicateKeys: true,
    rejectInexactNumbers: true,
    maxDepth: MAX_CONFIG_DEPTH,
  });
  if (!parsed.ok) {
    const before = text.slice(0, parsed.index).split("\n");
    const line = before.length;
    const column = [...(before.at(-1) ?? "")].length + 1;
    throw new GauntletError(
      "invalid-config",
      `${path}:${line}:${column}: ${parsed.reason}`,
      { details: { path, line, column } },
    );
  }
  const problems: Problem[] = [];
  const value = expand(parsed.value, "", options.env, problems);
  if (problems.length > 0) throw configError(path, problems);
  const result = tryDecode(decoder, value);
  if (result.ok) return result.value;
  throw configError(path, result.problems, result.more);
}

async function readText(path: string): Promise<string> {
  const file = await open(path, "r").catch((error: unknown) => {
    const missing =
      error instanceof Error && "code" in error && error.code === "ENOENT";
    throw new GauntletError(
      missing ? "not-found" : "invalid-config",
      missing ? `${path} does not exist` : `${path} cannot be opened`,
      { cause: error },
    );
  });
  try {
    const { size } = await file.stat();
    if (size > MAX_CONFIG_BYTES) {
      throw new GauntletError(
        "limit-exceeded",
        `${path} is larger than ${MAX_CONFIG_BYTES} bytes`,
      );
    }
    const bytes = await file.readFile();
    // Drops a byte order mark, which some editors write.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof GauntletError) throw error;
    const why = error instanceof TypeError ? "is not UTF-8" : "cannot be read";
    throw new GauntletError("invalid-config", `${path} ${why}`, {
      cause: error,
    });
  } finally {
    await file.close();
  }
}

function expand(
  value: unknown,
  path: string,
  env: ConfigOptions["env"],
  problems: Problem[],
): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{env:([^}]*)(\}?)/g, (_whole, name, close) => {
      if (close === "" || !/^[A-Za-z_]\w*$/.test(name)) {
        problems.push({ path, message: "has a broken environment reference" });
        return "";
      }
      // Own properties only: ${env:constructor} is not set.
      const found = Object.hasOwn(env, name) ? env[name] : undefined;
      if (found === undefined) {
        problems.push({
          path,
          message: `environment variable ${name} is not set`,
        });
      }
      return found ?? "";
    });
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      expand(item, join(path, index), env, problems),
    );
  }
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      setOwn(result, key, expand(item, join(path, key), env, problems));
    }
    return result;
  }
  return value;
}
