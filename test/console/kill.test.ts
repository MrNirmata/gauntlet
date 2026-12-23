import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { type Clock, VirtualClock } from "../../src/base/clock.ts";
import { openFileJournal } from "../../src/journal/index.ts";
import { killFileOf, runMonitor } from "../../src/risk/index.ts";
import { desk } from "../risk/desk.ts";
import { openBrowser } from "./browser.ts";
import {
  actionId,
  eventually,
  meanwhile,
  openPage,
  type Page,
  START,
  sourceId,
  tempDir,
} from "./support.ts";

// The page over a real gate with a simulated exchange behind it. The gate is
// in another process as a rule, so the page asks through the kill file, and
// the monitor of the gate does it.

async function world() {
  const dir = tempDir();
  // The desk makes its own clock, and the journal is there before the desk.
  let time: Clock = new VirtualClock(START);
  const journal = await openFileJournal(path.join(dir, "desk"), {
    sync: "never",
    clock: {
      now: () => time.now(),
      monotonic: () => time.monotonic(),
      sleep: (ms, signal) => time.sleep(ms, signal),
    },
  });
  onTestFinished(() => journal.close());
  const made = await desk({
    wrapJournal: (clock) => {
      time = clock;
      return journal;
    },
  });
  const { clock, gate, order } = made;
  const page = await openPage(dir, clock);
  const over = new AbortController();
  onTestFinished(() => over.abort());
  return {
    ...made,
    page,
    source: await sourceId(page, "desk"),
    watch(): void {
      void runMonitor(gate, {
        ...{ clock, intervalMs: 1000, signal: over.signal },
        killFile: killFileOf(path.join(dir, "desk")),
      });
    },
    isApproved: async () =>
      (await meanwhile(clock, gate.submit(order()))).decision.approved,
  };
}

const urlOf = (source: string): string =>
  `/desk?${new URLSearchParams({ source, name: "main" })}`;

const send = (page: Page, action: object, id = actionId()) =>
  page.post("act", { id, action });

describe("the kill switch", () => {
  it("stops a desk from the page, and nothing on the page releases it", async () => {
    const { gate, page, source, watch, isApproved } = await world();
    expect(await isApproved()).toBe(true);
    watch();
    const browser = openBrowser(page);
    await browser.open(urlOf(source));
    await browser.sees("Engage the kill switch");
    browser.write("Reason", "the quotes are wrong");
    browser.press("Engage the kill switch");
    await browser.sees("Kill switch engaged by ann: the quotes are wrong");
    expect(gate.status().kill).toMatchObject({ engaged: true, by: "ann" });
    expect(await isApproved()).toBe(false);
    expect(browser.text()).toContain("gauntlet risk release");
    for (const kind of ["release", "limits", "promote", "stage"]) {
      const { status } = await send(page, {
        ...{ kind, source, name: "main", reason: "x" },
      });
      expect(status).toBe(400);
    }
    expect(gate.status().kill.engaged).toBe(true);
  });

  it("needs a reason", async () => {
    const { gate, clock, page, source, watch } = await world();
    watch();
    const { status } = await send(page, {
      ...{ kind: "kill", source, name: "main", reason: "" },
    });
    expect(status).toBe(400);
    await clock.advance(5000);
    expect(gate.status().kill.engaged).toBe(false);
  });

  it("is not said to be engaged while no desk has picked the request up", async () => {
    const { clock, gate, page, source, watch } = await world();
    const browser = openBrowser(page);
    await browser.open(urlOf(source));
    await browser.sees("Engage the kill switch");
    browser.write("Reason", "the quotes are wrong");
    browser.press("Engage the kill switch");
    const text = await browser.sees("Kill switch requested by ann");
    expect(text).toContain("orders can still go out");
    expect(text).not.toContain("Kill switch engaged");
    expect(gate.status().kill.engaged).toBe(false);
    await browser.open("/");
    await browser.sees("Kill switch requested by ann");
    watch();
    await eventually(clock, () => gate.status().kill.engaged);
    await browser.sees("Kill switch engaged by ann");
  });

  it("is engaged once by a request that is sent many times", async () => {
    const { clock, gate, page, source, watch, records } = await world();
    watch();
    const action = { kind: "kill", source, name: "main", reason: "enough" };
    const id = actionId();
    const answers = await meanwhile(
      clock,
      Promise.all(Array.from({ length: 6 }, () => send(page, action, id))),
    );
    expect(new Set(answers.map(({ text }) => text)).size).toBe(1);
    expect(answers[0]?.status).toBe(200);
    const engaged = async () =>
      (await records()).filter(({ data }) =>
        JSON.stringify(data).includes("enough"),
      );
    await eventually(clock, async () => (await engaged()).length > 0);
    expect(gate.status().kill.engaged).toBe(true);
    await clock.advance(5000);
    expect(await engaged()).toHaveLength(1);
  });
});
