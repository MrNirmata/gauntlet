import { decoders as d, decode } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import { digest } from "../base/json.ts";
import {
  type AppendInput,
  type Journal,
  type JournalRecord,
  STREAMS,
} from "../journal/index.ts";
import type { StrategyParams } from "./types.ts";

// One configuration that was run and looked at.
export type Trial = {
  readonly strategy: string;
  readonly params: StrategyParams;
  // Digest of the data, and of everything else that decides the result:
  // universe, splits, costs, execution, seed.
  readonly dataset: string;
  readonly setting: string;
  readonly bars: number;
  // Yearly, net of cost. 0 for one that never traded.
  readonly sharpe: number;
};

export type HoldoutLook = {
  readonly study: string;
  readonly dataset: string;
  // Name of the dataset, which stays when a day is added to it.
  readonly name: string;
  readonly from: number;
  readonly to: number;
};

// What was tried and what was looked at, for all studies that share it. The
// significance of a result depends on both, and neither can be read off the
// result.
export type TrialLedger = {
  // Records the trials that are new. Returns the count as it stood when the
  // last of them was first recorded, so a study that is run again gets the
  // answer it got before.
  record(trials: readonly Trial[]): Promise<number>;
  // How many studies have now opened a holdout that overlaps this one, this
  // study included. The same study opening it again is the same look.
  openHoldout(look: HoldoutLook): Promise<number>;
  trials(): Promise<readonly Trial[]>;
  looks(): Promise<readonly HoldoutLook[]>;
};

const TRIALS = `${STREAMS.evidence}trials`;
const HOLDOUTS = `${STREAMS.evidence}holdouts`;
const BATCH = 1000;

const trialDecoder = d.object({
  strategy: d.string(),
  params: d.record(d.number()),
  dataset: d.string(),
  setting: d.string(),
  bars: d.integer({ min: 0 }),
  sharpe: d.number(),
});

const lookDecoder = d.object({
  study: d.string(),
  dataset: d.string(),
  name: d.string(),
  from: d.integer(),
  to: d.integer(),
});

// Two trials with the same identity are one trial that was run twice.
function identityOf({ strategy, params, dataset, setting }: Trial): string {
  return digest({ strategy, params, dataset, setting });
}

function overlapping(looks: readonly HoldoutLook[], look: HoldoutLook): number {
  return looks.filter(
    (item) =>
      item.name === look.name && item.from < look.to && item.to > look.from,
  ).length;
}

export function trialLedger(journal: Journal): TrialLedger {
  const read = async <T>(
    stream: string,
    each: (record: JournalRecord) => T,
    limit?: number,
  ): Promise<T[]> => {
    const rows: T[] = [];
    if (journal.version(stream) === 0) return rows;
    const options = limit === undefined ? { stream } : { stream, limit };
    for await (const record of journal.read(options)) rows.push(each(record));
    return rows;
  };
  const trialOf = (record: JournalRecord): Trial =>
    decode(trialDecoder, record.data);
  const lookOf = (record: JournalRecord): HoldoutLook =>
    decode(lookDecoder, record.data);
  return {
    async record(trials) {
      const inputs = trials.map((trial): AppendInput => {
        return {
          stream: TRIALS,
          type: "trial",
          data: { ...trial, params: { ...trial.params } },
          key: identityOf(trial),
        };
      });
      let count = 0;
      for (let at = 0; at < inputs.length; at += BATCH) {
        const records = await journal.append(inputs.slice(at, at + BATCH));
        for (const { version } of records) count = Math.max(count, version);
      }
      return count;
    },
    async openHoldout(look) {
      const [own] = await journal.append([
        {
          stream: HOLDOUTS,
          type: "holdout-opened",
          data: { ...look },
          key: digest(look),
        },
      ]);
      const version = (own as JournalRecord).version;
      const earlier = await read(HOLDOUTS, lookOf, version);
      return overlapping(earlier, look);
    },
    trials: () => read(TRIALS, trialOf),
    looks: () => read(HOLDOUTS, lookOf),
  };
}

// Looks things up and writes nothing. A trial or an opening that is not on
// record is an error: the bundle that claims it was not made with this ledger.
export function recordedLedger(journal: Journal): TrialLedger {
  const ledger = trialLedger(journal);
  const missing = (what: string): never => {
    throw new GauntletError("not-found", `the ledger has no record of ${what}`);
  };
  return {
    ...ledger,
    async record(trials) {
      const place = new Map(
        (await ledger.trials()).map((trial, at) => [identityOf(trial), at + 1]),
      );
      return trials.reduce(
        (count, trial) =>
          Math.max(
            count,
            place.get(identityOf(trial)) ??
              missing(`a trial of ${trial.strategy}`),
          ),
        0,
      );
    },
    async openHoldout(look) {
      const looks = await ledger.looks();
      const at = looks.findIndex((item) => digest(item) === digest(look));
      if (at < 0) missing("this holdout being opened");
      return overlapping(looks.slice(0, at + 1), look);
    },
  };
}

// Answers with what a bundle says. For checking everything else in the bundle
// without the ledger it was made with.
export function claimedLedger(claims: {
  readonly count: number;
  readonly opening: number;
}): TrialLedger {
  return {
    record: async () => claims.count,
    openHoldout: async () => claims.opening,
    trials: async () => [],
    looks: async () => [],
  };
}
