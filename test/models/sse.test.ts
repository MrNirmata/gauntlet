import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/index.ts";
import { type SseEvent, SseParser } from "../../src/models/index.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

function parse(chunks: readonly Uint8Array[]): SseEvent[] {
  const parser = new SseParser();
  return chunks.flatMap((chunk) => parser.push(chunk));
}

// The algorithm of the standard on the whole text at once, with no thought
// for chunks.
function naive(input: Uint8Array): SseEvent[] {
  const text = new TextDecoder().decode(input);
  const lines = text.split(/\r\n|\r|\n/);
  lines.pop();
  const events: SseEvent[] = [];
  let data = "";
  let type = "";
  let lastEventId = "";
  for (const line of lines) {
    if (line === "") {
      if (data !== "") {
        events.push({
          type: type || "message",
          data: data.replace(/\n$/, ""),
          lastEventId,
        });
      }
      data = "";
      type = "";
      continue;
    }
    const match = /^([^:]*)(?:: ?([\s\S]*))?$/.exec(line);
    const value = match?.[2] ?? "";
    if (match?.[1] === "data") data += `${value}\n`;
    if (match?.[1] === "event") type = value;
    if (match?.[1] === "id" && !value.includes("\0")) lastEventId = value;
  }
  return events;
}

describe("SseParser", () => {
  it("reads the examples of the standard", () => {
    const read = (text: string) => parse([bytes(text)]).map((e) => e.data);
    expect(read("data: YHOO\ndata: +2\ndata: 10\n\n")).toEqual([
      "YHOO\n+2\n10",
    ]);
    // Only the first two blocks are events. The last has no blank line.
    expect(read("data\n\ndata\ndata\n\ndata:")).toEqual(["", "\n"]);
    expect(read("data:test\n\ndata: test\n\n")).toEqual(["test", "test"]);
    const events = parse([
      bytes(
        ": test stream\n\ndata: first event\nid: 1\n\ndata:second event\nid\n\ndata:  third event\n\n",
      ),
    ]);
    expect(events).toEqual([
      { type: "message", data: "first event", lastEventId: "1" },
      { type: "message", data: "second event", lastEventId: "" },
      { type: "message", data: " third event", lastEventId: "" },
    ]);
  });

  it("drops one byte order mark at the start and keeps a second", () => {
    expect(parse([bytes("\uFEFFdata: a\n\n")])).toHaveLength(1);
    expect(parse([bytes("\uFEFF\uFEFFdata: a\n\n")])).toHaveLength(0);
  });

  it("does not carry an event type over to the next event", () => {
    const events = parse([bytes("event: x\n\ndata: a\n\n")]);
    expect(events.map((event) => event.type)).toEqual(["message"]);
  });

  it("gives an event as soon as the CR of its blank line is there", () => {
    const parser = new SseParser();
    expect(parser.push(bytes("data: a\r\n\r"))).toHaveLength(1);
    expect(parser.push(bytes("\ndata: b\r\n\r\n"))).toHaveLength(1);
  });

  it("gives the same events for every way to cut the bytes", () => {
    const pieces = [
      "data",
      "event",
      "id",
      ":",
      ": ",
      " ",
      "\n",
      "\n\n",
      "\r",
      "\r\n",
      "\r\n\r\n",
      "é漢🙂",
      "\uFEFF",
      "x",
      "\0",
    ];
    for (let seed = 0; seed < 400; seed += 1) {
      const prng = new Prng(seed);
      let text = "";
      for (let n = prng.int(40); n > 0; n -= 1) text += prng.pick(pieces);
      const input = bytes(text);
      const expected = naive(input);
      const chunks: Uint8Array[] = [];
      for (let from = 0; from < input.length; ) {
        const to = from + prng.int(5);
        chunks.push(input.subarray(from, to));
        from = to;
      }
      const shown = `seed ${seed}: ${JSON.stringify(text)}`;
      expect(parse([input]), shown).toEqual(expected);
      expect(parse(chunks), shown).toEqual(expected);
    }
  });

  it("refuses an event over the limit, in one line or in many", () => {
    const refusal = expect.objectContaining({ code: "limit-exceeded" });
    const long = new SseParser(100);
    expect(() => {
      for (let n = 0; n < 101; n += 1) long.push(bytes("x"));
    }).toThrowError(refusal);
    const many = new SseParser(100);
    expect(() => many.push(bytes("data: 12345678\n".repeat(20)))).toThrowError(
      refusal,
    );
    const fine = new SseParser(100);
    const events = fine.push(bytes("data: 12345678\n\n".repeat(50)));
    expect(events).toHaveLength(50);
  });
});
