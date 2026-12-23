import { describe, expect, it } from "vitest";
import { messageOf, toGauntletError } from "../../src/base/index.ts";

describe("toGauntletError", () => {
  it("tells an abort, a timeout, and a bug apart", () => {
    expect(toGauntletError(new DOMException("x", "AbortError"))).toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(
      toGauntletError(new DOMException("x", "TimeoutError")),
    ).toMatchObject({
      code: "timeout",
      retryable: true,
    });
    expect(toGauntletError(new TypeError("x")).code).toBe("internal");
  });

  it("describes anything that can be thrown", () => {
    const thrown = [
      Object.create(null),
      Symbol("s"),
      undefined,
      "",
      {
        toString() {
          throw new Error("no");
        },
      },
    ];
    for (const value of thrown) {
      expect(messageOf(value).length).toBeGreaterThan(0);
      expect(toGauntletError(value).code).toBe("internal");
    }
  });
});
