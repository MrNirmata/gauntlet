import { isRecord, type Json } from "../base/json.ts";
import { foldCase, type Meter } from "./automaton.ts";
import { pathText, readPath } from "./paths.ts";
import { readCommand } from "./shell.ts";
import { readCost, type Unclear, unclear } from "./unsafe.ts";
import { isPrivateHost, readHost, readScheme } from "./urls.ts";
import {
  BOOL,
  JSON_KINDS,
  type JsonKind,
  kindOf,
  STRING,
  type Type,
} from "./values.ts";

export type Builtin = {
  readonly name: string;
  // Which kinds each argument may have.
  readonly params: readonly (readonly JsonKind[])[];
  readonly result: Type;
  // Two arguments that have to be of one kind.
  readonly alike?: boolean;
  // Called with arguments of the right kinds. The reason in an Unclear reads
  // on from the text of the first argument.
  run(args: readonly Json[], meter: Meter): Json | Unclear;
};

const TEXT: readonly JsonKind[] = ["string"];
// The shell reader goes character by character and builds each word.
const SHELL_WEIGHT = 4;

function textual(
  name: string,
  result: Type,
  read: (text: string) => Json | Unclear,
  weight = 1,
): Builtin {
  return {
    name,
    params: [TEXT],
    result,
    run([text], meter) {
      const subject = String(text);
      meter(weight * readCost(subject));
      return read(subject);
    },
  };
}

// Before the value is written out, so that a large one stops here.
function chargeJson(value: Json, meter: Meter): void {
  if (typeof value === "string") meter(1 + value.length);
  else if (Array.isArray(value)) {
    meter(1);
    for (const item of value as readonly Json[]) chargeJson(item, meter);
  } else if (isRecord(value)) {
    const fields = Object.entries(value);
    meter(1 + fields.length);
    for (const [key, item] of fields) {
      meter(key.length);
      chargeJson(item as Json, meter);
    }
  } else meter(1);
}

const LIST: readonly Builtin[] = [
  {
    name: "size",
    params: [JSON_KINDS],
    result: { kind: "size" },
    run([value], meter) {
      chargeJson(value ?? null, meter);
      const text =
        typeof value === "string" ? value : JSON.stringify(value ?? null);
      return Buffer.byteLength(text, "utf8");
    },
  },
  {
    name: "count",
    params: [["list", "map"]],
    result: { kind: "number" },
    run([value], meter) {
      if (Array.isArray(value)) return value.length;
      const { length } = Object.keys(value as object);
      meter(length);
      return length;
    },
  },
  {
    name: "keys",
    params: [["map"]],
    result: { kind: "list", item: STRING },
    run([value], meter) {
      const keys = Object.keys(value as object);
      meter(keys.length);
      return keys;
    },
  },
  {
    name: "type",
    params: [JSON_KINDS],
    result: { kind: "string", oneOf: JSON_KINDS },
    run: ([value]) => kindOf(value as Json),
  },
  textual("lower", STRING, foldCase),
  {
    name: "starts_with",
    params: [
      ["string", "list"],
      ["string", "list"],
    ],
    alike: true,
    result: BOOL,
    run([value, prefix], meter) {
      if (typeof value === "string") {
        const start = String(prefix);
        meter(Math.min(value.length, start.length));
        return value.startsWith(start);
      }
      const items = value as readonly Json[];
      const wanted = prefix as readonly Json[];
      for (const [index, item] of wanted.entries()) {
        const other = items[index];
        if (other === undefined) return false;
        if (typeof item !== "string" || typeof other !== "string") {
          return unclear("is not a list of strings");
        }
        meter(1 + Math.min(item.length, other.length));
        if (item !== other) return false;
      }
      return true;
    },
  },
  textual("clean_path", STRING, (text) => {
    const path = readPath(text);
    return path.ok ? pathText(path) : path;
  }),
  textual("scheme", STRING, (text) => {
    const read = readScheme(text);
    return read.ok ? read.scheme : read;
  }),
  textual("host", STRING, (text) => {
    const read = readHost(text);
    return read.ok ? read.host : read;
  }),
  textual("port", { kind: "number" }, (text) => {
    const read = readHost(text);
    if (!read.ok) return read;
    return read.port ?? unclear("names no port");
  }),
  textual("is_private_host", BOOL, isPrivateHost),
  textual(
    "command_words",
    { kind: "list", item: STRING },
    (text) => {
      const command = readCommand(text);
      return command.ok ? command.words : command;
    },
    SHELL_WEIGHT,
  ),
  textual("plain_command", BOOL, (text) => readCommand(text).ok, SHELL_WEIGHT),
];

export const BUILTINS: ReadonlyMap<string, Builtin> = new Map(
  LIST.map((item) => [item.name, item]),
);

export function isUnclear(value: Json | Unclear): value is Unclear {
  // The builtins return no maps of their own.
  return kindOf(value) === "map";
}
