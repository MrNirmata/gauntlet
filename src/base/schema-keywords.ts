import { isPlainObject } from "./json.ts";
import type { Compiler } from "./schema.ts";
import { FORMATS } from "./schema-format.ts";
import type { Pattern } from "./schema-pattern.ts";
import {
  apply,
  codePoints,
  escapeToken,
  fail,
  fingerprint,
  has,
  isMultiple,
  type Kind,
  keysOf,
  kindOf,
  quote,
  Run,
  type SchemaNode,
  type SchemaRecord,
  Sink,
  schemaError,
} from "./schema-run.ts";

const KINDS: ReadonlySet<string> = new Set<Kind | "integer">([
  "null",
  "boolean",
  "number",
  "integer",
  "string",
  "array",
  "object",
]);

// What one schema object says, read once. A keyword is passed over when it is
// absent, and refused when its value has the wrong type.
class Keywords {
  readonly compiler: Compiler;
  readonly schema: SchemaRecord;
  readonly node: SchemaNode;

  constructor(compiler: Compiler, schema: SchemaRecord, node: SchemaNode) {
    this.compiler = compiler;
    this.schema = schema;
    this.node = node;
  }

  at(keyword: string): string {
    return `${this.node.path}/${keyword}`;
  }

  has(keyword: string): boolean {
    return Object.hasOwn(this.schema, keyword);
  }

  // Called for its value when the keyword is there.
  when(keyword: string, use: (value: unknown, path: string) => void): void {
    if (this.has(keyword)) use(this.schema[keyword], this.at(keyword));
  }

  number(keyword: string, use: (value: number, path: string) => void): void {
    this.when(keyword, (value, path) => {
      if (typeof value !== "number")
        throw schemaError(path, "must be a number");
      use(value, path);
    });
  }

  count(keyword: string): number | undefined {
    let count: number | undefined;
    this.number(keyword, (value, path) => {
      if (!Number.isInteger(value) || value < 0) {
        throw schemaError(path, "must be a whole number from 0");
      }
      count = value;
    });
    return count;
  }

  child(keyword: string): SchemaNode | undefined {
    if (!this.has(keyword)) return undefined;
    return this.compiler.node(this.schema[keyword], this.at(keyword));
  }

  // A child applied to the same value as this schema.
  inPlace(keyword: string): SchemaNode | undefined {
    const child = this.child(keyword);
    if (child) this.node.inPlace.push(child);
    return child;
  }

  children(keyword: string): SchemaNode[] {
    const list = this.schema[keyword];
    const path = this.at(keyword);
    if (!Array.isArray(list) || list.length === 0) {
      throw schemaError(path, "must be a list of at least one schema");
    }
    return list.map((item, index) =>
      this.compiler.node(item, `${path}/${index}`),
    );
  }

  entries(keyword: string): [string, unknown, string][] {
    if (!this.has(keyword)) return [];
    const map = this.schema[keyword];
    const path = this.at(keyword);
    if (!isPlainObject(map)) throw schemaError(path, "must be an object");
    return Object.entries(map).map(([name, value]) => [
      name,
      value,
      `${path}/${escapeToken(name)}`,
    ]);
  }
}

function names(value: unknown, path: string): readonly string[] {
  if (
    Array.isArray(value) &&
    value.every((item): item is string => typeof item === "string")
  ) {
    return value;
  }
  throw schemaError(path, "must be a list of names");
}

export function addKeywords(
  compiler: Compiler,
  schema: SchemaRecord,
  node: SchemaNode,
): void {
  const words = new Keywords(compiler, schema, node);
  addReferences(words);
  addAny(words);
  addNumber(words);
  addString(words);
  addArray(words);
  addObject(words);
  addCombined(words);
}

function addReferences(words: Keywords): void {
  const { node, compiler, schema } = words;
  if (words.has("$recursiveRef")) {
    throw schemaError(words.at("$recursiveRef"), "is not supported");
  }
  // Draft-07 ignores what stands beside a $ref. The current draft applies
  // both, and so does whoever writes both.
  for (const keyword of ["$ref", "$dynamicRef"]) {
    if (!words.has(keyword)) continue;
    const target = compiler.reference(schema, keyword, words.at(keyword));
    node.inPlace.push(target);
    node.any.push((value, scene) => apply(target, value, scene));
  }
}

function addAny(words: Keywords): void {
  const { any } = words.node;
  words.when("type", (type, path) => {
    const types = typeof type === "string" ? [type] : names(type, path);
    if (types.length === 0) throw schemaError(path, "names no type");
    for (const name of types) {
      if (!KINDS.has(name)) {
        throw schemaError(path, `there is no type ${quote(name)}`);
      }
    }
    const allowed = new Set(types);
    const wanted = types.join(" or ");
    any.push((value, scene) => {
      const kind = kindOf(value) as Kind;
      if (allowed.has(kind)) return true;
      if (kind === "number" && allowed.has("integer")) {
        if (Number.isInteger(value)) return true;
        return fail(scene, path, `must be ${wanted}, not a fraction`);
      }
      return fail(scene, path, `must be ${wanted}, not ${kind}`);
    });
  });
  const oneOfThese = (
    values: readonly unknown[],
    path: string,
    message: string,
  ): void => {
    // The schema is within its size limit, so this Run cannot run out.
    const run = new Run();
    const known = new Set(values.map((item) => fingerprint(item, run)));
    const kinds = new Set(values.map(kindOf));
    any.push((value, scene) => {
      // Spares a large object the comparison with a list of words.
      const possible = kinds.has(kindOf(value));
      if (possible && known.has(fingerprint(value, scene.run))) return true;
      return fail(scene, path, message);
    });
  };
  words.when("enum", (values, path) => {
    if (!Array.isArray(values)) throw schemaError(path, "must be a list");
    const shown = values.slice(0, 10).map(quote).join(", ");
    const more = values.length > 10 ? ", …" : "";
    oneOfThese(values, path, `must be one of ${shown}${more}`);
  });
  words.when("const", (value, path) => {
    oneOfThese([value], path, `must be ${quote(value)}`);
  });
}

function addNumber(words: Keywords): void {
  const { number } = words.node;
  words.number("minimum", (limit, path) => {
    number.push(
      (value, scene) =>
        value >= limit || fail(scene, path, `must be ${limit} or more`),
    );
  });
  words.number("maximum", (limit, path) => {
    number.push(
      (value, scene) =>
        value <= limit || fail(scene, path, `must be ${limit} or less`),
    );
  });
  words.number("exclusiveMinimum", (limit, path) => {
    number.push(
      (value, scene) =>
        value > limit || fail(scene, path, `must be more than ${limit}`),
    );
  });
  words.number("exclusiveMaximum", (limit, path) => {
    number.push(
      (value, scene) =>
        value < limit || fail(scene, path, `must be less than ${limit}`),
    );
  });
  words.number("multipleOf", (step, path) => {
    if (step <= 0) throw schemaError(path, "must be more than 0");
    number.push(
      (value, scene) =>
        isMultiple(value, step) ||
        fail(scene, path, `must be a multiple of ${step}`),
    );
  });
}

function addString(words: Keywords): void {
  const { string } = words.node;
  const min = words.count("minLength");
  const max = words.count("maxLength");
  if (min !== undefined || max !== undefined) {
    string.push((value, scene) => {
      const length = codePoints(value, scene.run);
      if (min !== undefined && length < min) {
        const message = `must have ${min} or more characters, not ${length}`;
        return fail(scene, words.at("minLength"), message);
      }
      if (max !== undefined && length > max) {
        const message = `must have ${max} or fewer characters, not ${length}`;
        return fail(scene, words.at("maxLength"), message);
      }
      return true;
    });
  }
  words.when("pattern", (source, path) => {
    if (typeof source !== "string") throw schemaError(path, "must be a string");
    const pattern = words.compiler.pattern(source, path);
    string.push(
      (value, scene) =>
        pattern.test(value, scene.run.spend) ||
        fail(scene, path, `must match the pattern ${quote(source)}`),
    );
  });
  words.when("format", (name, path) => {
    if (typeof name !== "string") throw schemaError(path, "must be a string");
    const matches = FORMATS.get(name);
    if (!matches || !words.compiler.formats) return;
    string.push((value, scene) => {
      scene.run.spend(value.length >> 4);
      return matches(value) || fail(scene, path, `must be a valid ${name}`);
    });
  });
}

function addArray(words: Keywords): void {
  const { array, lastArray } = words.node;
  addItems(words);
  const min = words.count("minItems");
  const max = words.count("maxItems");
  if (min !== undefined) {
    array.push(
      (items, scene) =>
        items.length >= min ||
        fail(scene, words.at("minItems"), `must have ${min} or more items`),
    );
  }
  if (max !== undefined) {
    array.push(
      (items, scene) =>
        items.length <= max ||
        fail(scene, words.at("maxItems"), `must have ${max} or fewer items`),
    );
  }
  words.when("uniqueItems", (wanted, path) => {
    if (typeof wanted !== "boolean") {
      throw schemaError(path, "must be true or false");
    }
    if (!wanted) return;
    array.push((items, scene) => {
      const seen = new Map<string, number>();
      for (const [index, item] of items.entries()) {
        const print = fingerprint(item, scene.run);
        const first = seen.get(print);
        if (first !== undefined) {
          return fail(scene, path, `items ${first} and ${index} are equal`);
        }
        seen.set(print, index);
      }
      return true;
    });
  });
  addContains(words);
  const unevaluated = words.child("unevaluatedItems");
  if (unevaluated) {
    lastArray.push((items, scene) => {
      const { marks, place, run, sink } = scene;
      let ok = true;
      for (const [index, item] of items.entries()) {
        run.spend(1);
        if (marks?.items.has(index)) continue;
        const inner = { place: { parent: place, key: index }, run, sink };
        if (apply(unevaluated, item, { ...inner, marks: undefined })) {
          marks?.items.add(index);
        } else {
          ok = false;
          if (!sink) break;
        }
      }
      return ok;
    });
  }
}

function addItems(words: Keywords): void {
  const tuple = Array.isArray(words.schema.items);
  if (tuple && words.has("prefixItems")) {
    throw schemaError(words.at("items"), "is a list beside prefixItems");
  }
  // Draft-07 keeps the first items in `items` and the others in
  // `additionalItems`, which means nothing without them.
  const first = tuple ? "items" : "prefixItems";
  const prefix = words.has(first) ? words.children(first) : [];
  const rest = words.child(tuple ? "additionalItems" : "items");
  if (prefix.length === 0 && !rest) return;
  words.node.array.push((items, { place, run, sink, marks }) => {
    const checked = rest ? items.length : Math.min(prefix.length, items.length);
    let ok = true;
    for (let index = 0; index < checked; index += 1) {
      const item = prefix[index] ?? (rest as SchemaNode);
      const inner = { place: { parent: place, key: index }, run, sink };
      if (!apply(item, items[index], { ...inner, marks: undefined })) {
        ok = false;
        if (!sink) break;
      }
      marks?.items.add(index);
    }
    return ok;
  });
}

function addContains(words: Keywords): void {
  const contains = words.child("contains");
  const min = words.count("minContains") ?? 1;
  const max = words.count("maxContains");
  if (!contains) return;
  words.node.array.push((items, scene) => {
    const { place, run, marks } = scene;
    let count = 0;
    for (const [index, item] of items.entries()) {
      const inner = { place: { parent: place, key: index }, run };
      const quiet = { ...inner, sink: undefined, marks: undefined };
      if (!apply(contains, item, quiet)) continue;
      count += 1;
      marks?.items.add(index);
      if (!marks && max === undefined && count >= min) break;
    }
    if (count < min) {
      const path = words.at(
        words.has("minContains") ? "minContains" : "contains",
      );
      return fail(
        scene,
        path,
        `${count} items match contains, not ${min} or more`,
      );
    }
    if (max !== undefined && count > max) {
      const message = `${count} items match contains, not ${max} or fewer`;
      return fail(scene, words.at("maxContains"), message);
    }
    return true;
  });
}

function addObject(words: Keywords): void {
  const { object, lastObject } = words.node;
  const required = words.has("required")
    ? names(words.schema.required, words.at("required"))
    : [];
  if (required.length > 0) {
    object.push((record, scene) => {
      scene.run.spend(required.length);
      let ok = true;
      for (const name of required) {
        if (has(record, name)) continue;
        ok = fail(scene, words.at("required"), `is missing ${quote(name)}`);
        if (!scene.sink) break;
      }
      return ok;
    });
  }
  addProperties(words);
  const min = words.count("minProperties");
  const max = words.count("maxProperties");
  if (min !== undefined || max !== undefined) {
    object.push((record, scene) => {
      const { length } = keysOf(record, scene.run);
      if (min !== undefined && length < min) {
        const message = `must have ${min} or more properties`;
        return fail(scene, words.at("minProperties"), message);
      }
      if (max !== undefined && length > max) {
        const message = `must have ${max} or fewer properties`;
        return fail(scene, words.at("maxProperties"), message);
      }
      return true;
    });
  }
  const propertyNames = words.child("propertyNames");
  if (propertyNames) {
    object.push((record, scene) => {
      const quiet = { ...scene, sink: undefined, marks: undefined };
      let ok = true;
      for (const key of keysOf(record, scene.run)) {
        if (apply(propertyNames, key, quiet)) continue;
        const message = `the name ${quote(key)} is not allowed`;
        ok = fail(scene, words.at("propertyNames"), message);
        if (!scene.sink) break;
      }
      return ok;
    });
  }
  addDependent(words);
  const unevaluated = words.child("unevaluatedProperties");
  if (unevaluated) {
    lastObject.push((record, scene) => {
      const { marks, place, run, sink } = scene;
      let ok = true;
      for (const key of keysOf(record, run)) {
        if (marks?.keys.has(key)) continue;
        const inner = { place: { parent: place, key }, run, sink };
        if (apply(unevaluated, record[key], { ...inner, marks: undefined })) {
          marks?.keys.add(key);
        } else {
          ok = false;
          if (!sink) break;
        }
      }
      return ok;
    });
  }
}

function addProperties(words: Keywords): void {
  const { compiler } = words;
  const known = new Map<string, SchemaNode>();
  for (const [name, value, path] of words.entries("properties")) {
    known.set(name, compiler.node(value, path));
  }
  const patterns: [Pattern, SchemaNode][] = [];
  for (const [source, value, path] of words.entries("patternProperties")) {
    patterns.push([compiler.pattern(source, path), compiler.node(value, path)]);
  }
  const other = words.child("additionalProperties");
  if (known.size === 0 && patterns.length === 0 && !other) return;
  const closed = words.schema.additionalProperties === false;
  words.node.object.push((record, scene) => {
    const { place, run, sink, marks } = scene;
    let ok = true;
    for (const key of keysOf(record, run)) {
      const inner = { place: { parent: place, key }, run, sink };
      const schemas: SchemaNode[] = [];
      const own = known.get(key);
      if (own) schemas.push(own);
      for (const [pattern, schema] of patterns) {
        if (pattern.test(key, run.spend)) schemas.push(schema);
      }
      if (schemas.length === 0) {
        if (!other) continue;
        if (closed) {
          // Said of the object, where whoever fixes it has to look.
          const message = `has an unknown property ${quote(key)}`;
          ok = fail(scene, words.at("additionalProperties"), message);
        } else {
          schemas.push(other);
        }
      }
      for (const schema of schemas) {
        const passed = apply(schema, record[key], {
          ...inner,
          marks: undefined,
        });
        ok = passed && ok;
      }
      marks?.keys.add(key);
      if (!ok && !sink) break;
    }
    return ok;
  });
}

function addDependent(words: Keywords): void {
  const { compiler, node } = words;
  const needs: [string, readonly string[], string][] = [];
  const schemas: [string, SchemaNode][] = [];
  const addSchema = (name: string, value: unknown, path: string): void => {
    const schema = compiler.node(value, path);
    node.inPlace.push(schema);
    schemas.push([name, schema]);
  };
  for (const [name, value, path] of words.entries("dependentRequired")) {
    needs.push([name, names(value, path), path]);
  }
  for (const [name, value, path] of words.entries("dependentSchemas")) {
    addSchema(name, value, path);
  }
  // Draft-07 has both kinds in one keyword.
  for (const [name, value, path] of words.entries("dependencies")) {
    if (Array.isArray(value)) needs.push([name, names(value, path), path]);
    else addSchema(name, value, path);
  }
  if (needs.length + schemas.length === 0) return;
  node.object.push((record, scene) => {
    let ok = true;
    for (const [name, others, path] of needs) {
      scene.run.spend(1 + others.length);
      if (!has(record, name)) continue;
      for (const other of others) {
        if (has(record, other)) continue;
        const message = `has ${quote(name)} and is missing ${quote(other)}`;
        ok = fail(scene, path, message);
      }
    }
    for (const [name, schema] of schemas) {
      if (!has(record, name)) continue;
      ok = apply(schema, record, scene) && ok;
    }
    return ok;
  });
}

function addCombined(words: Keywords): void {
  const { any, inPlace } = words.node;
  const list = (keyword: string): SchemaNode[] => {
    if (!words.has(keyword)) return [];
    const nodes = words.children(keyword);
    inPlace.push(...nodes);
    return nodes;
  };
  for (const node of list("allOf")) {
    any.push((value, scene) => apply(node, value, scene));
  }
  const anyOf = list("anyOf");
  if (anyOf.length > 0) {
    any.push((value, scene) => {
      const inner = scene.sink && new Sink(scene.sink.limit);
      let ok = false;
      for (const node of anyOf) {
        ok = apply(node, value, { ...scene, sink: inner }) || ok;
        // The others can still mark properties as looked at.
        if (ok && !scene.marks) return true;
      }
      if (ok) return true;
      fail(scene, words.at("anyOf"), "matches none of the schemas in anyOf");
      for (const error of inner?.errors ?? []) scene.sink?.add(error);
      return false;
    });
  }
  const oneOf = list("oneOf");
  if (oneOf.length > 0) {
    any.push((value, scene) => {
      const inner = scene.sink && new Sink(scene.sink.limit);
      const matched: number[] = [];
      for (const [index, node] of oneOf.entries()) {
        if (!apply(node, value, { ...scene, sink: inner })) continue;
        matched.push(index);
        if (matched.length > 1) break;
      }
      if (matched.length === 1) return true;
      const path = words.at("oneOf");
      if (matched.length > 1) {
        const message = `matches schemas ${matched.join(" and ")} in oneOf, not one`;
        return fail(scene, path, message);
      }
      fail(scene, path, "matches none of the schemas in oneOf");
      for (const error of inner?.errors ?? []) scene.sink?.add(error);
      return false;
    });
  }
  const not = words.inPlace("not");
  if (not) {
    any.push(
      (value, scene) =>
        !apply(not, value, { ...scene, sink: undefined, marks: undefined }) ||
        fail(scene, words.at("not"), "matches the schema in not"),
    );
  }
  const condition = words.inPlace("if");
  const branches = [words.inPlace("then"), words.inPlace("else")];
  if (condition) {
    any.push((value, scene) => {
      const met = apply(condition, value, { ...scene, sink: undefined });
      const branch = branches[met ? 0 : 1];
      return !branch || apply(branch, value, scene);
    });
  }
}
