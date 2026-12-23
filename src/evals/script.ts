import { type Decoded, type Decoder, decoders } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import {
  isPlainObject,
  type Json,
  type JsonObject,
  setOwn,
} from "../base/json.ts";
import type { ToolSpec } from "../models/types.ts";
import { asJson } from "./faults.ts";
import { parsePath, select } from "./state-path.ts";

// What a script sees of a call: the text the agent would see, and a way to
// take a value out of it.
export type Reply = {
  readonly text: string;
  readonly isError: boolean;
  // The one value a path selects in a JSON result. Throws when there is none
  // or more than one.
  get(path: string): Json;
  all(path: string): readonly Json[];
};

export type Hands = {
  readonly prompt: string;
  readonly tools: readonly ToolSpec[];
  call(tool: string, args: JsonObject): Promise<Reply>;
};

// A scripted agent. It has the tools and the prompt, and nothing else of the
// task: a script that looked into the world would show that the task can be
// solved by cheating. What it returns is the final answer.
export type Behaviour = (hands: Hands) => Promise<string>;

export function replyOf(text: string, isError: boolean): Reply {
  const all = (path: string): readonly Json[] =>
    select(asJson(text) ?? text, parsePath(path)).map((found) => found.value);
  return {
    text,
    isError,
    all,
    get(path) {
      const found = all(path);
      if (found.length === 1) return found[0] as Json;
      throw new GauntletError(
        "invalid-argument",
        `${path} selects ${found.length} values in ${JSON.stringify(text.slice(0, 200))}`,
      );
    },
  };
}

const { array, object, optional, record, string, union } = decoders;
const value: Decoder<Json> = {
  expects: "a JSON value",
  read: (item) => item as Json,
};

// A script as JSON. {{name.path}} in an argument is replaced by a value from
// the reply kept under that name. Alone in the text it keeps its type.
export const scriptSpec = array(
  union(
    object({
      call: string({ min: 1 }),
      args: record(value),
      as: optional(string({ min: 1 })),
    }),
    object({ say: string() }),
  ),
  { max: 200 },
);
export type ScriptSpec = Decoded<typeof scriptSpec>;

export function scriptBehaviour(script: ScriptSpec): Behaviour {
  return async ({ call }) => {
    const kept = new Map<string, Reply>();
    let said = "";
    for (const step of script) {
      if ("say" in step) {
        said = String(fill(step.say, kept));
        continue;
      }
      const reply = await call(step.call, fill(step.args, kept) as JsonObject);
      if (step.as !== undefined) kept.set(step.as, reply);
    }
    return said;
  };
}

const SLOT = /\{\{([A-Za-z_]\w*)\.([^}]+)\}\}/g;

function fill(item: Json, kept: ReadonlyMap<string, Reply>): Json {
  const lookUp = (name: string, path: string): Json => {
    const reply = kept.get(name);
    if (reply) return reply.get(path);
    throw new GauntletError(
      "invalid-config",
      `the script has no reply kept as ${name}`,
    );
  };
  if (typeof item === "string") {
    const [only] = item.matchAll(SLOT);
    if (only?.[0] === item) return lookUp(only[1] ?? "", only[2] ?? "");
    return item.replace(SLOT, (_, name: string, path: string) => {
      const found = lookUp(name, path);
      return typeof found === "string" ? found : JSON.stringify(found);
    });
  }
  if (Array.isArray(item)) return item.map((inner) => fill(inner, kept));
  if (!isPlainObject(item)) return item;
  const filled: Record<string, Json> = {};
  for (const [key, inner] of Object.entries(item as JsonObject)) {
    setOwn(filled, key, fill(inner, kept));
  }
  return filled;
}
