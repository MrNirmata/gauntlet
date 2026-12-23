import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { silentLogger } from "../../src/base/log.ts";
import type { Question } from "../../src/console/index.ts";
import { Inbox } from "../../src/runtime/inbox.ts";
import {
  type Agent,
  createRuntime,
  Queue,
  Worker,
} from "../../src/runtime/index.ts";
import { allow, calls, makeAgent, makeTool, ok } from "../runtime/support.ts";
import { openBrowser } from "./browser.ts";
import {
  actionId,
  eventually,
  journalAt,
  openPage,
  START,
  sourceId,
  tempDir,
} from "./support.ts";

// The page over a worker that runs: what a person says there reaches the run
// through the inbox, as it does from the command line.

// What waits in these tests is always the approval of a run.
type Approvals = {
  readonly questions: readonly Extract<Question, { kind: "approval" }>[];
};

async function world(agent: Agent) {
  const clock = new VirtualClock(START);
  const dir = tempDir();
  const journal = await journalAt(path.join(dir, "journal"), clock);
  const runtime = createRuntime({ journal, clock, logger: silentLogger });
  const queue = await Queue.open(journal, clock);
  const worker = new Worker({
    ...{ runtime, journal, clock, queue, logger: silentLogger },
    agents: [agent],
  });
  const over = new AbortController();
  const serving = new Inbox(path.join(dir, "inbox"), clock).serve(
    { runtime, queue },
    over.signal,
  );
  const running = worker.run();
  onTestFinished(async () => {
    over.abort();
    const stopped = Promise.all([serving, running, worker.stop()]);
    let isOver = false;
    stopped.finally(() => {
      isOver = true;
    });
    await eventually(clock, () => isOver);
  });
  const { item } = await queue.add(
    { agent: agent.name, input: "Pay the bill.", principal: "bo" },
    { dedupeKey: "one" },
  );
  const run = `${item}-1`;
  const page = await openPage(dir, clock);
  const recordsOf = async (type: string) => {
    const found = [];
    for await (const record of journal.read({ stream: `run:${run}` })) {
      if (record.type === type) found.push(record.data);
    }
    return found;
  };
  return { clock, run, page, browser: openBrowser(page), recordsOf };
}

// An agent that pays once, and counts how often that ran.
function payer(
  authorize = allow({ effect: "ask", rule: "pay", reason: "it costs" }),
) {
  const paid: unknown[] = [];
  const agent = makeAgent(
    [calls({ name: "pay", args: { to: "c-88", amount: "42.00" } })],
    [
      makeTool(
        "pay",
        (args) => {
          paid.push(args);
          return ok("paid");
        },
        { effect: "spend", inDoubt: "halt" },
      ),
    ],
    { authorize: () => authorize },
  );
  return { agent, paid };
}

describe("a call that waits in a run", () => {
  it("shows the arguments, the effect and the rule, and runs once when it is approved", async () => {
    const { agent, paid } = payer();
    const { page, browser, run, recordsOf } = await world(agent);
    await browser.open("/");
    const text = await browser.sees("Run pay?");
    for (const part of [
      '{"to":"c-88","amount":"42.00"}',
      "spend: it costs money",
      "Rulepay",
      "it costs",
    ]) {
      expect(text.slice(0, text.indexOf("Approve this call"))).toContain(part);
    }
    expect(paid).toEqual([]);
    browser.write("Note", "the bill is right");
    browser.press("Approve this call");
    // The second press finds the button out of use.
    expect(() => browser.press("Approve this call")).toThrow("is disabled");
    await browser.sees(/approved \S+: pay, call 1\.1 of /);
    const source = await sourceId(page, "journal");
    await browser.open(`/run?${new URLSearchParams({ source, id: run })}`);
    await browser.sees("completed");
    expect(paid).toEqual([{ to: "c-88", amount: "42.00" }]);
    expect(await recordsOf("approval.resolved")).toMatchObject([
      { verdict: "approve", by: "ann", note: "the bill is right" },
    ]);
  });

  it("does not run when it is denied, and the model is told why", async () => {
    const { agent, paid } = payer();
    const { browser, recordsOf } = await world(agent);
    await browser.open("/");
    await browser.sees("Run pay?");
    browser.write("Note", "ask me first");
    browser.press("Deny");
    await browser.sees(/denied \S+: pay, call 1\.1 of /);
    await browser.sees("No call waits for an answer");
    expect(paid).toEqual([]);
    expect(await recordsOf("approval.resolved")).toMatchObject([
      { verdict: "deny", by: "ann", note: "ask me first" },
    ]);
  });

  it("is answered once by many requests, and the second answer changes nothing", async () => {
    const { agent, paid } = payer();
    const { clock, page, recordsOf } = await world(agent);
    const question = await eventually(
      clock,
      async () => (await page.get<Approvals>("waiting")).body.questions[0],
    );
    const { source, run, approval, digest } = question;
    const yes = { kind: "approve", source, run, approval, digest };
    const id = actionId();
    const same = Array.from({ length: 5 }, () =>
      page.post("act", { id, action: yes }),
    );
    const others = Array.from({ length: 3 }, () =>
      page.post("act", { id: actionId(), action: { ...yes, kind: "deny" } }),
    );
    let answers: { status: number }[] = [];
    void Promise.all([...same, ...others]).then((all) => {
      answers = all;
    });
    await eventually(clock, () => answers.length === 8);
    const statuses = answers.map(({ status }) => status);
    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    // Answered already, or gone since the run has ended.
    for (const status of statuses.slice(5))
      expect([404, 409]).toContain(status);
    // The id of one action cannot be used for another.
    const reused = await page.post("act", {
      id,
      action: { ...yes, kind: "deny" },
    });
    expect(reused.status).toBe(409);
    await eventually(clock, async () => (await recordsOf("run.ended")).length);
    expect(paid).toHaveLength(1);
    expect(await recordsOf("approval.resolved")).toHaveLength(1);
  });

  it("is not approved by what was shown of another call", async () => {
    const { agent, paid } = payer();
    const { clock, page, recordsOf } = await world(agent);
    const { source, run, approval, digest } = await eventually(
      clock,
      async () => (await page.get<Approvals>("waiting")).body.questions[0],
    );
    const { status } = await page.post("act", {
      id: actionId(),
      action: {
        ...{ kind: "approve", source, run, approval },
        digest: digest.replace(/.$/, digest.endsWith("0") ? "1" : "0"),
      },
    });
    expect(status).toBe(409);
    expect(paid).toEqual([]);
    expect(await recordsOf("approval.resolved")).toEqual([]);
  });
});

describe("a call that nobody knows the end of", () => {
  const doubtful = () => {
    let tries = 0;
    const agent = makeAgent(
      [calls({ name: "send", args: { to: "c-88" } })],
      [
        makeTool(
          "send",
          () => {
            tries += 1;
            if (tries === 1) throw new Error("the line broke");
            return ok("sent");
          },
          { effect: "write", inDoubt: "halt" },
        ),
      ],
    );
    return { agent, tries: () => tries };
  };

  it("is not run again when a person says that it happened", async () => {
    const { agent, tries } = doubtful();
    const { clock, browser, recordsOf } = await world(agent);
    await browser.open("/");
    await browser.sees("Did send happen?");
    browser.write("The result", "it is in the outbox");
    browser.press("It happened");
    await browser.sees("No call waits for an answer");
    await eventually(clock, async () => (await recordsOf("run.ended")).length);
    expect(tries()).toBe(1);
    expect(await recordsOf("doubt.resolved")).toMatchObject([{ by: "ann" }]);
    expect(await recordsOf("run.ended")).toMatchObject([
      { status: "completed" },
    ]);
  });

  it("is run again when a person says that it did not", async () => {
    const { agent, tries } = doubtful();
    const { clock, browser, recordsOf } = await world(agent);
    await browser.open("/");
    await browser.sees("Did send happen?");
    browser.press("It did not happen, run it again");
    await browser.sees("No call waits for an answer");
    await eventually(clock, async () => (await recordsOf("run.ended")).length);
    expect(tries()).toBe(2);
  });
});

describe("a run", () => {
  it("is stopped from its page, with who did it and why", async () => {
    const { agent, paid } = payer();
    const { clock, page, browser, run, recordsOf } = await world(agent);
    const source = await sourceId(page, "journal");
    await browser.open(`/run?${new URLSearchParams({ source, id: run })}`);
    await browser.sees("waiting");
    browser.write("Reason", "wrong customer");
    browser.press("Cancel the run");
    await browser.sees("cancelled");
    await eventually(clock, async () => (await recordsOf("run.ended")).length);
    expect(paid).toEqual([]);
    const [asked] = await recordsOf("run.cancel-requested");
    expect(JSON.stringify(asked)).toContain("ann");
    expect(JSON.stringify(asked)).toContain("wrong customer");
    expect(await recordsOf("run.ended")).toMatchObject([
      { status: "cancelled" },
    ]);
  });
});
