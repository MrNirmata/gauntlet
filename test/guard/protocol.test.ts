import { PassThrough, Writable } from "node:stream";
import { describe, expect, test } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import {
  type Line,
  LineSplitter,
  LineWriter,
  readLines,
} from "../../src/guard/lines.ts";
import { encodeMessage, parseMessage } from "../../src/guard/protocol.ts";

const request = (rest: string): string =>
  `{"jsonrpc":"2.0","method":"tools/call",${rest}}`;

describe("reading a message", () => {
  test.each([
    ["a duplicate key", request(`"id":1,"id":2`), -32700, 2],
    [
      "a duplicate key that was escaped",
      request('"id":7,"params":{"a":1,"\\u0061":2}'),
      -32700,
      7,
    ],
    ["a batch", `[${request('"id":1')}]`, -32600],
    ["a comment", `/**/${request('"id":1')}`, -32700],
    ["a trailing comma", '{"jsonrpc":"2.0","id":1,}', -32700],
    ["text after the message", `${request('"id":1')}{}`, -32700],
    ["NaN", request('"id":1,"params":{"a":NaN}'), -32700],
    ["half a character", request('"id":3,"params":{"a":"\\ud800"}'), -32700, 3],
    [
      "a number a double cannot hold",
      request('"id":4,"params":{"a":9007199254740993}'),
      -32700,
      4,
    ],
    [
      "a number that is infinite",
      request('"id":4,"params":{"a":1e999}'),
      -32700,
      4,
    ],
    ["an id that is an object", request('"id":{}'), -32600],
    ["an id that is null", request('"id":null'), -32600],
    ["an id that is a fraction", request('"id":1.5'), -32600],
    ["an id that is true", request('"id":true'), -32600],
    ["an id that is too long", request(`"id":"${"x".repeat(300)}"`), -32600],
    ["another version", '{"jsonrpc":"1.0","id":1,"method":"a"}', -32600, 1],
    ["no version", '{"id":1,"method":"a"}', -32600, 1],
    [
      "a method and a result",
      '{"jsonrpc":"2.0","id":1,"method":"a","result":{}}',
      -32600,
      1,
    ],
    ["params that are a list", request('"id":1,"params":[1]'), -32602, 1],
    [
      "a method that is a number",
      '{"jsonrpc":"2.0","id":1,"method":1}',
      -32600,
      1,
    ],
    [
      "too much depth",
      request(`"id":1,"params":{"a":${"[".repeat(200)}${"]".repeat(200)}}`),
      -32700,
    ],
  ] as [string, string, number, (number | null)?][])(
    "refuses %s",
    (_name, line, code, id = null) => {
      const parsed = parseMessage(line);
      expect(parsed).toMatchObject({ ok: false, id, error: { code } });
    },
  );

  test('tells the id 1 from the id "1"', () => {
    const [number, string] = ['"id":1', '"id":"1"'].map((id) =>
      parseMessage(request(id)),
    );
    expect(number).toMatchObject({ message: { id: 1 } });
    expect(string).toMatchObject({ message: { id: "1" } });
  });

  // A refusal costs nothing. A text that is taken and means one thing here
  // and another thing to JSON.parse is the bug this looks for.
  test("means what JSON.parse means whenever it takes a text", () => {
    const pieces = [
      '"a"',
      '"\\u0061"',
      '"__proto__"',
      '"id"',
      "1",
      "-0",
      "1e2",
      "0.1",
      "01",
      "null",
      "true",
      "{",
      "}",
      "[",
      "]",
      ":",
      ",",
      " ",
      "\\",
      '"',
      "\ufeff",
      "\u0000",
      '"\\ud83d\\ude00"',
    ];
    const base =
      '{"jsonrpc":"2.0","id":5,"method":"m","params":{"a":[1,{"b":"c"}],"d":-0.5}}';
    let taken = 0;
    for (let seed = 0; seed < 4000; seed += 1) {
      const prng = new Prng(seed);
      let line = base;
      for (let edits = prng.int(4); edits > 0; edits -= 1) {
        const at = 40 + prng.int(line.length - 40);
        const cut = prng.chance(0.5) ? prng.int(5) : 0;
        const piece = pieces[prng.int(pieces.length)] ?? "";
        line = line.slice(0, at) + piece + line.slice(at + cut);
      }
      const parsed = parseMessage(line);
      if (!parsed.ok) continue;
      taken += 1;
      const encoded = encodeMessage(parsed.message);
      const given = JSON.parse(line);
      const back = JSON.parse(encoded);
      expect(back.params, `seed ${seed}: ${line}`).toEqual(
        // -0 is written as 0, which is the same number to every reader.
        JSON.parse(JSON.stringify(given.params ?? {})),
      );
      expect(parseMessage(encoded), `seed ${seed}`).toMatchObject({ ok: true });
    }
    expect(taken).toBeGreaterThan(500);
  });
});

function naive(bytes: Buffer, limit: number): Line[] {
  const lines: Line[] = [];
  let rest = bytes;
  while (rest.length > 0) {
    const at = rest.indexOf(10);
    const line = at === -1 ? rest : rest.subarray(0, at);
    rest = at === -1 ? Buffer.alloc(0) : rest.subarray(at + 1);
    if (line.length > limit) lines.push({ ok: false, problem: "too-long" });
    else if (!Buffer.from(line.toString("utf8")).equals(line)) {
      lines.push({ ok: false, problem: "not-utf8" });
    } else if (line.toString("utf8").trim() !== "") {
      lines.push({ ok: true, text: line.toString("utf8") });
    }
  }
  return lines;
}

describe("cutting a stream into lines", () => {
  test("gives the same lines however the bytes are cut up", () => {
    const parts = ["a", "é", "😀", "\n", "\r\n", " ", "\xff", "x".repeat(20)];
    for (let seed = 0; seed < 500; seed += 1) {
      const prng = new Prng(seed);
      const bytes = Buffer.concat(
        Array.from({ length: prng.int(40) }, () => {
          const part = parts[prng.int(parts.length)] ?? "";
          return Buffer.from(part, part === "\xff" ? "latin1" : "utf8");
        }),
      );
      const splitter = new LineSplitter(24);
      const lines: Line[] = [];
      for (let at = 0; at < bytes.length; ) {
        const size = 1 + prng.int(9);
        lines.push(...splitter.push(bytes.subarray(at, at + size)));
        at += size;
      }
      lines.push(...splitter.end());
      expect(lines, `seed ${seed}`).toEqual(naive(bytes, 24));
    }
  });

  test("reports a line without an end once and holds none of it", async () => {
    const stream = new PassThrough();
    const lines: Line[] = [];
    const ended = readLines(stream, 1000, (line) => lines.push(line));
    for (let index = 0; index < 100; index += 1) stream.write("x".repeat(999));
    stream.end("\nafter\n");
    await ended;
    expect(lines).toEqual([
      { ok: false, problem: "too-long" },
      { ok: true, text: "after" },
    ]);
  });
});

describe("writing lines to a slow reader", () => {
  test("refuses more than it may hold, and leaves out what can be left out", async () => {
    const waiting: (() => void)[] = [];
    const slow = new Writable({
      write: (_chunk, _encoding, done) => void waiting.push(done),
    });
    const writer = new LineWriter(slow, 100);
    const first = writer.write("x".repeat(79));
    expect(writer.pendingBytes).toBe(80);
    expect(writer.offer("progress")).toBe(false);
    await expect(writer.write("y".repeat(40))).rejects.toMatchObject({
      code: "limit-exceeded",
    });
    waiting.shift()?.();
    await first;
    expect(writer.pendingBytes).toBe(0);
    expect(writer.offer("progress")).toBe(true);
  });

  test("fails a write to a pipe that broke", async () => {
    const broken = new Writable({
      write: (_chunk, _encoding, done) => done(new Error("EPIPE")),
    });
    const writer = new LineWriter(broken, 100);
    await expect(writer.write("a")).rejects.toMatchObject({
      code: "unavailable",
    });
    await expect(writer.write("b")).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});
