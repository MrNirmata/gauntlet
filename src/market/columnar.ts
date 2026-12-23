import { crc32 } from "node:zlib";
import { GauntletError } from "../base/errors.ts";
import { canonicalJson, isRecord, parseJson } from "../base/json.ts";

// One table in one file, little endian:
//
//   8   magic "GNTLTCOL"
//   u32 length of the header
//   u32 CRC-32 of the header
//   ..  header: canonical JSON, {version, meta, rows, blockRows, columns}
//   then for each run of blockRows rows, for each column, a block:
//   u32 length of the payload
//   u32 CRC-32 of the ten bytes that follow and the payload
//   u32 number of the run
//   u32 rows in the block
//   u8  encoding
//   u8  decimals, 0 to 12
//   ..  payload
//
// A column is numbers or strings. Numbers that are short decimals are written
// as scaled integers in variable-length form, and only when they read back as
// the same bits. There is no general compression on top: its output differs
// between zlib versions, and then the same rows would not have the same
// digest on two machines.

export type Column =
  | { readonly type: "number"; readonly data: Float64Array }
  | { readonly type: "text"; readonly data: readonly string[] }
  | { readonly type: "bigint"; readonly data: readonly bigint[] };
type ColumnType = Column["type"];

export type Table = {
  readonly meta: Readonly<Record<string, string | number>>;
  readonly rows: number;
  readonly columns: ReadonlyMap<string, Column>;
};

const MAGIC = Buffer.from("GNTLTCOL", "latin1");
const VERSION = 1;
const BLOCK_ROWS = 4096;
const BLOCK_HEADER = 18;
const MAX_HEADER = 64 * 1024;
const MAX_DECIMALS = 12;
// A second difference of numbers this size still fits a double exactly.
const MAX_SCALED = 2 ** 51;
const MAX_VARINT = 19;
const MAX_BIG = 1n << 128n;

const ENCODING = {
  raw: 0,
  plain: 1,
  delta: 2,
  deltaOfDelta: 3,
  text: 4,
  bigint: 5,
} as const;

export function encodeTable(table: Table): Buffer {
  const columns = [...table.columns].map(([name, { type, data }]) => {
    if (data.length !== table.rows) {
      throw new GauntletError(
        "invalid-argument",
        `column ${name} has ${data.length} rows, not ${table.rows}`,
      );
    }
    return { name, type };
  });
  const header = Buffer.from(
    canonicalJson({
      version: VERSION,
      meta: table.meta,
      rows: table.rows,
      blockRows: BLOCK_ROWS,
      columns,
    }),
  );
  if (header.length > MAX_HEADER) {
    throw new GauntletError("limit-exceeded", "the file header is too large");
  }
  const start = Buffer.alloc(MAGIC.length + 8);
  MAGIC.copy(start);
  start.writeUInt32LE(header.length, 8);
  start.writeUInt32LE(crc32(header), 12);
  const parts: Buffer[] = [start, header];
  for (let run = 0; run * BLOCK_ROWS < table.rows; run += 1) {
    const from = run * BLOCK_ROWS;
    const to = Math.min(table.rows, from + BLOCK_ROWS);
    for (const column of table.columns.values()) {
      const { encoding, decimals, payload } = encodeBlock(column, from, to);
      const head = Buffer.alloc(BLOCK_HEADER);
      head.writeUInt32LE(payload.length, 0);
      head.writeUInt32LE(run, 8);
      head.writeUInt32LE(to - from, 12);
      head.writeUInt8(encoding, 16);
      head.writeUInt8(decimals, 17);
      head.writeUInt32LE(crc32(payload, crc32(head.subarray(8))), 4);
      parts.push(head, payload);
    }
  }
  return Buffer.concat(parts);
}

export function decodeTable(bytes: Uint8Array): Table {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (file.length < 16 || !file.subarray(0, 8).equals(MAGIC)) {
    throw corrupt("not a column file");
  }
  const headerLength = file.readUInt32LE(8);
  if (headerLength > MAX_HEADER || 16 + headerLength > file.length) {
    throw corrupt("the header is cut off");
  }
  const headerBytes = file.subarray(16, 16 + headerLength);
  if (crc32(headerBytes) !== file.readUInt32LE(12)) {
    throw corrupt("the header does not match its checksum");
  }
  const { meta, rows, blockRows, columns } = readHeader(headerBytes);
  // Each row takes a byte or more in each column, so a header that claims
  // more rows than that is refused before anything is allocated for them.
  if (rows * columns.length > file.length) {
    throw corrupt("the file is too short for its rows");
  }
  const decoded = new Map<string, WritableColumn>(
    columns.map(({ name, type }) => [name, emptyColumn(type, rows)]),
  );
  let at = 16 + headerLength;
  for (let run = 0; run * blockRows < rows; run += 1) {
    const from = run * blockRows;
    const count = Math.min(rows - from, blockRows);
    for (const [name, column] of decoded) {
      const where = `block ${run} of column ${name}`;
      if (at + BLOCK_HEADER > file.length) throw corrupt(`${where} is missing`);
      const head = file.subarray(at, at + BLOCK_HEADER);
      const end = at + BLOCK_HEADER + head.readUInt32LE(0);
      if (end > file.length) throw corrupt(`${where} is cut off`);
      const payload = file.subarray(at + BLOCK_HEADER, end);
      if (crc32(payload, crc32(head.subarray(8))) !== head.readUInt32LE(4)) {
        throw corrupt(`${where} does not match its checksum`);
      }
      if (head.readUInt32LE(8) !== run || head.readUInt32LE(12) !== count) {
        throw corrupt(`${where} is out of place`);
      }
      const reader = new BlockReader(payload, where);
      decodeBlock(reader, column, {
        encoding: head.readUInt8(16),
        decimals: head.readUInt8(17),
        from,
        to: from + count,
      });
      if (!reader.done) throw corrupt(`${where} has bytes left over`);
      at = end;
    }
  }
  if (at !== file.length) throw corrupt("the file has bytes left over");
  return { meta, rows, columns: decoded };
}

type WritableColumn =
  | { readonly type: "number"; readonly data: Float64Array }
  | { readonly type: "text"; readonly data: string[] }
  | { readonly type: "bigint"; readonly data: bigint[] };

function emptyColumn(type: ColumnType, rows: number): WritableColumn {
  switch (type) {
    case "number":
      return { type, data: new Float64Array(rows) };
    case "text":
      return { type, data: new Array<string>(rows) };
    case "bigint":
      return { type, data: new Array<bigint>(rows) };
  }
}

type Header = {
  readonly meta: Record<string, string | number>;
  readonly rows: number;
  readonly blockRows: number;
  readonly columns: readonly { name: string; type: ColumnType }[];
};

function readHeader(bytes: Buffer): Header {
  let header: unknown;
  try {
    header = parseJson(bytes.toString("utf8"));
  } catch (error) {
    throw new GauntletError("corrupt", "the header is not JSON", {
      cause: error,
    });
  }
  if (!isRecord(header) || !isRecord(header.meta)) {
    throw corrupt("the header is incomplete");
  }
  if (header.version !== VERSION) {
    throw corrupt(`version ${String(header.version)} is not known`);
  }
  const meta: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(header.meta)) {
    if (typeof value !== "string" && typeof value !== "number") {
      throw corrupt(`the header's ${key} is not text or a number`);
    }
    meta[key] = value;
  }
  const { rows, blockRows } = header;
  if (!Number.isSafeInteger(rows) || (rows as number) < 0) {
    throw corrupt("the header has no row count");
  }
  if (!Number.isSafeInteger(blockRows) || (blockRows as number) < 1) {
    throw corrupt("the header has no block size");
  }
  if (!Array.isArray(header.columns) || header.columns.length === 0) {
    throw corrupt("the header names no columns");
  }
  const columns = header.columns.map((item: unknown) => {
    if (!isRecord(item) || typeof item.name !== "string") {
      throw corrupt("the header has a column without a name");
    }
    const { name, type } = item;
    if (type !== "number" && type !== "text" && type !== "bigint") {
      throw corrupt(`column ${name} has no known type`);
    }
    return { name, type: type as ColumnType };
  });
  if (new Set(columns.map(({ name }) => name)).size !== columns.length) {
    throw corrupt("the header names a column twice");
  }
  return {
    meta,
    rows: rows as number,
    blockRows: blockRows as number,
    columns,
  };
}

type EncodedBlock = {
  readonly encoding: number;
  readonly decimals: number;
  readonly payload: Buffer;
};

function encodeBlock(column: Column, from: number, to: number): EncodedBlock {
  switch (column.type) {
    case "number":
      return encodeNumbers(column.data.subarray(from, to));
    case "bigint":
      return encodeBigints(column.data.slice(from, to));
    case "text": {
      const writer = new BlockWriter();
      for (const text of column.data.slice(from, to)) writer.text(text);
      return { encoding: ENCODING.text, decimals: 0, payload: writer.finish() };
    }
  }
}

// Fixed values are multiples of a power of ten far above their unit, so the
// zeros they share are taken off first. Here decimals counts those zeros.
function encodeBigints(values: readonly bigint[]): EncodedBlock {
  let decimals = 0;
  let unit = 1n;
  while (
    decimals < MAX_DECIMALS &&
    values.every((value) => value % (unit * 10n) === 0n)
  ) {
    decimals += 1;
    unit *= 10n;
  }
  const writer = new BlockWriter();
  let previous = 0n;
  for (const value of values) {
    writer.big(value / unit - previous);
    previous = value / unit;
  }
  return { encoding: ENCODING.bigint, decimals, payload: writer.finish() };
}

function encodeNumbers(values: Float64Array): EncodedBlock {
  for (let decimals = 0; decimals <= MAX_DECIMALS; decimals += 1) {
    const scaled = scale(values, decimals);
    if (scaled === undefined) continue;
    let best: EncodedBlock | undefined;
    for (const encoding of [
      ENCODING.plain,
      ENCODING.delta,
      ENCODING.deltaOfDelta,
    ]) {
      const writer = new BlockWriter();
      let previous = 0;
      let step = 0;
      for (const value of scaled) {
        const delta = value - previous;
        if (encoding === ENCODING.plain) writer.integer(value);
        else if (encoding === ENCODING.delta) writer.integer(delta);
        else writer.integer(delta - step);
        previous = value;
        step = delta;
      }
      const payload = writer.finish();
      if (best === undefined || payload.length < best.payload.length) {
        best = { encoding, decimals, payload };
      }
    }
    return best as EncodedBlock;
  }
  const payload = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => {
    payload.writeDoubleLE(value, index * 8);
  });
  return { encoding: ENCODING.raw, decimals: 0, payload };
}

// Undefined when a value does not come back as the same bits, which covers
// NaN, infinities, and negative zero.
function scale(
  values: Float64Array,
  decimals: number,
): Float64Array | undefined {
  const factor = 10 ** decimals;
  const scaled = new Float64Array(values.length);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index] as number;
    const whole = Math.round(value * factor);
    if (Math.abs(whole) > MAX_SCALED || Object.is(value, -0)) return undefined;
    if (whole / factor !== value) return undefined;
    scaled[index] = whole;
  }
  return scaled;
}

function decodeBlock(
  reader: BlockReader,
  column: WritableColumn,
  block: {
    readonly encoding: number;
    readonly decimals: number;
    readonly from: number;
    readonly to: number;
  },
): void {
  const { encoding, decimals, from, to } = block;
  const known =
    column.type === "number"
      ? encoding <= ENCODING.deltaOfDelta
      : encoding === ENCODING[column.type];
  if (!known || decimals > MAX_DECIMALS) {
    throw corrupt(`${reader.where} has an unknown encoding`);
  }
  if (column.type === "text") {
    for (let row = from; row < to; row += 1) column.data[row] = reader.text();
    return;
  }
  if (column.type === "bigint") {
    const unit = 10n ** BigInt(decimals);
    let value = 0n;
    for (let row = from; row < to; row += 1) {
      value += reader.big();
      column.data[row] = value * unit;
    }
    return;
  }
  if (encoding === ENCODING.raw) {
    for (let row = from; row < to; row += 1) column.data[row] = reader.double();
    return;
  }
  const factor = 10 ** decimals;
  let value = 0;
  let step = 0;
  for (let row = from; row < to; row += 1) {
    const read = reader.integer();
    if (encoding === ENCODING.plain) {
      value = read;
    } else {
      step = encoding === ENCODING.delta ? read : step + read;
      value += step;
    }
    column.data[row] = value / factor;
  }
}

function corrupt(message: string): GauntletError {
  return new GauntletError("corrupt", message);
}

// Seven bits to a byte, lowest first, the top bit set on all but the last. The
// first byte of a signed integer holds the sign in its lowest bit. The
// arithmetic on numbers is on doubles, because shifts stop at 32 bits.
class BlockWriter {
  #buffer = Buffer.alloc(BLOCK_ROWS);
  #length = 0;

  #room(bytes: number): void {
    if (this.#length + bytes <= this.#buffer.length) return;
    const larger = Buffer.alloc(
      Math.max(this.#buffer.length * 2, this.#length + bytes),
    );
    this.#buffer.copy(larger);
    this.#buffer = larger;
  }

  #unsigned(value: number): void {
    this.#room(MAX_VARINT);
    let rest = value;
    while (rest >= 128) {
      this.#buffer[this.#length++] = (rest % 128) + 128;
      rest = Math.floor(rest / 128);
    }
    this.#buffer[this.#length++] = rest;
  }

  integer(value: number): void {
    const size = Math.abs(value);
    const high = Math.floor(size / 64);
    this.#room(1);
    this.#buffer[this.#length++] =
      (size % 64) * 2 + (value < 0 ? 1 : 0) + (high > 0 ? 128 : 0);
    if (high > 0) this.#unsigned(high);
  }

  big(value: bigint): void {
    let rest = value < 0n ? -value * 2n + 1n : value * 2n;
    if (rest >= MAX_BIG) {
      throw new GauntletError("invalid-argument", `${value} is out of range`);
    }
    this.#room(MAX_VARINT);
    while (rest >= 128n) {
      this.#buffer[this.#length++] = Number(rest % 128n) + 128;
      rest /= 128n;
    }
    this.#buffer[this.#length++] = Number(rest);
  }

  text(value: string): void {
    const bytes = Buffer.from(value, "utf8");
    this.#unsigned(bytes.length);
    this.#room(bytes.length);
    bytes.copy(this.#buffer, this.#length);
    this.#length += bytes.length;
  }

  finish(): Buffer {
    return this.#buffer.subarray(0, this.#length);
  }
}

class BlockReader {
  readonly where: string;
  readonly #bytes: Buffer;
  #at = 0;

  constructor(bytes: Buffer, where: string) {
    this.#bytes = bytes;
    this.where = where;
  }

  get done(): boolean {
    return this.#at === this.#bytes.length;
  }

  #byte(): number {
    const byte = this.#bytes[this.#at];
    if (byte === undefined) throw corrupt(`${this.where} ends too early`);
    this.#at += 1;
    return byte;
  }

  #unsigned(): number {
    let value = 0;
    let unit = 1;
    for (;;) {
      const byte = this.#byte();
      value += (byte % 128) * unit;
      if (value > Number.MAX_SAFE_INTEGER || unit > Number.MAX_SAFE_INTEGER) {
        throw corrupt(`${this.where} has a number out of range`);
      }
      if (byte < 128) return value;
      unit *= 128;
    }
  }

  integer(): number {
    const first = this.#byte();
    const low = (first % 128) >> 1;
    const size = first < 128 ? low : low + this.#unsigned() * 64;
    return first % 2 === 1 ? -size : size;
  }

  big(): bigint {
    let value = 0n;
    let unit = 1n;
    for (;;) {
      const byte = this.#byte();
      value += BigInt(byte % 128) * unit;
      if (value >= MAX_BIG || unit >= MAX_BIG) {
        throw corrupt(`${this.where} has a number out of range`);
      }
      if (byte < 128) return value % 2n === 1n ? -(value / 2n) : value / 2n;
      unit *= 128n;
    }
  }

  double(): number {
    if (this.#at + 8 > this.#bytes.length) {
      throw corrupt(`${this.where} ends too early`);
    }
    this.#at += 8;
    return this.#bytes.readDoubleLE(this.#at - 8);
  }

  text(): string {
    const length = this.#unsigned();
    const end = this.#at + length;
    if (end > this.#bytes.length) throw corrupt(`${this.where} ends too early`);
    const text = this.#bytes.toString("utf8", this.#at, end);
    this.#at = end;
    return text;
  }
}
