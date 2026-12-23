import { loadConfig } from "../base/config.ts";
import { type Decoder, decode, decoders } from "../base/decode.ts";
import { digest } from "../base/json.ts";
import type { DeskConfig } from "./types.ts";

const DAY_MS = 86_400_000;
const { duration, enumeration, integer, number, object, optional, record } =
  decoders;
const { refine, string } = decoders;

const share = refine(
  number(),
  (value) => value > 0 && value <= 1,
  "a fraction above 0 and at most 1",
);
const part = refine(
  number(),
  (value) => value > 0 && value < 1,
  "a fraction between 0 and 1",
);
const time = refine(
  duration,
  (value) => value >= 1 && value <= 3650 * DAY_MS,
  'a duration from "1ms" to "3650d"',
);
const bars = integer({ min: 1, max: 1_000_000 });
const watched = refine(
  object({ clip: part, tolerance: part }),
  ({ clip, tolerance }) => tolerance < clip,
  "a tolerance below its clip, since no mean can be further away than that",
);

// It is part of a stream name and of every client id.
export const deskName = refine(
  string({ min: 1, max: 32 }),
  (value) => /^[a-z0-9][a-z0-9._-]*$/.test(value),
  "1 to 32 of a-z, 0-9, and ._-",
);

export const configDecoder: Decoder<DeskConfig> = object({
  name: deskName,
  strategy: refine(
    object({
      name: string({ min: 1, max: 64 }),
      params: record(number()),
      firstBar: integer({ min: 0, max: 1_000_000 }),
      training: optional(
        object({
          mode: enumeration(["anchored", "rolling"]),
          trainBars: bars,
          testBars: bars,
          purgeBars: integer({ min: 0, max: 1_000_000 }),
        }),
      ),
    }),
    ({ firstBar, training }) =>
      training === undefined ||
      firstBar === training.trainBars + training.purgeBars,
    "a firstBar that is trainBars + purgeBars",
  ),
  dataset: refine(
    string(),
    (value) => /^[0-9a-f]{64}$/.test(value),
    "the SHA-256 digest of the files of a dataset",
  ),
  execution: object({
    maxGross: refine(
      number(),
      (value) => value > 0 && value <= 50,
      "a number above 0 and at most 50",
    ),
    band: refine(
      number(),
      (value) => value >= 0 && value < 1,
      "a fraction from 0 to below 1",
    ),
    participation: share,
    slippage: part,
    maxTargetAgeMs: time,
    retryMs: time,
  }),
  promotion: object({
    maxEvidenceAgeMs: time,
    minShadowMs: time,
    minShadowBars: bars,
    maxDivergence: part,
  }),
  demotion: object({
    level: part,
    execution: watched,
    result: watched,
  }),
});

export function checkDeskConfig(value: unknown): DeskConfig {
  return decode(configDecoder, value);
}

export function loadDeskConfig(file: string): Promise<DeskConfig> {
  return loadConfig(file, configDecoder, { env: {} });
}

export function deskConfigDigest(config: DeskConfig): string {
  return digest(config);
}

// What a stage is a stage of. With another one of these the evidence says
// nothing, and the desk starts from research again.
export function subjectOf(config: DeskConfig): string {
  const { strategy, dataset } = config;
  const { name, params, firstBar, training } = strategy;
  return digest({
    strategy: name,
    params,
    dataset,
    firstBar,
    training: training ?? null,
  });
}
