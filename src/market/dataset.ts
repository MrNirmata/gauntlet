import path from "node:path";
import { GauntletError, messageOf } from "../base/errors.ts";
import { type Fixed, fixed, formatFixed } from "../base/fixed.ts";
import { isRecord, parseJson, sha256 } from "../base/json.ts";
import { type Column, decodeTable, encodeTable } from "./columnar.ts";
import { type FileOps, nodeFiles } from "./files.ts";
import { isoTime } from "./interval.ts";
import {
  type Conflict,
  checkSorted,
  mergeCandles,
  mergeFunding,
  mergeTrades,
  type StoredCandles,
  type StoredFunding,
  type StoredTrades,
} from "./series.ts";
import type { DatasetManifest, Instrument, Side } from "./types.ts";

export const MANIFEST = "manifest.json";
const FORMAT = 1;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_FILE_BYTES = 512 * 1024 * 1024;

// How the data was made, for data that nobody traded. A manifest without this
// field is of real data.
export type SyntheticOrigin = {
  readonly generator: string;
  readonly seed: number;
  readonly params: Readonly<Record<string, number>>;
  // What a study of the data should find.
  readonly truth: Readonly<Record<string, number>>;
};

export type MarketManifest = DatasetManifest & {
  readonly format: typeof FORMAT;
  readonly instruments: readonly ManifestInstrument[];
  readonly synthetic?: SyntheticOrigin;
};

type ManifestInstrument = Omit<Instrument, "minNotional"> & {
  readonly minNotional: string;
};

export type DatasetInput = {
  readonly name: string;
  readonly source: string;
  readonly intervalMs: number;
  // Data is known up to here. A candle that ends later is refused.
  readonly asOf: number;
  readonly candles: readonly StoredCandles[];
  readonly funding?: readonly StoredFunding[];
  readonly trades?: readonly StoredTrades[];
  readonly instruments?: readonly Instrument[];
  readonly fetchedAt?: number;
  readonly synthetic?: SyntheticOrigin;
};

// Fits where research asks for MarketData.
export type Dataset = {
  readonly candles: ReadonlyMap<string, StoredCandles>;
  readonly funding: ReadonlyMap<string, StoredFunding>;
  readonly trades: ReadonlyMap<string, StoredTrades>;
  readonly instruments: ReadonlyMap<string, Instrument>;
  readonly manifest: MarketManifest;
};

type Kind = "candles" | "funding" | "trades";
type Encoded = {
  readonly dataset: Dataset;
  readonly files: Map<string, Buffer>;
};

// kind, symbol, and the first twelve digits of the digest. The digest in the
// name is what makes an update atomic: new content never replaces a file that
// the manifest on disk still names.
const FILE_NAME =
  /^(candles|funding|trades)-([A-Za-z0-9_%.-]+)-([0-9a-f]{12})\.bin$/;
const LEFTOVER =
  /^(?:manifest\.json|(?:candles|funding|trades)-[A-Za-z0-9_%.-]+-[0-9a-f]{12}\.bin)\.tmp$/;

export function buildDataset(input: DatasetInput): Dataset {
  return encodeDataset(input).dataset;
}

function encodeDataset(input: DatasetInput): Encoded {
  const { intervalMs } = input;
  if (input.name.length === 0 || input.source.length === 0) {
    throw invalid("a dataset needs a name and a source");
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
    throw invalid(`an interval of ${intervalMs}ms makes no sense`);
  }
  const files = new Map<string, Buffer>();
  const names: Record<string, string> = {};
  let rows = 0;
  const store = (
    kind: Kind,
    symbol: string,
    length: number,
    meta: Record<string, string | number>,
    columns: Map<string, Column>,
  ): void => {
    const bytes = encodeTable({
      meta: { kind, symbol, ...meta },
      rows: length,
      columns,
    });
    const digest = sha256(bytes);
    const file = `${kind}-${fileSymbol(symbol)}-${digest.slice(0, 12)}.bin`;
    files.set(file, bytes);
    names[file] = digest;
    rows += length;
  };
  const candles = bySymbol(input.candles, "candles");
  const funding = bySymbol(input.funding ?? [], "funding");
  const trades = bySymbol(input.trades ?? [], "trades");
  for (const [symbol, series] of candles) {
    if (series.intervalMs !== intervalMs) {
      throw invalid(`${symbol} has candles of ${series.intervalMs}ms`);
    }
    checkSorted(symbol, series.t, true);
    const last = series.t[series.length - 1];
    if (last !== undefined && last + intervalMs > input.asOf) {
      throw invalid(
        `${symbol}: the candle at ${isoTime(last)} had not closed at ${isoTime(input.asOf)}`,
      );
    }
    store(
      "candles",
      symbol,
      series.length,
      { intervalMs },
      candleColumns(series),
    );
  }
  for (const [symbol, series] of funding) {
    checkSorted(symbol, series.t, true);
    store("funding", symbol, series.length, {}, fundingColumns(series));
  }
  for (const [symbol, series] of trades) {
    checkSorted(symbol, series.t, false);
    store("trades", symbol, series.length, {}, tradeColumns(series));
  }
  const instruments = bySymbol(input.instruments ?? [], "instruments");
  const symbols = [
    ...new Set([...candles.keys(), ...funding.keys(), ...trades.keys()]),
  ];
  checkFileNames(symbols);
  const manifest: MarketManifest = {
    format: FORMAT,
    name: input.name,
    source: input.source,
    symbols,
    intervalMs,
    ...extent(candles, funding, trades, intervalMs),
    rows,
    ...(input.fetchedAt === undefined ? {} : { fetchedAt: input.fetchedAt }),
    ...(input.synthetic === undefined ? {} : { synthetic: input.synthetic }),
    instruments: [...instruments.values()].map((instrument) => ({
      ...instrument,
      minNotional: formatFixed(instrument.minNotional),
    })),
    files: names,
  };
  return {
    files,
    dataset: { candles, funding, trades, instruments, manifest },
  };
}

function bySymbol<T extends { readonly symbol: string }>(
  items: readonly T[],
  what: string,
): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items) {
    if (map.has(item.symbol)) throw invalid(`${what}: ${item.symbol} is twice`);
    map.set(item.symbol, item);
  }
  return map;
}

// Percent, for what a file name cannot hold everywhere: # / : and the like.
function fileSymbol(symbol: string): string {
  const name = encodeURIComponent(symbol).replace(/[!'()*~]/g, (char) => {
    return `%${char.charCodeAt(0).toString(16)}`;
  });
  if (name.length === 0 || name.length > 96) {
    throw invalid("a symbol is 1 to 96 characters in a file name");
  }
  return name;
}

// kPEPE and KPEPE are two symbols. On a Mac they are one file name, but the
// digest in it differs, so only the encoding has to be checked here.
function checkFileNames(symbols: readonly string[]): void {
  for (const symbol of symbols) {
    if (!FILE_NAME.test(`candles-${fileSymbol(symbol)}-000000000000.bin`)) {
      throw invalid(`${symbol} does not make a file name`);
    }
  }
}

function extent(
  candles: ReadonlyMap<string, StoredCandles>,
  funding: ReadonlyMap<string, StoredFunding>,
  trades: ReadonlyMap<string, StoredTrades>,
  intervalMs: number,
): { from: number; to: number } {
  // The candles set the window. Funding and trades set it when there are none.
  const sets = [...candles.values()].some((series) => series.length > 0)
    ? [...candles.values()].map(({ t }) => ({ t, span: intervalMs }))
    : [...funding.values(), ...trades.values()].map(({ t }) => ({
        t,
        span: 1,
      }));
  let from = Number.POSITIVE_INFINITY;
  let to = Number.NEGATIVE_INFINITY;
  for (const { t, span } of sets) {
    if (t.length === 0) continue;
    from = Math.min(from, t[0] as number);
    to = Math.max(to, (t[t.length - 1] as number) + span);
  }
  if (from > to) throw invalid("a dataset needs at least one row");
  return { from, to };
}

function numbers(data: Float64Array): Column {
  return { type: "number", data };
}

function candleColumns(series: StoredCandles): Map<string, Column> {
  return new Map([
    ["t", numbers(series.t)],
    ["open", numbers(series.open)],
    ["high", numbers(series.high)],
    ["low", numbers(series.low)],
    ["close", numbers(series.close)],
    ["volume", numbers(series.volume)],
    ["trades", numbers(series.trades)],
  ]);
}

function fundingColumns(series: StoredFunding): Map<string, Column> {
  return new Map([
    ["t", numbers(series.t)],
    ["rate", numbers(series.rate)],
    ["premium", numbers(series.premium)],
  ]);
}

function tradeColumns(series: StoredTrades): Map<string, Column> {
  return new Map<string, Column>([
    ["t", numbers(series.t)],
    ["price", { type: "bigint", data: series.price }],
    ["size", { type: "bigint", data: series.size }],
    ["side", { type: "text", data: series.side }],
    ["id", { type: "text", data: series.id }],
  ]);
}

export type WriteOptions = { readonly files?: FileOps };

// The manifest is renamed into place last, and that rename is the moment the
// dataset changes. A crash before it leaves the old dataset whole, and a crash
// after it leaves files nobody names, which the next write removes.
export function writeDataset(
  dir: string,
  input: DatasetInput,
  options: WriteOptions = {},
): Dataset {
  const files = options.files ?? nodeFiles;
  files.mkdir(dir);
  refuseDataset(dir, options);
  return commit(dir, encodeDataset(input), undefined, files);
}

// Throws when there is a dataset already. writeDataset asks too. A caller that
// downloads for minutes first wants to know before that.
export function refuseDataset(dir: string, options: WriteOptions = {}): void {
  const files = options.files ?? nodeFiles;
  if (files.read(path.join(dir, MANIFEST), MAX_MANIFEST_BYTES)) {
    throw new GauntletError("conflict", `${dir} already holds a dataset`);
  }
}

export type MergeReport = {
  readonly symbol: string;
  readonly kind: Kind;
  readonly added: number;
  readonly identical: number;
  readonly conflicts: readonly Conflict[];
};

// Adds rows to a dataset on disk. A row that is there already and differs from
// the new one stays as it is and is in the report: a closed candle does not
// change, so one of the two fetches was wrong, and which one is not for this
// function to say. One writer at a time: a second one is noticed when it
// commits first, and not in the instant between that check and the rename.
export function mergeDataset(
  dir: string,
  input: DatasetInput,
  options: WriteOptions = {},
): { readonly dataset: Dataset; readonly report: readonly MergeReport[] } {
  const files = options.files ?? nodeFiles;
  const before = readManifestBytes(dir, files);
  const stored = loadDataset(dir, options);
  const { manifest } = stored;
  if (manifest.synthetic || input.synthetic) {
    throw new GauntletError(
      "conflict",
      "synthetic data does not merge with anything",
    );
  }
  if (manifest.source !== input.source) {
    throw new GauntletError(
      "conflict",
      `${dir} came from ${manifest.source}, not ${input.source}`,
    );
  }
  if (manifest.intervalMs !== input.intervalMs) {
    throw new GauntletError(
      "conflict",
      `${dir} holds candles of ${manifest.intervalMs}ms, not ${input.intervalMs}ms`,
    );
  }
  // Checked on its own first. A candle that is still open must not get in by
  // agreeing with nothing.
  encodeDataset(input);
  const report: MergeReport[] = [];
  const join = <T extends { readonly symbol: string; readonly length: number }>(
    kind: Kind,
    mine: ReadonlyMap<string, T>,
    theirs: readonly T[],
    merge: (
      stored: T,
      incoming: T,
    ) => {
      series: T;
      added: number;
      identical: number;
      conflicts: readonly Conflict[];
    },
  ): T[] => {
    const joined = new Map(mine);
    for (const incoming of theirs) {
      const { symbol } = incoming;
      const old = joined.get(symbol);
      if (old === undefined) {
        joined.set(symbol, incoming);
        const added = incoming.length;
        report.push({ symbol, kind, added, identical: 0, conflicts: [] });
        continue;
      }
      const { series, ...counts } = merge(old, incoming);
      joined.set(symbol, series);
      report.push({ symbol, kind, ...counts });
    }
    return [...joined.values()];
  };
  const instruments = new Map(stored.instruments);
  for (const instrument of input.instruments ?? []) {
    instruments.set(instrument.symbol, instrument);
  }
  const encoded = encodeDataset({
    ...input,
    name: manifest.name,
    // What is stored was closed when it was stored.
    asOf: Math.max(input.asOf, manifest.to),
    candles: join("candles", stored.candles, input.candles, mergeCandles),
    funding: join("funding", stored.funding, input.funding ?? [], mergeFunding),
    trades: join("trades", stored.trades, input.trades ?? [], mergeTrades),
    instruments: [...instruments.values()],
  });
  return { dataset: commit(dir, encoded, before, files), report };
}

function readManifestBytes(dir: string, files: FileOps): Uint8Array {
  const bytes = files.read(path.join(dir, MANIFEST), MAX_MANIFEST_BYTES);
  if (bytes === undefined) {
    throw new GauntletError("not-found", `${dir} has no ${MANIFEST}`);
  }
  return bytes;
}

function commit(
  dir: string,
  encoded: Encoded,
  before: Uint8Array | undefined,
  files: FileOps,
): Dataset {
  const { manifest } = encoded.dataset;
  const put = (name: string, bytes: Uint8Array): void => {
    const target = path.join(dir, name);
    files.write(`${target}.tmp`, bytes);
    files.rename(`${target}.tmp`, target);
  };
  for (const [name, bytes] of encoded.files) put(name, bytes);
  // The names have to be on disk before a manifest that uses them is.
  files.syncDir(dir);
  const now = files.read(path.join(dir, MANIFEST), MAX_MANIFEST_BYTES);
  const same =
    before === undefined
      ? now === undefined
      : now !== undefined && Buffer.compare(before, now) === 0;
  if (!same) {
    throw new GauntletError(
      "conflict",
      `${dir} was changed by someone else in the meantime`,
    );
  }
  put(MANIFEST, Buffer.from(manifestText(manifest)));
  files.syncDir(dir);
  for (const name of files.list(dir)) {
    const stale = FILE_NAME.test(name) && !Object.hasOwn(manifest.files, name);
    if (stale || LEFTOVER.test(name)) files.remove(path.join(dir, name));
  }
  return encoded.dataset;
}

function manifestText(manifest: MarketManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

// Reads and checks everything: the digest of each file, the checksum of each
// block, and that the manifest says what the files say. Files that are there
// and not in the manifest are not looked at.
export function loadDataset(dir: string, options: WriteOptions = {}): Dataset {
  const files = options.files ?? nodeFiles;
  const manifest = decodeManifest(readManifestBytes(dir, files));
  const candles: StoredCandles[] = [];
  const funding: StoredFunding[] = [];
  const trades: StoredTrades[] = [];
  let rows = 0;
  for (const [name, digest] of Object.entries(manifest.files)) {
    const bytes = files.read(path.join(dir, name), MAX_FILE_BYTES);
    if (bytes === undefined) throw corrupt(`${name} is missing`);
    if (sha256(bytes) !== digest) {
      throw corrupt(`${name} does not match its digest in the manifest`);
    }
    try {
      const table = decodeTable(bytes);
      rows += table.rows;
      const { kind, symbol } = table.meta;
      if (typeof symbol !== "string") throw corrupt("no symbol");
      const expected = `${String(kind)}-${fileSymbol(symbol)}-`;
      if (!name.startsWith(expected)) throw corrupt("another series inside");
      const columns = new ColumnReader(table.columns);
      const shape = { symbol, length: table.rows };
      if (kind === "candles") {
        if (table.meta.intervalMs !== manifest.intervalMs) {
          throw corrupt("another interval than the manifest");
        }
        candles.push({
          ...shape,
          intervalMs: manifest.intervalMs,
          t: columns.numbers("t"),
          open: columns.numbers("open"),
          high: columns.numbers("high"),
          low: columns.numbers("low"),
          close: columns.numbers("close"),
          volume: columns.numbers("volume"),
          trades: columns.numbers("trades"),
        });
      } else if (kind === "funding") {
        funding.push({
          ...shape,
          t: columns.numbers("t"),
          rate: columns.numbers("rate"),
          premium: columns.numbers("premium"),
        });
      } else {
        trades.push({
          ...shape,
          t: columns.numbers("t"),
          price: columns.fixed("price"),
          size: columns.fixed("size"),
          side: columns.text("side").map(readSide),
          id: columns.text("id"),
        });
      }
    } catch (error) {
      throw new GauntletError("corrupt", `${name}: ${messageOf(error)}`, {
        cause: error,
      });
    }
  }
  const dataset: Dataset = {
    candles: bySymbol(candles, "candles"),
    funding: bySymbol(funding, "funding"),
    trades: bySymbol(trades, "trades"),
    instruments: new Map(
      manifest.instruments.map((item) => [
        item.symbol,
        { ...item, minNotional: fixed(item.minNotional) },
      ]),
    ),
    manifest,
  };
  crossCheck(dataset, rows);
  return dataset;
}

function crossCheck(dataset: Dataset, rows: number): void {
  const { manifest, candles, funding, trades } = dataset;
  if (rows !== manifest.rows) {
    throw corrupt(`the files hold ${rows} rows, not ${manifest.rows}`);
  }
  for (const [symbol, { t }] of candles) checkSorted(symbol, t, true);
  for (const [symbol, { t }] of funding) checkSorted(symbol, t, true);
  for (const [symbol, { t }] of trades) checkSorted(symbol, t, false);
  const { from, to } = extent(candles, funding, trades, manifest.intervalMs);
  if (from !== manifest.from || to !== manifest.to) {
    throw corrupt("the manifest gives another time range than the files");
  }
  const held = new Set([
    ...candles.keys(),
    ...funding.keys(),
    ...trades.keys(),
  ]);
  const named = new Set(manifest.symbols);
  if (held.size !== named.size || [...held].some((item) => !named.has(item))) {
    throw corrupt("the manifest names other symbols than the files");
  }
}

class ColumnReader {
  readonly #columns: ReadonlyMap<string, Column>;

  constructor(columns: ReadonlyMap<string, Column>) {
    this.#columns = columns;
  }

  numbers(name: string): Float64Array {
    const column = this.#columns.get(name);
    if (column?.type !== "number") throw corrupt(`no column ${name}`);
    return column.data;
  }

  fixed(name: string): readonly Fixed[] {
    const column = this.#columns.get(name);
    if (column?.type !== "bigint") throw corrupt(`no column ${name}`);
    return column.data as readonly Fixed[];
  }

  text(name: string): readonly string[] {
    const column = this.#columns.get(name);
    if (column?.type !== "text") throw corrupt(`no column ${name}`);
    return column.data;
  }
}

function readSide(value: string): Side {
  if (value !== "buy" && value !== "sell") throw corrupt("a side is unknown");
  return value;
}

function decodeManifest(bytes: Uint8Array): MarketManifest {
  let value: unknown;
  try {
    value = parseJson(Buffer.from(bytes).toString("utf8"));
  } catch (error) {
    throw new GauntletError("corrupt", `${MANIFEST}: ${messageOf(error)}`, {
      cause: error,
    });
  }
  const row = object(value, "it");
  if (row.format !== FORMAT) throw badManifest("format", "1");
  const files: Record<string, string> = {};
  for (const [name, digest] of Object.entries(object(row.files, "files"))) {
    // A name with a slash in it would read outside the directory.
    const match = FILE_NAME.exec(name);
    if (
      match === null ||
      typeof digest !== "string" ||
      !/^[0-9a-f]{64}$/.test(digest) ||
      !digest.startsWith(match[3] as string)
    ) {
      throw badManifest("files", "a list of file names with their digests");
    }
    files[name] = digest;
  }
  const { fetchedAt, synthetic } = row;
  return {
    format: FORMAT,
    name: text(row.name, "name"),
    source: text(row.source, "source"),
    symbols: list(row.symbols, "symbols").map((item) => text(item, "symbols")),
    intervalMs: integer(row.intervalMs, "intervalMs", 1),
    from: integer(row.from, "from", 0),
    to: integer(row.to, "to", 0),
    rows: integer(row.rows, "rows", 0),
    ...(fetchedAt === undefined
      ? {}
      : { fetchedAt: integer(fetchedAt, "fetchedAt", 0) }),
    ...(synthetic === undefined ? {} : { synthetic: decodeOrigin(synthetic) }),
    instruments: list(row.instruments, "instruments").map(decodeInstrument),
    files,
  };
}

function decodeOrigin(value: unknown): SyntheticOrigin {
  const row = object(value, "synthetic");
  return {
    generator: text(row.generator, "synthetic.generator"),
    seed: integer(row.seed, "synthetic.seed", 0),
    params: numberRecord(row.params, "synthetic.params"),
    truth: numberRecord(row.truth, "synthetic.truth"),
  };
}

function decodeInstrument(value: unknown): ManifestInstrument {
  const row = object(value, "instruments");
  if (row.kind !== "perp") throw badManifest("instruments.kind", "perp");
  const minNotional = text(row.minNotional, "instruments.minNotional");
  try {
    fixed(minNotional);
  } catch {
    throw badManifest("instruments.minNotional", "a decimal");
  }
  return {
    symbol: text(row.symbol, "instruments.symbol"),
    kind: "perp",
    sizeDecimals: integer(row.sizeDecimals, "instruments.sizeDecimals", 0),
    maxLeverage: integer(row.maxLeverage, "instruments.maxLeverage", 1),
    fundingIntervalMs: integer(
      row.fundingIntervalMs,
      "instruments.fundingIntervalMs",
      1,
    ),
    minNotional,
  };
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) throw badManifest(field, "an object");
  return value;
}

function list(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) throw badManifest(field, "a list");
  return value;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw badManifest(field, "text");
  }
  return value;
}

function integer(value: unknown, field: string, least: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < least) {
    throw badManifest(field, `an integer of ${least} or more`);
  }
  return value as number;
}

function numberRecord(value: unknown, field: string): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [key, item] of Object.entries(object(value, field))) {
    if (typeof item !== "number") throw badManifest(field, "all numbers");
    result[key] = item;
  }
  return result;
}

function badManifest(field: string, wanted: string): GauntletError {
  return corrupt(`${MANIFEST}: ${field} is not ${wanted}`);
}

function corrupt(message: string): GauntletError {
  return new GauntletError("corrupt", message);
}

function invalid(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}
