import { describe, expect, it } from "vitest";
import { formatFixed } from "../../src/base/fixed.ts";
import { decodeBook } from "../../src/market/decode.ts";

const book = (px: string, sz: string) =>
  decodeBook(
    { coin: "STRK", time: 1, levels: [[{ px, sz, n: 1 }], []] },
    "STRK",
  );

describe("a level of the book", () => {
  // As it came over the socket on 23 December 2026.
  it.each([
    ["1648516.1000000001", "1648516.1"],
    ["0.0999999999999", "0.09999999"],
    ["12.12345678", "12.12345678"],
    ["250000", "250000"],
  ])("with the size %s has %s, and never more than was sent", (sent, kept) => {
    const size = book("0.0341", sent).bids[0]?.size;
    expect(size === undefined ? "" : formatFixed(size)).toBe(kept);
  });

  it.each([
    ["0.034100000001", "1"],
    ["0.0341", "0.000000001"],
    ["0.0341", "1e3"],
    ["0.0341", "-1.0000000001"],
    ["0.0341", "NaN"],
  ])("with the price %s and the size %s is refused", (px, sz) => {
    expect(() => book(px, sz)).toThrow(/bids\[0\]/);
  });
});
