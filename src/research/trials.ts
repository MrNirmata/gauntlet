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
  // Name of the dataset, for a person. Two looks are held against each other
  // by symbol and time, since a file can be renamed or get another day.
  readonly name: string;
  readonly symbols: readonly string[];
  readonly from: number;
  readonly to: number;
};

// What was tried and what was looked at, for all studies that share it. The
// significance of a result depends on both, and neither can be read off the
// result.
export type TrialLedger = {
  // Records the trials that are new. Returns how many the ledger held when
  // just these trials were first judged together. So a study that is run again
  // gets the answer it got before, and one that keeps only the winner of
  // another is judged against all that was tried.
  record(trials: readonly Trial[]): Promise<number>;
  // How many studies have now opened a holdout that overlaps this one, this
  // study included. The same study opening it again is the same look.
  openHoldout(look: HoldoutLook): Promise<number>;
  trials(): Promise<readonly Trial[]>;
  looks(): Promise<readonly HoldoutLook[]>;
};

const TRIALS = `${STREAMS.evidence}trials`;
const SELECTIONS = `${STREAMS.evidence}selections`;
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

// The trials that one study chose from, by the digest of them all.
const selectionDecoder = d.object({
  selection: d.string(),
  size: d.integer({ min: 0 }),
  trials: d.integer({ min: 0 }),
});

const lookDecoder = d.object({
  study: d.string(),
  dataset: d.string(),
  name: d.string(),
  symbols: d.array(d.string()),
  from: d.integer(),
  to: d.integer(),
});

// Two trials with the same identity are one trial that was run twice.
function identityOf({ strategy, params, dataset, setting }: Trial): string {
  return digest({ strategy, params, dataset, setting });
}

function selectionOf(trials: readonly Trial[]): string {
  return digest([...new Set(trials.map(identityOf))].sort());
}

function overlapping(looks: readonly HoldoutLook[], look: HoldoutLook): number {
  const symbols = new Set(look.symbols);
  return looks.filter(
    (item) =>
      item.symbols.some((symbol) => symbols.has(symbol)) &&
      item.from < look.to &&
      item.to > look.from,
  ).length;
}

export function trialLedger(journal: Journal): TrialLedger {
  return ledgerOf(journal);
}

function ledgerOf(journal: Journal): TrialLedger & {
  countOf(selection: string): Promise<number | undefined>;
} {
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
  const countOf = async (selection: string): Promise<number | undefined> => {
    const all = await read(SELECTIONS, (record) =>
      decode(selectionDecoder, record.data),
    );
    return all.find((item) => item.selection === selection)?.trials;
  };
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
      for (let at = 0; at < inputs.length; at += BATCH) {
        await journal.append(inputs.slice(at, at + BATCH));
      }
      const selection = selectionOf(trials);
      const before = await countOf(selection);
      if (before !== undefined) return before;
      const count = journal.version(TRIALS);
      await journal.append([
        {
          stream: SELECTIONS,
          type: "selection",
          data: { selection, size: trials.length, trials: count },
          key: selection,
        },
      ]);
      return count;
    },
    async openHoldout(look) {
      const [own] = await journal.append([
        {
          stream: HOLDOUTS,
          type: "holdout-opened",
          data: { ...look, symbols: [...look.symbols] },
          key: digest(look),
        },
      ]);
      const version = (own as JournalRecord).version;
      const earlier = await read(HOLDOUTS, lookOf, version);
      return overlapping(earlier, look);
    },
    countOf,
    trials: () => read(TRIALS, trialOf),
    looks: () => read(HOLDOUTS, lookOf),
  };
}

// Looks things up and writes nothing. A trial or an opening that is not on
// record is an error: the bundle that claims it was not made with this ledger.
export function recordedLedger(journal: Journal): TrialLedger {
  const ledger = ledgerOf(journal);
  const missing = (what: string): never => {
    throw new GauntletError("not-found", `the ledger has no record of ${what}`);
  };
  return {
    ...ledger,
    async record(trials) {
      const known = new Set((await ledger.trials()).map(identityOf));
      const lost = trials.find((trial) => !known.has(identityOf(trial)));
      if (lost) missing(`a trial of ${lost.strategy}`);
      return (
        (await ledger.countOf(selectionOf(trials))) ??
        missing("a study that chose from these trials")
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
