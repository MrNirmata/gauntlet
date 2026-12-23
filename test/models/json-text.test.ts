import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/index.ts";
import {
  argumentsForHistory,
  JsonText,
  RawJson,
  writeJson,
} from "../../src/models/json-text.ts";
import { randomJson } from "./random-json.ts";

function rebuild(node: JsonText): unknown {
  if (node.kind === "object") {
    return Object.fromEntries(
      node.entries().map((entry) => [entry.key, rebuild(entry.value)]),
    );
  }
  if (node.kind === "array") return node.items().map(rebuild);
  return JSON.parse(node.raw);
}

const accepts = (read: () => unknown): boolean => {
  try {
    read();
    return true;
  } catch {
    return false;
  }
};

describe("JsonText", () => {
  it("keeps duplicate keys, number forms and white space", () => {
    const source =
      '{"input" : {"path":"a", "path" : "b","n":1.0,"m":1E+2,"e":"\\u0061"} }';
    const input = JsonText.parse(source).need("input");
    expect(input.raw).toBe(
      '{"path":"a", "path" : "b","n":1.0,"m":1E+2,"e":"\\u0061"}',
    );
    expect(input.entries().map((entry) => entry.value.raw)).toEqual([
      '"a"',
      '"b"',
      "1.0",
      "1E+2",
      '"\\u0061"',
    ]);
  });

  it("reads random documents as JSON.parse does", () => {
    for (let seed = 0; seed < 500; seed += 1) {
      const text = randomJson(new Prng(seed), { duplicates: false });
      expect(rebuild(JsonText.parse(text)), `seed ${seed}: ${text}`).toEqual(
        JSON.parse(text),
      );
    }
  });

  it("accepts exactly what JSON.parse accepts", () => {
    const alphabet = [...'{}[]:,"\\0123.eE+-truefalsn \n\t\u0001u'];
    let refused = 0;
    for (let seed = 0; seed < 5000; seed += 1) {
      const prng = new Prng(seed);
      const text = randomJson(prng, { duplicates: true });
      const at = prng.int(text.length + 1);
      const cut = at + prng.int(2);
      const broken = text.slice(0, at) + prng.pick(alphabet) + text.slice(cut);
      const expected = accepts(() => JSON.parse(broken));
      if (!expected) refused += 1;
      expect(
        accepts(() => JsonText.parse(broken)),
        `seed ${seed}: ${broken}`,
      ).toBe(expected);
    }
    expect(refused).toBeGreaterThan(1000);
  });

  it("reads nesting that would end a recursive reader", () => {
    const depth = 200_000;
    const text = `${"[".repeat(depth)}${"]".repeat(depth)}`;
    expect(JsonText.parse(text).end).toBe(2 * depth);
    expect(() => JsonText.parse("[".repeat(depth))).toThrowError(
      /malformed JSON/,
    );
  });

  it("refuses a field of the envelope that is there twice", () => {
    const body = JsonText.parse('{"id":"a","id":"b"}');
    expect(() => body.get("id")).toThrowError(/twice/);
  });
});

describe("argumentsForHistory", () => {
  it("sends valid objects back as they were written", () => {
    const raw = '{ "n": 1.0, "big": 12345678901234567890 }';
    expect(argumentsForHistory(raw)).toBe(raw);
    expect(writeJson({ input: new RawJson(raw) })).toBe(`{"input":${raw}}`);
  });

  it("wraps text that is not one object with one meaning", () => {
    for (const raw of ['{"a":', '{"a":1,"a":2}', "[1]", '"{}"', "", "null"]) {
      expect(JSON.parse(argumentsForHistory(raw))).toEqual({
        INVALID_JSON: raw,
      });
    }
  });

  it("keeps half a surrogate pair through UTF-8", () => {
    const sent = Buffer.from(argumentsForHistory('{"a":"\uD83D"}'), "utf8");
    expect(JSON.parse(sent.toString("utf8"))).toEqual({ a: "\uD83D" });
  });
});
