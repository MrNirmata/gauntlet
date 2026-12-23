import { describe, expect, it } from "vitest";
import {
  type ApprovalAnswer,
  type Runtime,
  runStream,
} from "../../src/runtime/index.ts";
import {
  allow,
  calls,
  codeOf,
  dataOf,
  makeAgent,
  makeTool,
  ok,
  resultsOf,
  world,
} from "./support.ts";

const HOUR = 3_600_000;

function sender(description = "send") {
  const sent: unknown[] = [];
  const tool = makeTool(
    "send",
    (args) => {
      sent.push(args);
      return ok("sent");
    },
    { effect: "write", inDoubt: "halt" },
  );
  return { sent, tool: { ...tool, spec: { ...tool.spec, description } } };
}

const ask = () => allow({ effect: "ask" });
const script = [
  calls({ name: "send", args: { to: "a" } }),
  calls({ name: "send", args: { to: "a" } }),
];

async function openApproval(runtime: Runtime, runId: string): Promise<string> {
  const { calls: open } = await runtime.state(runId);
  const id = open.find((call) => call.phase === "asked")?.approval?.id;
  if (!id) throw new Error("nothing was asked");
  return id;
}

const yes = (approval: string): ApprovalAnswer => ({
  approval,
  verdict: "approve",
  by: "ana",
});

describe("an approval", () => {
  it("lets one call run once, and the same call a second time needs its own", async () => {
    const { runtime, journal } = world();
    const { sent, tool } = sender();
    const agent = makeAgent(script, [tool], { authorize: ask });
    const { runId, status } = await runtime.run(agent, "go");
    expect(status).toBe("waiting");
    const first = await openApproval(runtime, runId);
    await runtime.answerApproval(runId, yes(first));
    expect((await runtime.drive(agent, runId)).run.status).toBe("waiting");
    expect(sent).toHaveLength(1);

    // The first yes is no good for the second call, by whatever way.
    const second = await openApproval(runtime, runId);
    expect(second).not.toBe(first);
    expect(await codeOf(runtime.answerApproval(runId, yes(first)))).toBe(
      "not-found",
    );
    await runtime.drive(agent, runId);
    expect(sent).toHaveLength(1);
    await runtime.answerApproval(runId, yes(second));
    expect(await codeOf(runtime.answerApproval(runId, yes(second)))).toBe(
      "conflict",
    );
    expect((await runtime.drive(agent, runId)).run.status).toBe("completed");
    expect(sent).toHaveLength(2);
    const resolved = await dataOf(journal, runId, "approval.resolved");
    expect(resolved.map(({ by }) => by)).toEqual(["ana", "ana"]);
  });

  it("is no good in another run with the same call", async () => {
    const { runtime } = world();
    const { sent, tool } = sender();
    const agent = makeAgent(script, [tool], { authorize: ask });
    const one = await runtime.run(agent, "go");
    const two = await runtime.run(agent, "go");
    const approval = await openApproval(runtime, one.runId);
    expect(await codeOf(runtime.answerApproval(two.runId, yes(approval)))).toBe(
      "not-found",
    );
    expect(sent).toEqual([]);
  });

  it("does not hold for a tool that was changed after it", async () => {
    const { runtime } = world();
    const { sent, tool } = sender();
    const agent = makeAgent(script.slice(1), [tool], { authorize: ask });
    const { runId } = await runtime.run(agent, "go");
    await runtime.answerApproval(
      runId,
      yes(await openApproval(runtime, runId)),
    );
    const changed = sender("send, and tell everybody");
    const { run } = await runtime.drive(
      makeAgent(script.slice(1), [changed.tool], { authorize: ask }),
      runId,
    );
    expect(resultsOf(run)[0]?.text).toContain("not the ones that were allowed");
    expect([...sent, ...changed.sent]).toEqual([]);
  });

  it("does not hold against a policy that says no by now", async () => {
    const { runtime } = world();
    const { sent, tool } = sender();
    const agent = makeAgent(script.slice(1), [tool], { authorize: ask });
    const { runId } = await runtime.run(agent, "go");
    await runtime.answerApproval(
      runId,
      yes(await openApproval(runtime, runId)),
    );
    const { run } = await runtime.drive(
      makeAgent(script.slice(1), [tool], {
        authorize: () => allow({ effect: "deny", reason: "closed today" }),
      }),
      runId,
    );
    expect(resultsOf(run)[0]?.text).toContain("closed today");
    expect(sent).toEqual([]);
  });

  it("runs out, whether it was given or not", async () => {
    for (const given of [true, false]) {
      const { runtime, clock } = world({ approvalMs: HOUR });
      const { sent, tool } = sender();
      const agent = makeAgent(script.slice(1), [tool], { authorize: ask });
      const { runId } = await runtime.run(agent, "go");
      const approval = await openApproval(runtime, runId);
      if (given) await runtime.answerApproval(runId, yes(approval));
      await clock.advance(HOUR + 1);
      if (!given) {
        expect(await codeOf(runtime.answerApproval(runId, yes(approval)))).toBe(
          "conflict",
        );
      }
      const { run } = await runtime.drive(agent, runId);
      expect(run.status).toBe("completed");
      expect(resultsOf(run)[0]?.isError).toBe(true);
      expect(sent).toEqual([]);
    }
  });

  it("holds up to its last millisecond", async () => {
    const { runtime, clock } = world({ approvalMs: HOUR });
    const { sent, tool } = sender();
    const agent = makeAgent(script.slice(1), [tool], { authorize: ask });
    const { runId } = await runtime.run(agent, "go");
    await clock.advance(HOUR);
    await runtime.answerApproval(
      runId,
      yes(await openApproval(runtime, runId)),
    );
    await runtime.drive(agent, runId);
    expect(sent).toHaveLength(1);
  });

  it("that says no tells the model why, and the call does not run", async () => {
    const { runtime } = world();
    const { sent, tool } = sender();
    const agent = makeAgent(script.slice(1), [tool], { authorize: ask });
    const { runId } = await runtime.run(agent, "go");
    await runtime.answerApproval(runId, {
      approval: await openApproval(runtime, runId),
      verdict: "deny",
      by: "bo",
      note: "wrong person",
    });
    const { run } = await runtime.drive(agent, runId);
    expect(resultsOf(run)[0]?.text).toContain("wrong person");
    expect(sent).toEqual([]);
  });

  it("needs a name", async () => {
    const { runtime } = world();
    const { tool } = sender();
    const agent = makeAgent(script, [tool], { authorize: ask });
    const { runId } = await runtime.run(agent, "go");
    const answer = { ...yes(await openApproval(runtime, runId)), by: " " };
    expect(await codeOf(runtime.answerApproval(runId, answer))).toBe(
      "invalid-argument",
    );
  });

  it("written for another digest makes the journal unreadable and not the call allowed", async () => {
    const { runtime, journal } = world();
    const { sent, tool } = sender();
    const agent = makeAgent(script, [tool], { authorize: ask });
    const { runId } = await runtime.run(agent, "go");
    await journal.append([
      {
        stream: runStream(runId),
        type: "approval.resolved",
        data: {
          v: 1,
          approval: await openApproval(runtime, runId),
          digest: "0".repeat(64),
          verdict: "approve",
          by: "nobody",
        },
      },
    ]);
    expect(await codeOf(runtime.drive(agent, runId))).toBe("corrupt");
    expect(sent).toEqual([]);
  });

  it("is looked for without a record each time", async () => {
    const { runtime, journal } = world();
    const { tool } = sender();
    const agent = makeAgent(script, [tool], { authorize: ask });
    const { runId } = await runtime.run(agent, "go");
    const { seq } = journal.head();
    for (let count = 0; count < 5; count += 1) {
      expect((await runtime.drive(agent, runId)).run.status).toBe("waiting");
    }
    expect(journal.head().seq).toBe(seq);
  });
});

describe("a call in doubt", () => {
  const doubtful = async () => {
    const w = world();
    let tried = 0;
    const tool = makeTool(
      "send",
      () => {
        tried += 1;
        if (tried === 1) throw new Error("socket closed");
        return ok("sent");
      },
      { effect: "write", inDoubt: "halt" },
    );
    const agent = makeAgent(script.slice(1), [tool]);
    const { runId } = await w.runtime.run(agent, "go");
    return { ...w, agent, runId, tried: () => tried };
  };

  it("runs again only after a person says that it did not happen", async () => {
    const { runtime, agent, runId, tried } = await doubtful();
    await runtime.drive(agent, runId);
    expect(tried()).toBe(1);
    await runtime.answerDoubt(runId, {
      call: "1.1",
      verdict: "not-happened",
      by: "ana",
    });
    const { run } = await runtime.drive(agent, runId);
    expect(resultsOf(run)[0]?.text).toBe("sent");
    expect(tried()).toBe(2);
  });

  it("gets the result a person gives it when it did happen", async () => {
    const { runtime, agent, runId, tried } = await doubtful();
    const answer = {
      call: "1.1",
      verdict: "happened",
      by: "ana",
      text: "it is in the outbox",
    } as const;
    await runtime.answerDoubt(runId, answer);
    expect(await codeOf(runtime.answerDoubt(runId, answer))).toBe("not-found");
    const { run } = await runtime.drive(agent, runId);
    expect(resultsOf(run)[0]?.text).toBe("it is in the outbox");
    expect(tried()).toBe(1);
  });
});
