import { describe, expect, expectTypeOf, it } from "vitest";
import {
  type Decoded,
  type Decoder,
  decode,
  decoders,
  type Fixed,
  parseJson,
  tryDecode,
} from "../../src/base/index.ts";

const {
  array,
  boolean,
  byteSize,
  duration,
  enumeration,
  fixed,
  integer,
  literal,
  map,
  number,
  object,
  optional,
  record,
  refine,
  string,
  union,
  withDefault,
} = decoders;

function problems(decoder: Decoder<unknown>, value: unknown): string[] {
  const result = tryDecode(decoder, value);
  if (result.ok) throw new Error("the value was accepted");
  return result.problems.map((item) => `${item.path}: ${item.message}`);
}

const limits = object({
  max: fixed,
  every: withDefault(duration, 1000),
  note: optional(string()),
});

describe("decoders", () => {
  it("gives an object its declared type, its defaults, and nothing else", () => {
    const value = decode(limits, { max: "0.25" });
    expect(value).toEqual({ max: 25_000_000n, every: 1000 });
    expect("note" in value).toBe(false);
    expectTypeOf(value.max).toEqualTypeOf<Fixed>();
    expectTypeOf(value.every).toEqualTypeOf<number>();
    expectTypeOf(value.note).toEqualTypeOf<string | undefined>();
    const mode = enumeration(["fast", "slow"]);
    expectTypeOf<Decoded<typeof mode>>().toEqualTypeOf<"fast" | "slow">();
  });

  it("collects every problem with its path", () => {
    const config = object({
      name: string({ min: 1 }),
      retries: integer({ min: 0, max: 9 }),
      limits: array(limits),
      "odd key": boolean,
      hosts: record(number()),
      mode: enumeration(["fast", "slow"]),
    });
    expect(
      problems(config, {
        name: "",
        retires: 3,
        limits: [{ max: "1" }, { max: "1.123456789", evry: "5m" }, 7],
        "odd key": "yes",
        hosts: { "a.b": null, c: 1 },
        mode: "hunter2",
      }),
    ).toEqual([
      "retires: unknown key, did you mean retries?",
      "name: expected a string of at least 1 characters",
      "retries: is missing, expected a whole number from 0 to 9",
      "limits[1].evry: unknown key, did you mean every?",
      'limits[1].max: expected a decimal such as "0.25" with at most 8 places',
      "limits[2]: expected an object with max, got a number",
      '["odd key"]: expected true or false, got a string',
      'hosts["a.b"]: expected a number, got null',
      'mode: expected one of "fast", "slow"',
    ]);
  });

  it("throws one error that lists them all, and stops at a hundred", () => {
    const list = array(number());
    expect(() => decode(list, ["a", 1, "b"])).toThrowError(
      "invalid value:\n  [0]: expected a number, got a string\n  [2]: expected a number, got a string",
    );
    const many = tryDecode(list, Array(5000).fill("x"));
    expect(many).toMatchObject({ ok: false, more: 4900 });
    expect(() => decode(list, Array(5000).fill("x"))).toThrowError(
      /and 4900 more$/,
    );
  });

  it("suggests a key only when it is close and not already there", () => {
    const pair = object({ timeout: number(), limit: optional(number()) });
    const hint = (key: string, more = {}) =>
      problems(pair, { timeout: 1, [key]: 1, ...more })[0];
    expect(hint("limti")).toMatch(/did you mean limit\?/);
    expect(hint("Limit")).toMatch(/did you mean limit\?/);
    expect(hint("timeuot")).toBe("timeuot: unknown key");
    expect(hint("colour")).toBe("colour: unknown key");
    const close = object({
      limit_max: optional(number()),
      limits_max: optional(number()),
    });
    expect(problems(close, { limt_max: 1 })).toEqual([
      "limt_max: unknown key, did you mean limit_max?",
    ]);
    expect(hint("limit".repeat(100_000))).toMatch(/unknown key$/);
  });

  it("treats __proto__ and inherited names as any other key", () => {
    const empty = object({});
    expect(problems(empty, parseJson('{"__proto__":{"a":1}}'))).toEqual([
      "__proto__: unknown key",
    ]);
    expect(problems(empty, { constructor: 1 })).toHaveLength(1);
    expect(problems(object({ toString: number() }), {})).toEqual([
      "toString: is missing, expected a number",
    ]);
    const read = decode(record(number()), parseJson('{"__proto__":5}'));
    expect(Object.keys(read)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
  });

  it("reports the form of a union that was meant", () => {
    const venue = union(
      object({ type: literal("paper"), cash: fixed }),
      object({ type: literal("live"), url: string() }),
    );
    expect(decode(venue, { type: "live", url: "x" })).toEqual({
      type: "live",
      url: "x",
    });
    expect(problems(venue, { type: "live", url: 5 })).toEqual([
      "url: expected a string, got a number",
    ]);
    expect(problems(venue, { type: "other" })).toEqual([
      ": expected an object with type, cash or an object with type, url, got an object",
    ]);
    const size = union(integer(), byteSize);
    expect(problems(size, null)).toEqual([
      ': expected a whole number or a size such as "512B", "64KiB", or "10MB", got null',
    ]);
  });

  it.each([
    ["250ms", 250],
    ["1.5s", 1500],
    ["5m", 300_000],
    ["2h", 7_200_000],
    ["1d", 86_400_000],
    ["0s", 0],
    ["0.1h", 360_000],
  ])("reads the duration %s", (text, ms) => {
    expect(decode(duration, text)).toBe(ms);
  });

  it.each([
    "250",
    250,
    "5 m",
    "-5m",
    "5M",
    "0.5ms",
    "1.s",
    "",
    "5constructor",
    "1h30m",
    "999999999999999d",
  ])("refuses the duration %j", (value) => {
    expect(problems(duration, value)).toHaveLength(1);
  });

  it("tells decimal sizes from binary ones", () => {
    const sizes = ["512B", "1KB", "1KiB", "1.5MiB", "2GB"];
    expect(sizes.map((text) => decode(byteSize, text))).toEqual([
      512, 1000, 1024, 1_572_864, 2_000_000_000,
    ]);
    expect(problems(byteSize, "1.0001KiB")).toHaveLength(1);
    expect(problems(byteSize, "1kib")).toHaveLength(1);
  });

  it("never repeats a value, not even from what a conversion throws", () => {
    const shout = map(
      string(),
      (value) => {
        throw new Error(`cannot use ${value}`);
      },
      "a key",
    );
    const all = object({
      a: shout,
      b: refine(string(), () => false, "a short name"),
      c: fixed,
      d: duration,
      e: literal("x"),
      f: enumeration(["x"]),
      g: string({ max: 1 }),
    });
    const secret = Object.fromEntries(
      [..."abcdefg"].map((k) => [k, "hunter2"]),
    );
    const said = problems(all, secret);
    expect(said).toHaveLength(7);
    expect(said.join("\n")).not.toContain("hunter2");
    expect(said).toContain("a: expected a key");
    expect(said).toContain("b: expected a short name");
  });
});
