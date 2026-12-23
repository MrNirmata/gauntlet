import { describe, expect, it } from "vitest";
import { sha256 } from "../../src/base/json.ts";
import { Prng } from "../../src/base/prng.ts";
import {
  type Column,
  decodeTable,
  encodeTable,
  type Table,
} from "../../src/market/columnar.ts";

function oneColumn(column: Column): Table {
  return {
    meta: { kind: "test" },
    rows: column.data.length,
    columns: new Map([["x", column]]),
  };
}

function roundTrip(column: Column): Column {
  return decodeTable(encodeTable(oneColumn(column))).columns.get("x") as Column;
}

const SHAPES: Readonly<Record<string, (prng: Prng, row: number) => number>> = {
  "any 64 bits": (prng) => {
    const bits = new DataView(new ArrayBuffer(8));
    bits.setUint32(0, prng.uint32());
    bits.setUint32(4, prng.uint32());
    return bits.getFloat64(0);
  },
  "prices with a few decimals": (prng) => prng.int(1_000_000) / 1000,
  "signed rates": (prng) => (prng.int(2_000_000) - 1_000_000) / 1e10,
  "hourly times": (_, row) => 1_700_000_000_000 + row * 3_600_000,
  "integers up to 2^53": (prng) =>
    Math.floor(prng.next() * 2 ** 53) * (prng.chance(0.5) ? 1 : -1),
  "short decimals with odd ones between": (prng) =>
    prng.pick([
      1.5,
      0,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      5e-324,
      -2.25,
    ]),
};

describe("the column file", () => {
  it.each(Object.entries(SHAPES))("gives back the same bits: %s", (_, make) => {
    for (const rows of [0, 1, 2, 4095, 4096, 4097, 9000]) {
      const prng = new Prng(rows);
      const data = Float64Array.from({ length: rows }, (_, row) =>
        make(prng, row),
      );
      const back = roundTrip({ type: "number", data });
      expect(back.data.length).toBe(rows);
      const wrong = data.findIndex(
        (value, row) => !Object.is(value, back.data[row]),
      );
      expect(wrong, `${rows} rows, first wrong row`).toBe(-1);
    }
  });

  it("gives back text and big integers", () => {
    const text = ["", "a", "ß漢字🙂", "x".repeat(5000), "\u0000"];
    expect(roundTrip({ type: "text", data: text }).data).toEqual(text);
    const big = [0n, -1n, 1n, 2n ** 100n, -(2n ** 100n), 10n ** 20n, 5n];
    expect(roundTrip({ type: "bigint", data: big }).data).toEqual(big);
    const round = [500_000_000n, -1_000_000_000n, 0n];
    expect(roundTrip({ type: "bigint", data: round }).data).toEqual(round);
  });

  it("writes a grid of times in about a byte a row", () => {
    const data = Float64Array.from({ length: 4096 }, (_, i) => i * 3_600_000);
    const bytes = encodeTable(oneColumn({ type: "number", data }));
    expect(bytes.length).toBeLessThan(4096 + 300);
  });

  // A change to the format that keeps the version number makes files that are
  // on disk unreadable, or worse, readable as something else.
  it("still writes version 1 byte for byte", () => {
    const table: Table = {
      meta: { kind: "candles", symbol: "BTC", intervalMs: 3_600_000 },
      rows: 3,
      columns: new Map<string, Column>([
        [
          "t",
          { type: "number", data: Float64Array.of(0, 3_600_000, 7_200_000) },
        ],
        ["close", { type: "number", data: Float64Array.of(1.5, 1.25, 1 / 3) }],
        ["id", { type: "text", data: ["a", "b", "c"] }],
        ["size", { type: "bigint", data: [100n, -200n, 300n] }],
      ]),
    };
    expect(sha256(encodeTable(table))).toMatchInlineSnapshot(
      `"e90019918665aef32ac8ae1f3dd2afb47f4e354246ccd0a55a513d6dc2e8ddd3"`,
    );
  });

  const sample = encodeTable({
    meta: { kind: "test", symbol: "BTC" },
    rows: 40,
    columns: new Map<string, Column>([
      [
        "t",
        {
          type: "number",
          data: Float64Array.from({ length: 40 }, (_, i) => i),
        },
      ],
      [
        "p",
        {
          type: "number",
          data: Float64Array.from({ length: 40 }, (_, i) => Math.sqrt(i)),
        },
      ],
      [
        "s",
        { type: "text", data: Array.from({ length: 40 }, (_, i) => `id${i}`) },
      ],
    ]),
  });

  it("notices every byte that is flipped", () => {
    for (let at = 0; at < sample.length; at += 1) {
      const bytes = Buffer.from(sample);
      bytes[at] = (bytes[at] as number) ^ (1 << (at % 8));
      expect(() => decodeTable(bytes), `byte ${at}`).toThrowError(
        expect.objectContaining({ code: "corrupt" }),
      );
    }
  });

  it("notices every place where the file can be cut, and bytes added", () => {
    for (let length = 0; length < sample.length; length += 1) {
      expect(
        () => decodeTable(sample.subarray(0, length)),
        `cut to ${length}`,
      ).toThrowError(expect.objectContaining({ code: "corrupt" }));
    }
    expect(() =>
      decodeTable(Buffer.concat([sample, Buffer.from([0])])),
    ).toThrow("left over");
  });

  it("notices two blocks that changed places", () => {
    const rows = 4096 * 2;
    const data = Float64Array.from({ length: rows }, (_, i) => i % 3);
    const bytes = encodeTable(oneColumn({ type: "number", data }));
    const start = 16 + bytes.readUInt32LE(8);
    const size = 18 + bytes.readUInt32LE(start);
    const swapped = Buffer.concat([
      bytes.subarray(0, start),
      bytes.subarray(start + size),
      bytes.subarray(start, start + size),
    ]);
    expect(swapped.length).toBe(bytes.length);
    expect(() => decodeTable(swapped)).toThrow("out of place");
  });

  it("does not allocate for a row count that the file cannot hold", () => {
    const header = Buffer.from(
      `{"blockRows":4096,"columns":[{"name":"x","type":"number"}],"meta":{},"rows":${2 ** 50},"version":1}`,
    );
    const real = encodeTable({ ...oneColumn({ type: "text", data: [] }) });
    const start = Buffer.from(real.subarray(0, 16));
    start.writeUInt32LE(header.length, 8);
    start.writeUInt32LE(crc(header), 12);
    expect(() => decodeTable(Buffer.concat([start, header]))).toThrow(
      "too short",
    );
  });
});

// Written out here, so that the checksum in the file is known to be the common
// CRC-32 and not whatever the encoder calls by that name.
function crc(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    }
  }
  return (value ^ 0xffffffff) >>> 0;
}
