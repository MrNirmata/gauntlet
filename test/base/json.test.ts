import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  digest,
  type Json,
  Prng,
  parseJson,
} from "../../src/base/index.ts";
import { parseStrictJson } from "../../src/base/strict-json.ts";

function double(hex: string): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt(`0x${hex}`));
  return view.getFloat64(0);
}

const INVALID = expect.objectContaining({ code: "invalid-argument" });

describe("canonicalJson", () => {
  // RFC 8785, appendix B.
  it.each([
    ["0000000000000000", "0"],
    ["8000000000000000", "0"],
    ["0000000000000001", "5e-324"],
    ["8000000000000001", "-5e-324"],
    ["7fefffffffffffff", "1.7976931348623157e+308"],
    ["ffefffffffffffff", "-1.7976931348623157e+308"],
    ["4340000000000000", "9007199254740992"],
    ["c340000000000000", "-9007199254740992"],
    ["4430000000000000", "295147905179352830000"],
    ["44b52d02c7e14af5", "9.999999999999997e+22"],
    ["44b52d02c7e14af6", "1e+23"],
    ["44b52d02c7e14af7", "1.0000000000000001e+23"],
    ["444b1ae4d6e2ef4e", "999999999999999700000"],
    ["444b1ae4d6e2ef4f", "999999999999999900000"],
    ["444b1ae4d6e2ef50", "1e+21"],
    ["3eb0c6f7a0b5ed8c", "9.999999999999997e-7"],
    ["3eb0c6f7a0b5ed8d", "0.000001"],
    ["41b3de4355555553", "333333333.3333332"],
    ["41b3de4355555554", "333333333.33333325"],
    ["41b3de4355555555", "333333333.3333333"],
    ["41b3de4355555556", "333333333.3333334"],
    ["41b3de4355555557", "333333333.33333343"],
    ["becbf647612f3696", "-0.0000033333333333333333"],
    ["43143ff3c1cb0959", "1424953923781206.2"],
  ])("writes the double %s as %s", (hex, text) => {
    expect(canonicalJson(double(hex))).toBe(text);
  });

  it("refuses the doubles JSON has no text for", () => {
    for (const hex of ["7fffffffffffffff", "7ff0000000000000"]) {
      expect(() => canonicalJson(double(hex))).toThrowError(INVALID);
    }
  });

  it("orders keys by UTF-16 code unit, as RFC 8785 section 3.2.3 does", () => {
    const input = {
      "\u20ac": "Euro Sign",
      "\r": "Carriage Return",
      "\ufb33": "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "\ud83d\ude00": "Emoji: Grinning Face",
      "\u0080": "Control",
      "\u00f6": "Latin Small Letter O With Diaeresis",
    };
    const names = Object.values(
      JSON.parse(canonicalJson(Object.entries(input))) as [string, string][],
    );
    expect(names).toHaveLength(7);
    const order = [...canonicalJson(input).matchAll(/:"([^"]+)"/g)];
    expect(order.map((match) => match[1])).toEqual([
      "Carriage Return",
      "One",
      "Control",
      "Latin Small Letter O With Diaeresis",
      "Euro Sign",
      "Emoji: Grinning Face",
      "Hebrew Letter Dalet With Dagesh",
    ]);
  });

  it("gives the text of the example in RFC 8785 section 3.2.2", () => {
    const text = String.raw`{
      "numbers": [333333333.33333329, 1E30, 4.50, 2e-3,
                  0.000000000000000000000000001],
      "string": "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/",
      "literals": [null, true, false]
    }`;
    expect(canonicalJson(parseJson(text))).toBe(
      String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`,
    );
  });

  it("does not depend on key order, and keeps an own __proto__", () => {
    const value = parseJson('{"b":1,"a":{"__proto__":{"x":1},"0":2}}');
    expect(canonicalJson(value)).toBe(
      '{"a":{"0":2,"__proto__":{"x":1}},"b":1}',
    );
    expect(digest({ a: 1, b: 2 })).toBe(digest({ b: 2, a: 1 }));
    expect(digest({ a: 1, b: undefined })).toBe(digest({ a: 1 }));
  });

  // Each of these used to have the text of another value, or of no value.
  it.each([
    ["a date", new Date(0)],
    ["a map", new Map([["a", 1]])],
    ["a set", new Set([1])],
    ["bytes", new Uint8Array(2)],
    ["a hole in an array", new Array(2)],
    ["undefined in an array", [undefined]],
    ["a bigint", 1n],
    ["a function", () => 1],
    ["a lone surrogate", "\ud800"],
    ["a lone surrogate in a key", { "\udc00": 1 }],
  ])("refuses %s", (_name, value) => {
    expect(() => canonicalJson({ value })).toThrowError(INVALID);
  });

  it("refuses a cycle", () => {
    const loop: Record<string, unknown> = {};
    loop.self = [loop];
    expect(() => canonicalJson(loop)).toThrowError(/nesting too deep/);
  });
});

function randomJson(prng: Prng, depth: number): Json {
  const kind = prng.int(depth > 3 ? 4 : 6);
  if (kind === 0) return prng.pick([null, true, false]);
  if (kind === 1) return prng.int(2 ** 32) - 2 ** 31;
  if (kind === 2) return prng.normal(0, 10 ** (prng.int(30) - 15));
  if (kind === 3) {
    const parts = ["a", "\\", '"', "\n", "\u2028", "é", "😀", "\u0000", "/"];
    return Array.from({ length: prng.int(6) }, () => prng.pick(parts)).join("");
  }
  if (kind === 4) {
    return Array.from({ length: prng.int(4) }, () =>
      randomJson(prng, depth + 1),
    );
  }
  return Object.fromEntries(
    Array.from({ length: prng.int(4) }, () => [
      prng.pick(["a", "b", "toString", "", "é", "1"]),
      randomJson(prng, depth + 1),
    ]),
  );
}

describe("parseJson", () => {
  it("reads what JSON.parse reads and refuses what it refuses", () => {
    for (let seed = 0; seed < 5000; seed += 1) {
      const prng = new Prng(`json-${seed}`);
      let text = JSON.stringify(randomJson(prng, 0), null, prng.int(3));
      if (prng.chance(0.5)) {
        const at = prng.int(text.length + 1);
        const junk = prng.pick([
          "",
          ",",
          "]",
          "}",
          "0",
          "-",
          ".",
          "e",
          '"',
          " ",
        ]);
        text = text.slice(0, at) + junk + text.slice(at + prng.int(2));
      }
      let expected: { value: unknown } | undefined;
      try {
        expected = { value: JSON.parse(text) };
      } catch {
        expected = undefined;
      }
      const got = parseStrictJson(text, {
        allowTrailingCommas: false,
        rejectDuplicateKeys: false,
        maxDepth: 100,
      });
      const at = `seed json-${seed} ${text}`;
      expect(got.ok, at).toBe(expected !== undefined);
      if (got.ok) expect(got.value, at).toEqual(expected?.value);
    }
  });

  it("refuses equal keys, however they are spelled", () => {
    expect(() => parseJson(String.raw`{"a":1,"\u0061":2}`)).toThrowError(
      /duplicate key/,
    );
    expect(() => parseJson("[".repeat(200))).toThrowError(/too deep/);
  });

  it.each([
    "1e999",
    "-1e999",
    "[9007199254740993]",
    "-9007199254740993",
    "123456789012345678901",
    `1${"0".repeat(400)}`,
  ])("refuses %s, which a double cannot hold", (text) => {
    expect(() => parseJson(text)).toThrowError(INVALID);
  });

  it("keeps every integer a double holds exactly", () => {
    expect(parseJson("[9007199254740992,-9007199254740994]")).toEqual([
      9007199254740992, -9007199254740994,
    ]);
    expect(parseJson("100000000000000000000")).toBe(1e20);
    expect(parseJson("[0.1,-0,1e22,5e-324]")).toEqual([0.1, -0, 1e22, 5e-324]);
  });

  it("lets a caller ask for the numbers JSON.parse gives", () => {
    expect(parseJson("9007199254740993", { rejectInexactNumbers: false })).toBe(
      9007199254740992,
    );
    const options = {
      allowTrailingCommas: false,
      rejectDuplicateKeys: true,
      maxDepth: 8,
    };
    expect(parseStrictJson("[1e999,9007199254740993]", options)).toEqual({
      ok: true,
      value: [Number.POSITIVE_INFINITY, 9007199254740992],
    });
  });
});
