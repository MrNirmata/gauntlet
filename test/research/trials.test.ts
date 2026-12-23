import { describe, expect, it } from "vitest";
import {
  claimedLedger,
  type HoldoutLook,
  recordedLedger,
  type Trial,
  trialLedger,
} from "../../src/research/trials.ts";
import { journal } from "./helpers.ts";

const trial = (value: number, changes: Partial<Trial> = {}): Trial => ({
  strategy: "s",
  params: { value },
  dataset: "d",
  setting: "x",
  bars: 100,
  sharpe: value / 10,
  ...changes,
});
const look = (
  study: string,
  changes: Partial<HoldoutLook> = {},
): HoldoutLook => ({
  study,
  dataset: "d",
  name: "hyperliquid",
  from: 100,
  to: 200,
  ...changes,
});

describe("the trial ledger", () => {
  it("counts trials over all strategies and studies", async () => {
    const ledger = trialLedger(journal());
    expect(await ledger.record([trial(1), trial(2)])).toBe(2);
    expect(await ledger.record([trial(1, { strategy: "t" })])).toBe(3);
    expect(await ledger.record([trial(1, { dataset: "e" })])).toBe(4);
    expect(await ledger.record([trial(1, { setting: "y" })])).toBe(5);
  });

  it("gives a study that is run again the count it had, also after others", async () => {
    const ledger = trialLedger(journal());
    const mine = [trial(1), trial(2)];
    expect(await ledger.record(mine)).toBe(2);
    expect(await ledger.record([trial(3), trial(4)])).toBe(4);
    expect(await ledger.record(mine)).toBe(2);
    expect(await ledger.trials()).toHaveLength(4);
  });

  it("does not let a grid be cut down after the fact", async () => {
    const ledger = trialLedger(journal());
    await ledger.record(Array.from({ length: 50 }, (_, i) => trial(i)));
    // Only the winner, in a new study with other costs.
    expect(await ledger.record([trial(49, { setting: "new" })])).toBe(51);
  });

  it("takes more trials than fit into one batch of the journal", async () => {
    const ledger = trialLedger(journal());
    const many = Array.from({ length: 2500 }, (_, i) => trial(i));
    expect(await ledger.record(many)).toBe(2500);
  });
});

describe("the holdout record", () => {
  it("numbers each study that opens an overlapping holdout", async () => {
    const ledger = trialLedger(journal());
    expect(await ledger.openHoldout(look("a"))).toBe(1);
    expect(await ledger.openHoldout(look("a"))).toBe(1);
    expect(await ledger.openHoldout(look("b"))).toBe(2);
    // One more day of data does not make it a new holdout.
    expect(
      await ledger.openHoldout(
        look("c", { dataset: "d2", from: 150, to: 260 }),
      ),
    ).toBe(3);
    // Data that nobody has seen does, and so does another market.
    expect(await ledger.openHoldout(look("d", { from: 260, to: 300 }))).toBe(1);
    expect(await ledger.openHoldout(look("e", { name: "other" }))).toBe(1);
    expect(await ledger.openHoldout(look("a"))).toBe(1);
  });
});

describe("the ledger of a check", () => {
  it("finds the same numbers and writes nothing", async () => {
    const store = journal();
    const ledger = trialLedger(store);
    await ledger.record([trial(1), trial(2)]);
    await ledger.openHoldout(look("a"));
    await ledger.openHoldout(look("b"));
    await ledger.record([trial(3)]);
    const reader = recordedLedger(store);
    expect(await reader.record([trial(1), trial(2)])).toBe(2);
    expect(await reader.openHoldout(look("b"))).toBe(2);
    await expect(reader.record([trial(9)])).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(reader.openHoldout(look("z"))).rejects.toMatchObject({
      code: "not-found",
    });
    expect(await ledger.trials()).toHaveLength(3);
    expect(await ledger.looks()).toHaveLength(2);
  });

  it("without a ledger there is only what the bundle claims", async () => {
    const ledger = claimedLedger({ count: 7, opening: 2 });
    expect(await ledger.record([trial(1)])).toBe(7);
    expect(await ledger.openHoldout(look("a"))).toBe(2);
  });
});
