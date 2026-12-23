import { isDeepStrictEqual } from "node:util";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import {
  type CompiledSchema,
  compileSchema,
  Prng,
  parseJson,
} from "../../src/base/index.ts";

type Schema = boolean | { [key: string]: unknown };

const passes = (schema: unknown, value: unknown): boolean =>
  compileSchema(schema).validate(value).ok;

function errorsOf(compiled: CompiledSchema, value: unknown) {
  const result = compiled.validate(value);
  if (result.ok) throw new Error("the value passed");
  return result.errors;
}

const NAMES = ["a", "b", "ab", "c"];
const DEFS = ["d0", "d1", "d2"];

function instance(prng: Prng, depth = 0): unknown {
  switch (prng.int(depth > 2 ? 5 : 8)) {
    case 0:
      return null;
    case 1:
      return prng.chance(0.5);
    case 2:
      return prng.int(6);
    case 3:
      return prng.pick([0.5, -1, 1.5, 12, -0]);
    case 4:
      return prng.pick(["", "a", "ab", "b", "aaa", "😀😀", "é"]);
    case 5:
      return Array.from({ length: prng.int(4) }, () =>
        instance(prng, depth + 1),
      );
    default:
      return Object.fromEntries(
        NAMES.filter(() => prng.chance(0.4)).map((name) => [
          name,
          instance(prng, depth + 1),
        ]),
      );
  }
}

// Schemas with a few keywords each, over few names and small numbers, so that
// a random value often gets past the first keyword.
function schema(prng: Prng, depth: number): Schema {
  if (prng.chance(0.07)) return prng.chance(0.7);
  const result: Schema = {};
  const sub = () => schema(prng, depth - 1);
  const some = () => Array.from({ length: 1 + prng.int(3) }, sub);
  const map = (keys: readonly string[]) =>
    Object.fromEntries(
      keys.filter(() => prng.chance(0.5)).map((key) => [key, sub()]),
    );
  const few = () => NAMES.filter(() => prng.chance(0.3));
  const leaves: (() => void)[] = [
    () => {
      const types = ["null", "boolean", "number", "integer", "string", "array"];
      const all = [...types, "object", "object"];
      result.type = prng.chance(0.6)
        ? prng.pick(all)
        : [...new Set([prng.pick(all), prng.pick(all)])];
    },
    () => {
      result.enum = Array.from({ length: 3 }, () => instance(prng, 1));
      result.enum = [
        ...new Map(
          (result.enum as unknown[]).map((item) => [
            JSON.stringify(item),
            item,
          ]),
        ).values(),
      ];
    },
    () => {
      result.const = instance(prng, 1);
    },
    () => {
      result[prng.pick(["minimum", "exclusiveMinimum"])] = prng.int(4);
    },
    () => {
      result[prng.pick(["maximum", "exclusiveMaximum"])] = prng.int(6);
    },
    () => {
      result.multipleOf = prng.pick([0.5, 1, 2, 3]);
    },
    () => {
      result[prng.pick(["minLength", "maxLength"])] = prng.int(4);
    },
    () => {
      result.pattern = prng.pick(["^a", "b$", "^(a|b)+$", "é", "^.{2}$"]);
    },
    () => {
      result[prng.pick(["minItems", "maxItems"])] = prng.int(4);
    },
    () => {
      result.uniqueItems = prng.chance(0.8);
    },
    () => {
      result[prng.pick(["minProperties", "maxProperties"])] = prng.int(4);
    },
    () => {
      result.required = few();
    },
    () => {
      result.dependentRequired = { [prng.pick(NAMES)]: few() };
    },
    () => {
      result.$ref = `#/$defs/${prng.pick(DEFS)}`;
    },
  ];
  const branches: (() => void)[] = [
    () => {
      result.properties = map(NAMES);
    },
    () => {
      result.properties = map(NAMES);
      result.additionalProperties = sub();
    },
    () => {
      result.patternProperties = map(["^a", "b", "c$"]);
    },
    () => {
      result.propertyNames = sub();
    },
    () => {
      result.dependentSchemas = map(NAMES);
    },
    () => {
      result.unevaluatedProperties = prng.chance(0.5) ? false : sub();
    },
    () => {
      result.items = sub();
    },
    () => {
      result.prefixItems = some();
      if (prng.chance(0.5)) result.items = sub();
    },
    () => {
      result.unevaluatedItems = prng.chance(0.5) ? false : sub();
    },
    () => {
      result.contains = sub();
      if (prng.chance(0.4)) result.minContains = prng.int(3);
      if (prng.chance(0.4)) result.maxContains = 1 + prng.int(2);
    },
    () => {
      result[prng.pick(["allOf", "anyOf", "oneOf"])] = some();
    },
    () => {
      result.not = sub();
    },
    () => {
      for (const keyword of ["if", "then", "else"]) {
        if (keyword === "if" || prng.chance(0.8)) result[keyword] = sub();
      }
    },
  ];
  const count = 1 + prng.int(3);
  for (let index = 0; index < count; index += 1) {
    prng.pick(depth > 0 && prng.chance(0.65) ? branches : leaves)();
  }
  return result;
}

type Verdict = {
  readonly valid: boolean;
  readonly keys: ReadonlySet<string>;
  readonly items: ReadonlySet<number>;
};

// The specification word for word: every keyword is evaluated, annotations
// are gathered bottom up, and those of a failed schema are thrown away. It
// knows the keywords the generator writes and nothing about bounds or errors.
function model(root: Schema, at: unknown, value: unknown): Verdict {
  const keys = new Set<string>();
  const items = new Set<number>();
  const nothing = { keys: new Set<string>(), items: new Set<number>() };
  if (typeof at === "boolean") return { valid: at, ...nothing };
  const s = at as Record<string, never>;
  const list = Array.isArray(value) ? (value as unknown[]) : undefined;
  const object =
    typeof value === "object" && value !== null && !list
      ? (value as Record<string, unknown>)
      : undefined;
  const text = typeof value === "string" ? value : undefined;
  const number = typeof value === "number" ? value : undefined;
  const names = Object.keys(object ?? {});
  const holds = (schema: unknown, item: unknown) =>
    model(root, schema, item).valid;
  const here = (schema: unknown): boolean => {
    const verdict = model(root, schema, value);
    if (!verdict.valid) return false;
    for (const key of verdict.keys) keys.add(key);
    for (const item of verdict.items) items.add(item);
    return true;
  };
  const type = list ? "array" : value === null ? "null" : typeof value;
  const said = (keyword: string) => Object.hasOwn(s, keyword);
  const entries = (keyword: string) =>
    Object.entries((s[keyword] ?? {}) as Record<string, unknown>);
  const array = (keyword: string) => (s[keyword] ?? []) as unknown[];
  const size = (measured: number | undefined, noun: string) =>
    measured === undefined ||
    (measured >= Number(s[`min${noun}`] ?? 0) &&
      measured <= Number(s[`max${noun}`] ?? Number.POSITIVE_INFINITY));
  const answers = [
    !said("type") ||
      [s.type]
        .flat()
        .some(
          (t) => t === type || (t === "integer" && Number.isInteger(value)),
        ),
    !said("enum") ||
      array("enum").some((item) => isDeepStrictEqual(item, value)),
    !said("const") || isDeepStrictEqual(s.const, value),
    number === undefined ||
      (number >= Number(s.minimum ?? -Infinity) &&
        number > Number(s.exclusiveMinimum ?? -Infinity) &&
        number <= Number(s.maximum ?? Infinity) &&
        number < Number(s.exclusiveMaximum ?? Infinity) &&
        (!said("multipleOf") ||
          Number.isInteger(number / Number(s.multipleOf)))),
    size(text === undefined ? undefined : [...text].length, "Length"),
    text === undefined ||
      !said("pattern") ||
      new RegExp(String(s.pattern), "u").test(text),
    size(list?.length, "Items"),
    size(object && names.length, "Properties"),
    !list ||
      !s.uniqueItems ||
      list.every((a, i) =>
        list.every((b, j) => i === j || !isDeepStrictEqual(a, b)),
      ),
    !object || array("required").every((name) => names.includes(String(name))),
    ...entries("dependentRequired").map(
      ([name, needs]) =>
        !names.includes(name) ||
        (needs as string[]).every((need) => names.includes(need)),
    ),
    ...(said("propertyNames")
      ? names.map((name) => holds(s.propertyNames, name))
      : []),
    ...entries("dependentSchemas").map(
      ([name, schema]) => !names.includes(name) || here(schema),
    ),
    !said("$ref") ||
      here(
        (root as { $defs: Record<string, unknown> }).$defs[
          String(s.$ref).slice(8)
        ],
      ),
    ...array("allOf").map(here),
    !said("anyOf") || array("anyOf").map(here).includes(true),
    !said("oneOf") || array("oneOf").map(here).filter(Boolean).length === 1,
    !said("not") || !holds(s.not, value),
  ];
  if (said("if")) {
    const branch = here(s.if) ? "then" : "else";
    answers.push(!said(branch) || here(s[branch]));
  }
  const direct = new Set<string>();
  for (const name of names) {
    for (const [known, schema] of entries("properties")) {
      if (known !== name) continue;
      direct.add(name);
      answers.push(holds(schema, object?.[name]));
    }
    for (const [pattern, schema] of entries("patternProperties")) {
      if (!new RegExp(pattern, "u").test(name)) continue;
      direct.add(name);
      answers.push(holds(schema, object?.[name]));
    }
    if (said("additionalProperties") && !direct.has(name)) {
      direct.add(name);
      answers.push(holds(s.additionalProperties, object?.[name]));
    }
  }
  for (const name of direct) keys.add(name);
  for (const [index, item] of (list ?? []).entries()) {
    const prefix = array("prefixItems");
    if (index >= prefix.length && !said("items")) continue;
    answers.push(holds(index < prefix.length ? prefix[index] : s.items, item));
    items.add(index);
  }
  if (list && said("contains")) {
    const matched = [...list.keys()].filter((i) => holds(s.contains, list[i]));
    for (const index of matched) items.add(index);
    answers.push(
      matched.length >= Number(s.minContains ?? 1) &&
        matched.length <= Number(s.maxContains ?? Infinity),
    );
  }
  if (said("unevaluatedProperties")) {
    for (const name of names.filter((key) => !keys.has(key))) {
      answers.push(holds(s.unevaluatedProperties, object?.[name]));
      keys.add(name);
    }
  }
  if (said("unevaluatedItems")) {
    for (const [index, item] of (list ?? []).entries()) {
      if (!items.has(index)) answers.push(holds(s.unevaluatedItems, item));
      items.add(index);
    }
  }
  const valid = !answers.includes(false);
  return valid ? { valid, keys, items } : { valid, ...nothing };
}

// The code ajv generates to keep track of evaluated properties sometimes
// throws a TypeError. That is no answer.
function ask(validate: (value: unknown) => unknown, value: unknown): unknown {
  try {
    return validate(value);
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

describe("compileSchema against ajv and a model", () => {
  it("gives their answer for thousands of random schemas and values", () => {
    const counts = {
      accepted: 0,
      refused: 0,
      ajv: 0,
      unevaluated: 0,
      loops: 0,
    };
    for (let seed = 0; seed < 6000; seed += 1) {
      const prng = new Prng(`schema-${seed}`);
      // Through JSON, which has one zero where isDeepStrictEqual has two.
      const text = JSON.stringify({
        ...(schema(prng, 3) as object),
        $defs: Object.fromEntries(DEFS.map((name) => [name, schema(prng, 1)])),
      });
      const root = JSON.parse(text) as Schema;
      let ours: CompiledSchema;
      try {
        ours = compileSchema(root);
      } catch (error) {
        // ajv compiles {"$ref":"#"} and overflows the stack when it runs.
        expect(String(error), `schema-${seed} ${text}`).toMatch(/without end/);
        counts.loops += 1;
        continue;
      }
      // ajv 8.20 is wrong, or throws, on some schemas with unevaluatedItems
      // or unevaluatedProperties. One is {"if": true, "else":
      // {"unevaluatedItems": false}, "unevaluatedItems": false}, which it
      // lets [1] through. It also takes [] for a `contains` that stands
      // beside prefixItems. There the model decides alone.
      const unevaluated = text.includes('"unevaluated');
      const both =
        text.includes('"contains"') && text.includes('"prefixItems"');
      const theirs =
        unevaluated || both
          ? undefined
          : new Ajv2020({ strict: false, logger: false }).compile(root);
      for (let round = 0; round < 12; round += 1) {
        const value = JSON.parse(JSON.stringify(instance(prng))) as unknown;
        const at = `seed schema-${seed} ${text} ${JSON.stringify(value)}`;
        const got = ours.validate(value).ok;
        expect(got, at).toBe(model(root, root, value).valid);
        if (theirs) expect([got, undefined], at).toContain(ask(theirs, value));
        counts[got ? "accepted" : "refused"] += 1;
        if (theirs && ask(theirs, value) !== undefined) counts.ajv += 1;
        if (unevaluated) counts.unevaluated += 1;
      }
    }
    expect(counts.accepted).toBeGreaterThan(8000);
    expect(counts.refused).toBeGreaterThan(8000);
    expect(counts.ajv).toBeGreaterThan(10_000);
    expect(counts.unevaluated).toBeGreaterThan(8000);
    expect(counts.loops).toBeLessThan(1500);
  });

  it("agrees on the formats", () => {
    const ajv = new Ajv2020({ strict: false, logger: false });
    addFormats.default(ajv);
    const texts: Record<string, string[]> = {
      "date-time": [
        "2024-02-29T23:59:59Z",
        "2023-02-29T00:00:00Z",
        "1998-12-31T23:59:60Z",
        "1998-12-31T15:59:60.123-08:00",
        "1998-12-31T22:59:60Z",
        "2024-01-01T24:00:00Z",
        "2024-01-01t00:00:00.5+01:30",
        "2024-01-01T00:00:00",
        "2024-01-01T00:00:00+24:00",
        "2024-01-01T00:00:00.Z",
        "2024-1-1T00:00:00Z",
      ],
      date: ["2000-02-29", "1900-02-29", "2024-04-31", "2024-13-01", "x"],
      uuid: [
        "123e4567-e89b-12d3-a456-426614174000",
        "123E4567-E89B-12D3-A456-426614174000",
        "123e4567e89b12d3a456426614174000",
        "123e4567-e89b-12d3-a456-42661417400g",
      ],
      ipv4: ["1.2.3.4", "256.1.1.1", "1.2.3", "01.2.3.4", "1.2.3.4 "],
      ipv6: [
        "::1",
        "1:2:3:4:5:6:7:8",
        "::ffff:1.2.3.4",
        "1::2::3",
        ":1",
        "g::",
      ],
      uri: [
        "https://user:pw@example.com:80/a/b?c=d#e",
        "urn:isbn:0451450523",
        "http://[::1]/x",
        "mailto:a@b.c",
        "//no.scheme/x",
        "/path",
        "https://ex ample.com",
        "https://example.com/%zz",
        "https://example.com/<x>",
        "http://[1:2]/",
      ],
      email: [
        "a.b+c@example.org",
        "a@",
        "@b.c",
        "a b@c.d",
        "a..b@c.d",
        ".a@b.c",
      ],
    };
    for (const [format, samples] of Object.entries(texts)) {
      const theirs = ajv.compile({ format });
      const ours = compileSchema({ format }, { formats: true });
      for (const text of samples) {
        expect(ours.validate(text).ok, `${format} ${text}`).toBe(theirs(text));
      }
      expect(ours.validate(5).ok).toBe(true);
      expect(passes({ format }, "nonsense")).toBe(true);
    }
    expect(passes({ format: "made-up" }, "x")).toBe(true);
  });
});

describe("compileSchema", () => {
  it("follows refs by pointer, anchor, and address inside the document", () => {
    const tree = compileSchema({
      $id: "https://example.com/tree.json",
      $ref: "#node",
      $defs: {
        "a/b~c %": { type: "integer" },
        node: {
          $anchor: "node",
          type: "object",
          required: ["value"],
          properties: {
            value: { $ref: "#/$defs/a~1b~0c%20%25" },
            next: { $ref: "https://example.com/tree.json#node" },
            leaf: { $ref: "leaf.json" },
          },
          additionalProperties: false,
        },
        leaf: {
          $id: "leaf.json",
          $ref: "#/$defs/word",
          $defs: { word: { type: "string" } },
        },
      },
    });
    const good = {
      value: 1,
      next: { value: 2, next: { value: 3, leaf: "x" } },
    };
    expect(tree.validate(good).ok).toBe(true);
    const bad = { value: 1, next: { value: 2, next: { value: "3", leaf: 4 } } };
    expect(errorsOf(tree, bad)).toEqual([
      {
        path: "/next/next/value",
        schemaPath: "#/$defs/a~1b~0c %/type",
        message: "must be integer, not string",
      },
      {
        path: "/next/next/leaf",
        schemaPath: "#/$defs/leaf/$defs/word/type",
        message: "must be string, not number",
      },
    ]);
  });

  it("follows a ref into a part of the document that no keyword names", () => {
    const root = {
      $ref: "#/components/schemas/X",
      components: {
        schemas: { X: { items: { $ref: "#/components/list/0" } } },
      },
    };
    Object.assign(root.components, { list: [{ type: "null" }] });
    expect(passes(root, [null])).toBe(true);
    expect(passes(root, [1])).toBe(false);
  });

  it("follows a dynamic ref that has one possible target", () => {
    const list = {
      $dynamicAnchor: "node",
      type: "array",
      items: { $dynamicRef: "#node" },
    };
    expect(passes(list, [[], [[]]])).toBe(true);
    expect(passes(list, [[], [1]])).toBe(false);
  });

  it.each([
    [{ $ref: "https://example.com/other.json" }, /outside this schema/],
    [{ $ref: "file:///etc/passwd" }, /outside this schema/],
    [{ $ref: "other.json#/a" }, /outside this schema/],
    [{ $defs: { unused: { $ref: "//evil.example/x" } } }, /outside this/],
    [{ $ref: "#/$defs/missing" }, /points at nothing/],
    [{ $ref: "#/__proto__" }, /points at nothing/],
    [{ $ref: "#/constructor" }, /points at nothing/],
    [{ $ref: "#nowhere" }, /no anchor/],
    [{ $ref: "#/%zz" }, /percent escape/],
    [{ $ref: 5 }, /must be a string/],
    [{ $ref: "#" }, /without end/],
    [{ anyOf: [{ type: "null" }, { not: { $ref: "#" } }] }, /without end/],
    [{ $recursiveRef: "#" }, /not supported/],
    [
      { $defs: { a: { $anchor: "x" }, b: { $anchor: "x" } } },
      /names two schemas/,
    ],
    [{ type: "strnig" }, /no type "strnig"/],
    [{ type: [] }, /names no type/],
    [{ properties: { a: { required: true } } }, /properties\/a\/required/],
    [{ minimum: "1" }, /must be a number/],
    [{ exclusiveMinimum: true }, /must be a number/],
    [{ minLength: -1 }, /whole number/],
    [{ multipleOf: 0 }, /more than 0/],
    [{ allOf: [] }, /at least one/],
    [{ items: [{}], prefixItems: [{}] }, /beside prefixItems/],
    [{ properties: [] }, /must be an object/],
    [{ properties: { a: 1 } }, /object or a boolean/],
    [{ pattern: "(?<=a)" }, /#\/pattern: .*lookbehind/],
    [{ $defs: { a: { pattern: "(" } } }, /not a valid regular/],
    [{ const: undefined, enum: [new Date()] }, /not a JSON value/],
    [undefined, /not a JSON value/],
    [[], /object or a boolean/],
  ])("refuses to compile %j", (bad, reason) => {
    expect(() => compileSchema(bad)).toThrowError(reason);
  });

  it("refuses a schema past its limits, quickly", () => {
    const limit = expect.objectContaining({ code: "limit-exceeded" });
    let deep: object = {};
    for (let index = 0; index < 5000; index += 1) deep = { not: deep };
    expect(() => compileSchema(deep)).toThrowError(limit);
    const loop: Record<string, unknown> = {};
    loop.not = loop;
    expect(() => compileSchema(loop)).toThrowError(limit);
    expect(() => compileSchema({ enum: Array(60_000).fill(1) })).toThrowError(
      limit,
    );
    const chain: Record<string, unknown> = { [`d${9999}`]: {} };
    for (let index = 0; index < 9999; index += 1) {
      chain[`d${index}`] = { $ref: `#/$defs/d${index + 1}` };
    }
    expect(() =>
      compileSchema({ $defs: chain, $ref: "#/$defs/d0" }),
    ).toThrowError(limit);
    const patterns = Array.from({ length: 200 }, (_, index) => ({
      pattern: `^(a{999}|${index})$`,
    }));
    expect(() => compileSchema({ anyOf: patterns })).toThrowError(limit);
  });

  it("pays for the paths of errors nobody reads", () => {
    // Every item fails inside an anyOf whose sink is full, under a long key.
    const wrong = { type: "string" };
    const validator = compileSchema({
      additionalProperties: { anyOf: [{ items: wrong }, { items: wrong }] },
    });
    const start = performance.now();
    const value = { ["k".repeat(1_000_000)]: new Array(20_000).fill(0) };
    expect(validator.validate(value).ok).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("gives up on a value that takes too long, and does not pass it", () => {
    const fan: Record<string, unknown> = { d40: { type: "null" } };
    for (let index = 0; index < 40; index += 1) {
      const next = { $ref: `#/$defs/d${index + 1}` };
      fan[`d${index}`] = { anyOf: [next, next] };
    }
    const slow = { $defs: fan, $ref: "#/$defs/d0" };
    const [error] = errorsOf(compileSchema({ not: slow, $defs: fan }), 1);
    expect(error?.message).toMatch(/^not checked/);
    const list = compileSchema({ items: { $ref: "#" } });
    let deep: unknown = [];
    for (let index = 0; index < 100_000; index += 1) deep = [deep];
    expect(errorsOf(list, deep).at(-1)?.message).toMatch(/nests deeper/);
    expect(
      errorsOf(compileSchema({ uniqueItems: true }), deep).at(-1)?.message,
    ).toMatch(/nests deeper/);
  });

  it("does not take an inherited name for a property", () => {
    const names = ["__proto__", "constructor", "toString", "hasOwnProperty"];
    for (const name of names) {
      expect(passes({ required: [name] }, {}), name).toBe(false);
      expect(passes({ dependentRequired: { a: [name] } }, { a: 1 })).toBe(
        false,
      );
      const own = parseJson(`{"${name}":1}`);
      expect(passes({ required: [name] }, own), name).toBe(true);
      expect(passes({ additionalProperties: false }, own), name).toBe(false);
      const typed = parseJson(`{"properties":{"${name}":{"type":"string"}}}`);
      expect(passes(typed, own), name).toBe(false);
      expect(passes(typed, {}), name).toBe(true);
    }
    // An own __proto__ that a parser put on the prototype is no property.
    const inherited = Object.create({ admin: true }) as object;
    expect(passes({ required: ["admin"] }, inherited)).toBe(false);
  });

  it("refuses what JSON cannot say, whatever the schema", () => {
    for (const value of [undefined, 1n, Number.NaN, new Date(), () => 1]) {
      expect(passes(true, value)).toBe(false);
      expect(passes({ properties: { a: {} }, items: {} }, [value])).toBe(false);
    }
    expect(passes({ required: ["a"] }, { a: undefined })).toBe(false);
    expect(passes({ additionalProperties: false }, { a: undefined })).toBe(
      true,
    );
  });

  it("reads the array form of items and dependencies as draft-07 does", () => {
    const tuple = {
      items: [{ type: "string" }, { $ref: "#/definitions/n" }],
      additionalItems: false,
      definitions: { n: { type: "number" } },
    };
    expect(passes(tuple, ["a", 1])).toBe(true);
    expect(passes(tuple, [1, 1])).toBe(false);
    expect(passes(tuple, ["a", 1, 2])).toBe(false);
    expect(passes({ additionalItems: false }, [1])).toBe(true);
    const needs = {
      dependencies: { a: ["b"], c: { required: ["d"] } },
    };
    expect(passes(needs, { a: 1, b: 1 })).toBe(true);
    expect(passes(needs, { a: 1 })).toBe(false);
    expect(passes(needs, { c: 1 })).toBe(false);
  });

  it("counts the items that contains matched as evaluated", () => {
    const sorted = {
      prefixItems: [{ type: "string" }],
      contains: { type: "number" },
      unevaluatedItems: false,
    };
    expect(passes(sorted, ["a", 1, 2])).toBe(true);
    expect(passes(sorted, ["a", 1, "b"])).toBe(false);
    // What a failed branch looked at does not count.
    const branches = {
      anyOf: [
        { properties: { a: { type: "string" } }, required: ["a"] },
        { properties: { b: { type: "string" } }, required: ["b"] },
      ],
      unevaluatedProperties: false,
    };
    expect(passes(branches, { a: "x", b: "y" })).toBe(true);
    expect(passes(branches, { a: "x", b: 1 })).toBe(false);
  });

  it("reads multipleOf in decimals", () => {
    const prng = new Prng("multiples");
    for (let round = 0; round < 2000; round += 1) {
      const places = prng.int(8);
      const step = 1 + prng.int(500);
      const units = prng.int(1_000_000);
      const text = (digits: number) => Number(`${digits}e-${places}`);
      expect(
        passes({ multipleOf: text(step) }, text(units)),
        `${units} ${step} e-${places}`,
      ).toBe(units % step === 0);
    }
    expect(passes({ multipleOf: 0.01 }, 19.99)).toBe(true);
    expect(passes({ multipleOf: 1e-300 }, 1e300)).toBe(true);
    expect(passes({ multipleOf: 3 }, 1e300)).toBe(false);
  });

  it("measures a string in code points", () => {
    expect(passes({ maxLength: 2 }, "😀😀")).toBe(true);
    expect(passes({ minLength: 3 }, "😀😀")).toBe(false);
    expect(passes({ maxLength: 1 }, "\ud83d")).toBe(true);
    expect(passes({ maxLength: 2 }, "e\u0301x")).toBe(false);
  });

  it("points at the value and the keyword, and repeats no value", () => {
    const compiled = compileSchema({
      type: "object",
      properties: {
        "a/b": { items: { enum: ["x", "y"] } },
        n: { anyOf: [{ type: "string" }, { minimum: 5 }] },
      },
      required: ["zip"],
      additionalProperties: false,
    });
    const errors = errorsOf(compiled, {
      "a/b": ["x", "hunter2"],
      n: 3,
      "bad\n\u001b[2J": "hunter2",
    });
    expect(errors).toEqual([
      {
        path: "",
        schemaPath: "#/required",
        message: 'is missing "zip"',
      },
      {
        path: "/a~1b/1",
        schemaPath: "#/properties/a~1b/items/enum",
        message: 'must be one of "x", "y"',
      },
      {
        path: "/n",
        schemaPath: "#/properties/n/anyOf",
        message: "matches none of the schemas in anyOf",
      },
      {
        path: "/n",
        schemaPath: "#/properties/n/anyOf/0/type",
        message: "must be string, not number",
      },
      {
        path: "/n",
        schemaPath: "#/properties/n/anyOf/1/minimum",
        message: "must be 5 or more",
      },
      {
        path: "",
        schemaPath: "#/additionalProperties",
        message: 'has an unknown property "bad\\n\\u001b[2J"',
      },
    ]);
  });

  it("does not call a wrong property unevaluated as well", () => {
    const text = { type: "string" };
    const compiled = compileSchema({
      allOf: [{ properties: { a: text }, prefixItems: [text] }],
      unevaluatedProperties: false,
      unevaluatedItems: false,
    });
    for (const [value, at] of [
      [{ a: 1 }, "/a"],
      [[1], "/0"],
    ] as const) {
      expect(errorsOf(compiled, value).map((item) => item.path)).toEqual([at]);
    }
  });

  it("stops at the asked number of errors", () => {
    const numbers = { items: { type: "number" } };
    const value = Array(1000).fill("x");
    expect(errorsOf(compileSchema(numbers), value)).toHaveLength(20);
    const three = compileSchema(numbers, { maxErrors: 3 });
    expect(errorsOf(three, value)).toHaveLength(3);
  });

  it("does not change when the schema it came from does", () => {
    const source = { type: "string", enum: ["a"] };
    const compiled = compileSchema(source);
    source.type = "number";
    source.enum.push("b");
    expect(compiled.validate("a").ok).toBe(true);
    expect(compiled.validate("b").ok).toBe(false);
  });
});
