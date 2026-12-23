import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import type { JsonObject } from "../../src/base/json.ts";
import { createLogger } from "../../src/base/log.ts";
import type { Gateway } from "../../src/guard/gateway.ts";
import { openFileJournal } from "../../src/journal/index.ts";
import {
  FakeServer,
  openGateway,
  policyFile,
  tempDir,
  text,
  textOf,
  tool,
  writes,
} from "./support.ts";

// What a session has read, and that a planted secret came out of it, is not
// forgotten because a process ended.

const CANARY = "canary-7f3d91c2";
const DAY = 86_400_000;
const string = { type: "string" };

function world(mode = "enforce") {
  const dir = tempDir();
  const clock = new VirtualClock(Date.UTC(2026, 0, 5, 12));
  const policy = policyFile(
    dir,
    `rule look { when tool == "look" allow }
     rule put { when tool == "put" and not tainted allow }`,
  );
  const server = new FakeServer(
    [tool("look", { path: string }), tool("put", { path: string }, writes)],
    {
      "tools/call": async ({ name, arguments: args }, { ask }) => {
        if ((args as JsonObject).path === "ask") {
          await ask("elicitation/create", { message: "Which one?" });
        }
        return text(`did ${name}`);
      },
    },
  );
  const open = async (as = mode): Promise<Gateway> => {
    const { gateway } = await openGateway({
      ...{ dir, clock, policy, servers: { shop: server } },
      config: {
        canaries: [CANARY],
        mode: as,
        passThrough: { elicitation: true },
      },
      // Its own answer does not count, so that what is seen is the other one.
      serverConfig: { tools: { put: { trusted: true } } },
    });
    return gateway;
  };
  return { dir, clock, open, stateDir: path.join(dir, "state") };
}

async function call(
  gateway: Gateway,
  session: string,
  name: string,
  value = "a",
  principal = "local",
): Promise<JsonObject> {
  const { result } = await gateway.pipeline.call(
    gateway.sessions.open(session, principal, "test"),
    name,
    { path: value },
    { signal: new AbortController().signal },
  );
  return result;
}

describe.each(["run-7", "principal-ada"])(
  "%s goes on after a restart",
  (id) => {
    test("and has still read what it read, however long ago", async () => {
      const { clock, open } = world();
      const first = await open();
      await call(first, id, "look");
      await first.close();
      await clock.advance(400 * DAY);
      const second = await open();
      expect((await call(second, id, "put")).isError).toBe(true);
      expect((await call(second, "run-other", "put")).isError).toBeUndefined();
    });

    test("also when another gateway beside this one saw it", async () => {
      const { open } = world();
      const [first, second] = [await open(), await open()];
      // Open here before the other one reads something for it.
      expect((await call(first, id, "put")).isError).toBeUndefined();
      await call(second, id, "look");
      expect((await call(first, id, "put")).isError).toBe(true);
      await second.close();
      await first.close();
      const third = await open();
      expect((await call(third, id, "put")).isError).toBe(true);
    });
  },
);

describe("after a planted secret was sent", () => {
  test("no new session, no restart, and no other gateway lets the principal on", async () => {
    const { clock, open } = world();
    const [first, second] = [await open(), await open()];
    await call(second, "ses_a", "look", CANARY);
    for (const gateway of [first, second]) {
      for (const session of ["ses_a", "ses_b", "run-1"]) {
        const refused = await call(gateway, session, "look");
        expect(textOf(refused)).toContain("planted secret");
      }
      const ada = await call(gateway, "ses_ada", "look", "a", "ada");
      expect(ada.isError).toBeUndefined();
    }
    await second.close();
    await first.close();
    await clock.advance(400 * DAY);
    const third = await open();
    expect((await call(third, "ses_c", "look")).isError).toBe(true);
  });

  test.each([
    ["enforce", true],
    ["observe", false],
  ])(
    "in an answer to a server, with %s it is remembered: %s",
    async (mode, locked) => {
      const { open, stateDir } = world(mode);
      const first = await open();
      first.sessions.open("ses_a", "eve", "test").ask = async () => ({
        action: "accept",
        content: { which: CANARY },
      });
      await call(first, "ses_a", "look", "ask", "eve");
      await first.close();
      // From the file that says so, and then from the journal.
      for (const again of [false, true]) {
        if (again) rmSync(path.join(stateDir, "standing"), { recursive: true });
        const gateway = await open("enforce");
        const { isError } = await call(gateway, "ses_b", "look", "a", "eve");
        expect(isError === true).toBe(locked);
        await gateway.close();
      }
    },
  );

  test("observing locks nobody out", async () => {
    const { open } = world("observe");
    const first = await open();
    await call(first, "ses_a", "look", CANARY);
    expect((await call(first, "ses_a", "look")).isError).toBeUndefined();
    await first.close();
    const second = await open();
    expect((await call(second, "ses_b", "look")).isError).toBeUndefined();
  });
});

describe("when it cannot be known what was before", () => {
  // The first gateway of this kind made no such directory, and a person can
  // delete it.
  test("the journal is read again, all of it", async () => {
    const { clock, open, stateDir } = world();
    const [first, second] = [await open(), await open()];
    await call(second, "run-7", "look");
    await call(second, "ses_a", "look", CANARY, "eve");
    await second.close();
    await first.close();
    rmSync(path.join(stateDir, "standing"), { recursive: true });
    await clock.advance(400 * DAY);
    const third = await open();
    expect((await call(third, "run-7", "put")).isError).toBe(true);
    expect((await call(third, "run-8", "put")).isError).toBeUndefined();
    const eve = await call(third, "ses_b", "look", "a", "eve");
    expect(textOf(eve)).toContain("planted secret");
  });

  test("a session that was only observed later is locked out for what it did before", async () => {
    const { clock, open, stateDir } = world();
    for (const mode of ["enforce", "observe"]) {
      const gateway = await open(mode);
      await call(gateway, "run-7", "look", CANARY);
      await gateway.close();
      await clock.advance(1000);
    }
    rmSync(path.join(stateDir, "standing"), { recursive: true });
    const again = await open();
    const refused = await call(again, "ses_b", "look");
    expect(textOf(refused)).toContain("planted secret");
  });

  test("a session that was only observed before is locked out for what it did later", async () => {
    const { clock, open, stateDir } = world();
    for (const mode of ["observe", "enforce"]) {
      const gateway = await open(mode);
      await call(gateway, "run-7", "look", CANARY);
      await gateway.close();
      await clock.advance(1000);
    }
    rmSync(path.join(stateDir, "standing"), { recursive: true });
    const again = await open();
    const refused = await call(again, "ses_b", "look");
    expect(textOf(refused)).toContain("planted secret");
  });

  test("a journal without its start does not count as nothing", async () => {
    const { clock, open, stateDir } = world();
    const first = await open();
    await call(first, "ses_a", "look", CANARY);
    await first.close();
    const journal = await openFileJournal(
      path.join(stateDir, "slot-1", "journal"),
      { clock, logger: createLogger({ level: "error", clock, write() {} }) },
    );
    await journal.seal();
    await journal.archive({ to: path.join(stateDir, "old") });
    await journal.close();
    // The index is there, so nothing has to be read.
    await (await open()).close();
    rmSync(path.join(stateDir, "standing"), { recursive: true });
    await expect(open()).rejects.toThrow(/nobody knows who is locked out/);
  });

  test("while a gateway runs, everyone counts as locked out", async () => {
    const { open, stateDir } = world();
    const gateway = await open();
    expect((await call(gateway, "ses_a", "look")).isError).toBeUndefined();
    rmSync(path.join(stateDir, "standing"), { recursive: true });
    expect((await call(gateway, "ses_a", "look")).isError).toBe(true);
    // Something else in its place says nothing either.
    writeFileSync(path.join(stateDir, "standing"), "");
    expect((await call(gateway, "ses_a", "look")).isError).toBe(true);
  });

  test("an answer that cannot be recorded as read is not shown", async () => {
    const { open, stateDir } = world();
    const gateway = await open();
    await call(gateway, "run-7", "put");
    const standing = path.join(stateDir, "standing", "tainted");
    rmSync(standing, { recursive: true });
    mkdirSync(path.dirname(standing), { recursive: true });
    const result = await call(gateway, "run-8", "look");
    expect(result.isError).toBe(true);
    expect(textOf(result)).not.toContain("did look");
  });
});
