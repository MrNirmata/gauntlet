import { describe, expect, test } from "vitest";
import { mcpToolset } from "../../src/guard/toolset.ts";
import type { Tool, ToolContext } from "../../src/runtime/types.ts";
import {
  dataOf,
  FakeServer,
  openGateway,
  policyFile,
  recordsOf,
  tempDir,
  text,
  tool,
  writes,
} from "./support.ts";

const string = { type: "string" };
const RULES = 'rule most { when tool in ["look", "put"] allow timeout 50ms }';

function context(
  idempotencyKey: string,
  runId = "r1",
  more: Partial<ToolContext> = {},
): ToolContext {
  return {
    runId,
    session: runId,
    untrusted: false,
    ...more,
    callId: idempotencyKey,
    idempotencyKey,
    signal: new AbortController().signal,
  };
}

async function toolset(dir = tempDir(), answers = true, rules = RULES) {
  const server = new FakeServer(
    [
      tool("look", { path: string }),
      tool("put", { path: string }, writes),
      tool("drop", { path: string }, writes),
    ],
    {
      "tools/call": ({ name }) =>
        answers ? text(`did ${name}`) : new Promise(() => {}),
    },
  );
  const { gateway } = await openGateway({
    dir,
    policy: policyFile(dir, rules),
    servers: { shop: server },
    // So that a session is clean until something else is read.
    serverConfig: { tools: { put: { trusted: true } } },
  });
  const tools = await mcpToolset({ gateway });
  const named = (name: string): Tool => {
    const found = tools.find((item) => item.spec.name === name);
    if (!found) throw new Error(`no ${name}`);
    return found;
  };
  return { dir, gateway, server, named };
}

describe("tools for the runtime", () => {
  test("count for a child run what its parent did and read", async () => {
    const { server, named } = await toolset(
      tempDir(),
      true,
      `rule put { when tool == "put" and not tainted allow limit 2 per 1h by session }`,
    );
    const put = (key: string, runId: string, more?: Partial<ToolContext>) =>
      named("put").execute({ path: "a" }, context(key, runId, more));
    const tree = { session: "r1" };
    expect((await put("a", "r1")).isError).toBe(false);
    expect((await put("b", "r1-1.1", tree)).isError).toBe(false);
    expect((await put("c", "r1-1.2", tree)).isError).toBe(true);
    // Something the gateway never saw, such as a web page.
    const read = await put("d", "r2", { untrusted: true });
    expect(read.isError).toBe(true);
    expect((await put("e", "r2-1.1", { session: "r2" })).isError).toBe(true);
    expect(server.calls).toHaveLength(2);
  });

  test("run through the same pipeline, and a run is a session", async () => {
    const { gateway, server, named } = await toolset();
    expect(named("look")).toMatchObject({ effect: "read", inDoubt: "retry" });
    expect(named("put")).toMatchObject({
      effect: "write",
      inDoubt: "reconcile",
    });
    const done = await named("look").execute({ path: "a" }, context("k1"));
    expect(done).toEqual({ text: "did look", isError: false, untrusted: true });
    const refused = await named("drop").execute({ path: "a" }, context("k2"));
    expect(refused.isError).toBe(true);
    expect(refused.untrusted).toBe(false);
    expect(server.calls).toHaveLength(1);
    const records = await recordsOf(gateway);
    expect(records.every((item) => item.stream === "guard:run-r1")).toBe(true);
    expect(dataOf(records, "call").map((call) => call.key)).toEqual([
      "k1",
      "k2",
    ]);
  });

  test("tell after a restart what became of a call", async () => {
    const before = await toolset();
    await before.named("put").execute({ path: "a" }, context("ran"));
    await before.gateway.close();
    const silent = await toolset(before.dir, false);
    const lost = await silent
      .named("put")
      .execute({ path: "a" }, context("lost"));
    expect(lost.isError).toBe(true);
    await silent.gateway.close();

    const after = await toolset(before.dir);
    const put = after.named("put");
    const reconcile = (key: string, run?: string) =>
      put.reconcile?.({ path: "a" }, context(key, run));
    expect(await reconcile("ran")).toMatchObject({ isError: false });
    expect(await reconcile("never")).toBeUndefined();
    // The key of another run is another call.
    expect(await reconcile("ran", "r2")).toBeUndefined();
    await expect(reconcile("lost")).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(after.server.calls).toEqual([]);
  });
});
