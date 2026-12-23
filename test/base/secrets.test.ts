import { describe, expect, it } from "vitest";
import { scrubbedPrefix } from "../../src/base/secrets.ts";

const LIMIT = 4096;

describe("the start of a long text", () => {
  // Every redaction makes the text shorter, so what was at the edge of the
  // part that is read moves towards the part that is returned.
  it("never holds part of a secret, wherever the cut falls", () => {
    const filler = `sk-${"a".repeat(200)} `;
    for (let shift = 0; shift < 80; shift += 1) {
      const lead = filler.repeat(60).slice(0, 10_240 - 40 + shift);
      const text = `${lead} https://me:hunter2hunter2hunter2@example.com/ ${"x".repeat(9000)}`;
      expect(scrubbedPrefix(text, LIMIT).text, `shift ${shift}`).not.toMatch(
        /hunter|me:/,
      );
    }
  });

  it("is the whole text when that fits, and says when it is not", () => {
    expect(scrubbedPrefix("plain", LIMIT)).toEqual({
      text: "plain",
      whole: true,
    });
    expect(scrubbedPrefix("y".repeat(LIMIT + 1), LIMIT)).toEqual({
      text: "y".repeat(LIMIT),
      whole: false,
    });
    expect(scrubbedPrefix("y".repeat(50_000), LIMIT)).toEqual({
      text: "y".repeat(LIMIT),
      whole: false,
    });
  });
});
