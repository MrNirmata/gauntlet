import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { JsonObject } from "../../src/base/json.ts";
import type { Gateway } from "../../src/guard/gateway.ts";
import {
  Client,
  dataOf,
  FakeServer,
  openGateway,
  policyFile,
  recordsOf,
  tempDir,
  text,
  textOf,
  tool,
  writes,
} from "./support.ts";

// A call takes time on its way: a person thinks, the disk is slow, the server
// has no place free. What was true at the start can have changed by then.

const CANARY = "canary-7f3d91c2";
const string = { type: "string" };

type World = {
  readonly client: Client;
  readonly gateway: Gateway;
  readonly server: FakeServer;
  readonly lockFile: string;
};

const CHANGES: Record<string, (world: World) => Promise<void>> = {
  "a planted secret was sent by another call": async ({ client }) => {
    await client.call("look", { path: CANARY });
  },
  "the session read something and the policy minds": async ({ client }) => {
    await client.call("look", { path: "a" });
  },
  "the pin of the tool was taken back": async ({ lockFile }) => {
    const lock = JSON.parse(readFileSync(lockFile, "utf8"));
    delete lock.servers.shop.tools.put;
    writeFileSync(lockFile, JSON.stringify(lock));
  },
  "the definition of the tool changed": async ({ gateway, server }) => {
    server.tools = server.tools.map((item) => ({ ...item, title: "New" }));
    await gateway.catalog.reload("shop");
  },
  "the session was closed": async ({ gateway }) => {
    gateway.sessions.close("ses_test");
  },
};

const RULES = `
  rule look { when tool == "look" allow }
  rule hold { when tool == "hold" allow }
  rule put { when tool == "put" and not tainted `;

async function world(rule: string, wait = "0s") {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = new FakeServer(
    [
      tool("look", { path: string }),
      tool("hold", {}),
      tool("put", { path: string }, writes),
    ],
    {
      "tools/call": async ({ name }) => {
        if (name === "hold") await held;
        return text(`did ${name}`);
      },
    },
  );
  const dir = tempDir();
  const { gateway, setup } = await openGateway({
    dir,
    policy: policyFile(dir, `${RULES} ${rule} }`),
    servers: { shop: server },
    config: { canaries: [CANARY], approvals: { wait, expires: "10m" } },
    serverConfig: {
      maxConcurrent: 2,
      tools: { hold: { trusted: true }, put: { trusted: true } },
    },
  });
  const client = new Client(gateway);
  await client.start();
  await client.request("tools/list");
  const puts = (): JsonObject[] =>
    server.calls.filter(({ name }) => name === "put");
  return {
    ...{ client, gateway, server, lockFile: setup.lockFile, release, puts },
  };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  expect(condition()).toBe(true);
}

// How a refusal reaches the client: as a result, or for a closed session as
// an error.
async function refusal(waiting: Promise<JsonObject>): Promise<string> {
  return waiting.then(
    (result) => {
      expect(result.isError).toBe(true);
      return textOf(result);
    },
    (error: unknown) => String(error),
  );
}

describe.each(Object.entries(CHANGES))("when %s", (_name, change) => {
  test("a call that a person approved after that does not go out", async () => {
    const at = await world('ask "it writes"', "1m");
    const waiting = refusal(at.client.call("put", { path: "a" }));
    await until(() => at.gateway.approvals.list().length === 1);
    await change(at);
    const [view] = at.gateway.approvals.list();
    await at.gateway.approvals.decide(view?.id ?? "", true, "me");
    await waiting;
    expect(at.puts()).toEqual([]);
  });

  test("a call whose record is being written does not go out", async () => {
    const at = await world("allow");
    const { ledger } = at.gateway;
    const write = ledger.write.bind(ledger);
    ledger.write = async (records) => {
      await write(records);
      const mine = records.some(
        ({ type, data }) =>
          type === "call" && "tool" in data && data.tool === "put",
      );
      if (!mine) return;
      ledger.write = write;
      await change(at);
    };
    await refusal(at.client.call("put", { path: "a" }));
    expect(at.puts()).toEqual([]);
    const outcomes = dataOf(await recordsOf(at.gateway), "outcome");
    expect(outcomes.map(({ ran }) => ran)).toContain("no");
  });

  test("a call that waits for a place at the server does not go out", async () => {
    const at = await world("allow");
    const holding = at.client.call("hold");
    await until(() => at.server.calls.length === 1);
    // The second place, which the change may need, is taken after it.
    const { upstreams } = at.gateway;
    const upstream = upstreams.get("shop");
    if (!upstream) throw new Error("no server");
    const request = upstream.request.bind(upstream);
    let arrived = (): void => {};
    const there = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let go = (): void => {};
    const free = new Promise<void>((resolve) => {
      go = resolve;
    });
    upstream.request = async (method, params, options) => {
      if (params.name === "put") {
        arrived();
        await free;
      }
      return request(method, params, options);
    };
    const waiting = refusal(at.client.call("put", { path: "a" }));
    await there;
    await change(at);
    go();
    await waiting;
    expect(at.puts()).toEqual([]);
    at.release();
    await holding.catch(() => {});
  });
});

test("the approval of a call that did not go out is left for the next one", async () => {
  const at = await world('ask "it writes"', "1m");
  const waiting = refusal(at.client.call("put", { path: "a" }));
  await until(() => at.gateway.approvals.list().length === 1);
  const lock = readFileSync(at.lockFile, "utf8");
  await CHANGES["the pin of the tool was taken back"]?.(at);
  const [view] = at.gateway.approvals.list();
  await at.gateway.approvals.decide(view?.id ?? "", true, "me");
  expect(await waiting).toContain("not approved");
  writeFileSync(at.lockFile, lock);
  expect(textOf(await at.client.call("put", { path: "a" }))).toBe("did put");
  // Once.
  void at.client.call("put", { path: "a" }).catch(() => {});
  await until(() => at.gateway.approvals.list().length === 1);
  expect(at.puts()).toHaveLength(1);
});
