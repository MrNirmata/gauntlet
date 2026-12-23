import { GauntletError } from "./errors.ts";
import { isPlainObject, setOwn } from "./json.ts";
import { addKeywords } from "./schema-keywords.ts";
import {
  MAX_PATTERN_STATES,
  Pattern,
  type StateBudget,
} from "./schema-pattern.ts";
import {
  apply,
  escapeToken,
  fail,
  Halt,
  quote,
  Run,
  type SchemaError,
  type SchemaNode,
  type SchemaRecord,
  Sink,
  schemaError,
} from "./schema-run.ts";

export type { SchemaError } from "./schema-run.ts";

export type SchemaOptions = {
  // Checks date-time, date, uri, email, uuid, ipv4, and ipv6. Off, because
  // the specification makes `format` a remark and tools are written to that.
  readonly formats?: boolean;
  // How many errors a validation collects before it stops. 20 when absent.
  readonly maxErrors?: number;
};

export type SchemaResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly errors: readonly SchemaError[] };

export type CompiledSchema = {
  validate(value: unknown): SchemaResult;
};

const DEFAULT_MAX_ERRORS = 20;
// Values in the schema's own JSON, and how deep they nest.
const MAX_SCHEMA_VALUES = 50_000;
const MAX_SCHEMA_DEPTH = 128;
// The longest chain of schemas on one and the same value.
const MAX_IN_PLACE = 200;

// JSON Schema 2020-12, and what tools send from draft-07: `definitions`, an
// array in `items` with `additionalItems`, and `dependencies`. The schema
// comes from whoever wrote the tool. It is copied before it is read, a
// keyword with a value of the wrong type is an error and not ignored, and an
// unknown keyword is a remark. References stay inside the document: anything
// else is refused, never fetched.
export function compileSchema(
  schema: unknown,
  options: SchemaOptions = {},
): CompiledSchema {
  const maxErrors = options.maxErrors ?? DEFAULT_MAX_ERRORS;
  if (!Number.isInteger(maxErrors) || maxErrors < 1) {
    throw new GauntletError("invalid-argument", "maxErrors is at least 1");
  }
  const compiler = new Compiler(copySchema(schema), options.formats ?? false);
  const root = compiler.compile();
  return {
    validate(value) {
      const sink = new Sink(maxErrors, true);
      try {
        const scene = { place: undefined, run: new Run(), sink };
        if (apply(root, value, { ...scene, marks: undefined })) {
          return { ok: true };
        }
      } catch (error) {
        if (!(error instanceof Halt)) throw error;
        // A sink that is full halts without a message.
        if (error.message !== "") {
          const halted = { path: "", schemaPath: "#", message: error.message };
          return { ok: false, errors: [...sink.errors, halted] };
        }
      }
      return { ok: false, errors: sink.errors };
    },
  };
}

function copySchema(schema: unknown): unknown {
  let left = MAX_SCHEMA_VALUES;
  const copy = (value: unknown, depth: number): unknown => {
    left -= 1;
    if (left < 0) {
      throw new GauntletError(
        "limit-exceeded",
        `schema has more than ${MAX_SCHEMA_VALUES} values`,
      );
    }
    if (depth > MAX_SCHEMA_DEPTH) {
      throw new GauntletError(
        "limit-exceeded",
        `schema nests deeper than ${MAX_SCHEMA_DEPTH}`,
      );
    }
    if (Array.isArray(value)) {
      return Array.from(value, (item) => copy(item, depth + 1));
    }
    if (isPlainObject(value)) {
      const record: Record<string, unknown> = {};
      for (const key of Object.keys(value)) {
        const item = value[key];
        if (item !== undefined) setOwn(record, key, copy(item, depth + 1));
      }
      return record;
    }
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      return value;
    }
    throw schemaError("#", "holds something that is not a JSON value");
  };
  return copy(schema, 0);
}

// Where the keywords below hold schemas. Everything else, such as `const`,
// `examples`, or an unknown keyword, is data, and an $id in it means nothing.
const ONE = [
  "additionalItems",
  "additionalProperties",
  "contains",
  "else",
  "if",
  "items",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
] as const;
const LISTS = ["allOf", "anyOf", "items", "oneOf", "prefixItems"] as const;
const MAPS = [
  "$defs",
  "definitions",
  "dependencies",
  "dependentSchemas",
  "patternProperties",
  "properties",
] as const;

function* subschemas(
  schema: SchemaRecord,
  path: string,
): Generator<[SchemaRecord, string]> {
  for (const key of ONE) {
    const value = schema[key];
    if (isPlainObject(value)) yield [value, `${path}/${key}`];
  }
  for (const key of LISTS) {
    const list = schema[key];
    if (!Array.isArray(list)) continue;
    for (const [index, value] of list.entries()) {
      if (isPlainObject(value)) yield [value, `${path}/${key}/${index}`];
    }
  }
  for (const key of MAPS) {
    const map = schema[key];
    if (!isPlainObject(map)) continue;
    for (const [name, value] of Object.entries(map)) {
      if (isPlainObject(value)) {
        yield [value, `${path}/${key}/${escapeToken(name)}`];
      }
    }
  }
}

type Target = { readonly schema: unknown; readonly path: string };

// The address of a document that does not name itself. Nothing is fetched
// from here or from anywhere.
const HOME = "schema:///root";

export class Compiler {
  readonly formats: boolean;
  readonly #root: unknown;
  // Every object that is a schema, and the address it resolves refs against.
  readonly #bases = new Map<SchemaRecord, string>();
  readonly #resources = new Map<string, Target>();
  readonly #anchors = new Map<string, Target>();
  readonly #dynamic = new Map<string, number>();
  readonly #nodes = new Map<SchemaRecord, SchemaNode>();
  readonly #queue: [SchemaRecord, SchemaNode][] = [];
  readonly #patterns = new Map<string, Pattern>();
  readonly #states: StateBudget = { left: MAX_PATTERN_STATES };

  constructor(root: unknown, formats: boolean) {
    this.#root = root;
    this.formats = formats;
  }

  compile(): SchemaNode {
    this.#resources.set(HOME, { schema: this.#root, path: "#" });
    if (isPlainObject(this.#root)) this.#index(this.#root, "#", HOME);
    const root = this.node(this.#root, "#");
    // A queue and not recursion: a chain of refs can be as long as the
    // schema.
    for (let next = 0; next < this.#queue.length; next += 1) {
      const [schema, node] = this.#queue[next] as [SchemaRecord, SchemaNode];
      addKeywords(this, schema, node);
      // Also what nothing refers to, so that a broken definition is found now
      // and not when someone starts to use it.
      for (const key of ["$defs", "definitions"]) {
        const map = schema[key];
        if (map === undefined) continue;
        if (!isPlainObject(map)) {
          throw schemaError(`${node.path}/${key}`, "must be an object");
        }
        for (const [name, value] of Object.entries(map)) {
          this.node(value, `${node.path}/${key}/${escapeToken(name)}`);
        }
      }
    }
    refuseLoops([...this.#nodes.values()]);
    return root;
  }

  // The node for a schema, which is filled in later.
  node(schema: unknown, path: string): SchemaNode {
    if (isPlainObject(schema)) {
      const known = this.#nodes.get(schema);
      if (known) return known;
      const node = emptyNode(path);
      this.#nodes.set(schema, node);
      this.#queue.push([schema, node]);
      return node;
    }
    if (typeof schema !== "boolean") {
      throw schemaError(path, "a schema is an object or a boolean");
    }
    const node = emptyNode(path);
    if (!schema) {
      node.any.push((_value, scene) => fail(scene, path, "is not allowed"));
    }
    return node;
  }

  pattern(source: string, path: string): Pattern {
    const known = this.#patterns.get(source);
    if (known) return known;
    try {
      const pattern = new Pattern(source, this.#states);
      this.#patterns.set(source, pattern);
      return pattern;
    } catch (error) {
      if (!(error instanceof GauntletError)) throw error;
      throw new GauntletError(error.code, `schema ${path}: ${error.message}`);
    }
  }

  // The schema that a $ref or a $dynamicRef in this schema means.
  reference(schema: SchemaRecord, keyword: string, path: string): SchemaNode {
    const ref = schema[keyword];
    if (typeof ref !== "string") throw schemaError(path, "must be a string");
    const hash = ref.indexOf("#");
    const before = hash === -1 ? ref : ref.slice(0, hash);
    const address = resolve(before, this.#bases.get(schema) ?? HOME);
    const resource = address && this.#resources.get(address);
    if (!address || !resource) {
      throw schemaError(
        path,
        `${quote(ref)} is outside this schema, and nothing is fetched`,
      );
    }
    const fragment = hash === -1 ? "" : decode(ref.slice(hash + 1), path);
    if (fragment !== "" && !fragment.startsWith("/")) {
      const target = this.#anchors.get(`${address}#${fragment}`);
      if (!target) throw schemaError(path, `there is no anchor ${quote(ref)}`);
      // A dynamic anchor in two resources makes the target depend on the way
      // the validation came. In one, it is an ordinary anchor.
      if (keyword === "$dynamicRef" && (this.#dynamic.get(fragment) ?? 0) > 1) {
        throw schemaError(
          path,
          "$dynamicRef between resources is not supported",
        );
      }
      return this.node(target.schema, target.path);
    }
    let { schema: target, path: at } = resource;
    for (const token of fragment.split("/").slice(1)) {
      const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
      const inside: unknown =
        Array.isArray(target) && /^(?:0|[1-9]\d*)$/.test(key)
          ? target[Number(key)]
          : isPlainObject(target) && Object.hasOwn(target, key)
            ? target[key]
            : undefined;
      if (inside === undefined) {
        throw schemaError(path, `${quote(ref)} points at nothing`);
      }
      target = inside;
      at += `/${escapeToken(key)}`;
    }
    // A target under a keyword that holds no schemas, such as
    // #/components/schemas/X, was not seen by the first pass.
    if (isPlainObject(target)) {
      this.#index(target, at, address);
    }
    return this.node(target, at);
  }

  // Finds each $id and $anchor before any ref is followed.
  #index(schema: SchemaRecord, path: string, outer: string): void {
    if (this.#bases.has(schema)) return;
    let base = outer;
    const id = schema.$id;
    if (id !== undefined) {
      if (typeof id !== "string") {
        throw schemaError(`${path}/$id`, "must be a string");
      }
      // Draft-07 writes an anchor as "$id": "#name".
      if (id.startsWith("#") && id.length > 1) {
        this.#anchor(id.slice(1), base, { schema, path }, `${path}/$id`);
      } else if (id !== "" && id !== "#") {
        const address = resolve(id.replace(/#$/, ""), outer);
        if (!address || address.includes("#")) {
          throw schemaError(`${path}/$id`, "is not an address");
        }
        if (this.#resources.has(address)) {
          throw schemaError(`${path}/$id`, "names two schemas");
        }
        base = address;
        this.#resources.set(base, { schema, path });
      }
    }
    this.#bases.set(schema, base);
    for (const key of ["$anchor", "$dynamicAnchor"]) {
      const name = schema[key];
      if (name === undefined) continue;
      if (typeof name !== "string" || !/^[A-Za-z_][\w.-]*$/.test(name)) {
        throw schemaError(`${path}/${key}`, "is not an anchor name");
      }
      this.#anchor(name, base, { schema, path }, `${path}/${key}`);
      if (key === "$dynamicAnchor") {
        this.#dynamic.set(name, (this.#dynamic.get(name) ?? 0) + 1);
      }
    }
    for (const [inner, at] of subschemas(schema, path)) {
      this.#index(inner, at, base);
    }
  }

  #anchor(name: string, base: string, target: Target, path: string): void {
    const key = `${base}#${name}`;
    const known = this.#anchors.get(key);
    if (known && known.schema !== target.schema) {
      throw schemaError(path, "names two schemas");
    }
    this.#anchors.set(key, target);
  }
}

function resolve(address: string, base: string): string | undefined {
  if (address === "") return base;
  return URL.parse(address, base)?.href;
}

function decode(fragment: string, path: string): string {
  try {
    return decodeURIComponent(fragment);
  } catch {
    throw schemaError(path, "has a broken percent escape");
  }
}

function emptyNode(path: string): SchemaNode {
  return {
    path,
    any: [],
    number: [],
    string: [],
    array: [],
    object: [],
    lastArray: [],
    lastObject: [],
    inPlace: [],
  };
}

// {"$ref":"#"} asks the same question about the same value for ever. The
// height of a node is one more than that of the highest schema it applies in
// place.
function refuseLoops(nodes: readonly SchemaNode[]): void {
  const heights = new Map<SchemaNode, number>();
  const open = new Set<SchemaNode>();
  for (const start of nodes) {
    const stack: SchemaNode[] = [start];
    while (stack.length > 0) {
      const node = stack.at(-1) as SchemaNode;
      if (heights.has(node)) {
        stack.pop();
        continue;
      }
      if (open.has(node)) {
        const inner = node.inPlace.map((next) => heights.get(next) ?? 0);
        const height = 1 + inner.reduce((a, b) => Math.max(a, b), 0);
        if (height > MAX_IN_PLACE) {
          throw new GauntletError(
            "limit-exceeded",
            `schema ${node.path}: a chain of more than ${MAX_IN_PLACE} schemas for one value`,
          );
        }
        heights.set(node, height);
        open.delete(node);
        stack.pop();
        continue;
      }
      open.add(node);
      for (const next of node.inPlace) {
        if (open.has(next)) {
          throw schemaError(next.path, "refers to itself without end");
        }
        stack.push(next);
      }
    }
  }
}
