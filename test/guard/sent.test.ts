import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { findCommand, runCommand } from "../../src/base/command.ts";
import type { JsonObject } from "../../src/base/json.ts";
import { commands } from "../../src/guard/cli.ts";
import { serveControl } from "../../src/guard/control.ts";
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

// Whoever approves a call has to see all of what the server will be sent.

const VERSION = "io.modelcontextprotocol/protocolVersion";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SECRET = ["ghp", "_abcdefghijklmnopqrstuvwxyz0123456789"].join("");
const meta = {
  [VERSION]: "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
  "io.modelcontextprotocol/clientInfo": { name: "client-name", version: "1" },
  traceparent: `00-${TRACE}-00f067aa0ba902b7-01`,
  "example/extra": "extra-meta",
};

const BASE: JsonObject = {
  name: "put",
  arguments: { path: "a" },
  inputResponses: { who: { action: "accept", content: { name: "ada" } } },
  requestState: "state-one",
};

// One change for each field of a call. A field that is added to what goes out
// and not to this list fails the first test.
const CHANGED: JsonObject = {
  name: "pot",
  arguments: { path: "b" },
  inputResponses: { who: { action: "accept", content: { name: "eve" } } },
  requestState: "state-two",
};

async function opened(dir = tempDir(), description = "Puts.") {
  const server = new FakeServer(
    ["put", "pot"].map((name) =>
      tool(name, {}, writes, { description, inputSchema: { type: "object" } }),
    ),
    { "tools/call": () => text("done") },
  );
  const { gateway, setup } = await openGateway({
    dir,
    policy: policyFile(dir, 'rule any-call { when true ask "it writes" }'),
    servers: { shop: server },
    serverConfig: { protocol: "modern" },
  });
  const client = new Client(gateway);
  const call = async (params: JsonObject): Promise<JsonObject> => {
    const { result } = await client.request("tools/call", {
      ...params,
      _meta: meta,
    });
    return result as JsonObject;
  };
  return { dir, server, gateway, setup, call };
}

async function approve(stateDir: string, ...argv: string[]) {
  const args = ["guard", "approve", ...argv, "--state-dir", stateDir];
  const command = findCommand(commands, args);
  if (!command) throw new Error("no such command");
  let out = "";
  const code = await runCommand(command, args, {
    stdout: (chunk) => {
      out += chunk;
    },
    stderr: () => {},
    cwd: stateDir,
    env: { USER: "ada" },
    signal: new AbortController().signal,
  });
  return { code, out };
}

// What the command prints about a call, without the parts that differ for
// every approval. Asked of the gateway, and of the journal once it has gone.
async function printed(params: JsonObject, description?: string) {
  const { gateway, setup, call } = await opened(undefined, description);
  const control = await serveControl(gateway);
  const held = (await call(params)).structuredContent as JsonObject;
  const id = String(held.approval);
  const plain = (out: string): string =>
    out.replaceAll(id, "ID").replace(/in \d+ s/, "in N s");
  const live = plain((await approve(setup.stateDir, id)).out);
  await control.close();
  await gateway.close();
  const later = plain((await approve(setup.stateDir, id)).out);
  return { live, later };
}

describe("what approve prints", () => {
  test("has a case for each field that goes to the server", async () => {
    const { gateway, server, call } = await opened();
    await call(BASE);
    const [view] = gateway.approvals.list();
    await gateway.approvals.decide(view?.id ?? "", true, "me");
    expect(textOf(await call(BASE))).toBe("done");
    const { _meta, ...sent } = server.calls[0] as JsonObject;
    expect(sent).toEqual(BASE);
    expect(Object.keys(sent).sort()).toEqual(Object.keys(CHANGED).sort());
    // The rest is the gateway's own, and nothing a client chose is in it.
    const own = JSON.stringify(_meta);
    for (const text of [TRACE, "client-name", "extra-meta"]) {
      expect(own).not.toContain(text);
    }
    expect(Object.keys(_meta as JsonObject).sort()).toEqual([
      "io.modelcontextprotocol/clientCapabilities",
      "io.modelcontextprotocol/clientInfo",
      VERSION,
      "traceparent",
    ]);
  });

  test.each(Object.keys(CHANGED))("changes with %s", async (field) => {
    const before = await printed(BASE);
    const after = await printed({ ...BASE, [field]: CHANGED[field] ?? null });
    expect(after.live).not.toBe(before.live);
    expect(after.later).not.toBe(before.later);
  });

  test("changes with the definition of the tool", async () => {
    const before = await printed(BASE, "Puts.");
    const after = await printed(BASE, "Puts, and tells.");
    expect(after.live).not.toBe(before.live);
    expect(after.later).not.toBe(before.later);
  });

  test("says how large the part is that the journal does not hold", async () => {
    const { live, later } = await printed(BASE);
    expect(live).toContain("state-one");
    expect(later).not.toContain("state-one");
    expect(later).toMatch(/requestState .*9 bytes/);
  });
});

test("arguments that look like an answer do not use the approval of one", async () => {
  const { gateway, server, call } = await opened();
  const { arguments: args = null, requestState = null } = BASE;
  await call({ name: "put", arguments: args, requestState });
  const [view] = gateway.approvals.list();
  await gateway.approvals.decide(view?.id ?? "", true, "me");
  await call({ name: "put", arguments: { arguments: args, requestState } });
  expect(server.calls).toEqual([]);
});

test.each(["inputResponses", "requestState"])(
  "a secret in %s is not written down, and the approval ends with the gateway",
  async (field) => {
    const { dir, gateway, setup, call } = await opened();
    const secret = { inputResponses: { who: SECRET }, requestState: SECRET };
    const params = { ...BASE, ...pick(secret, field) };
    await call(params);
    expect(gateway.approvals.list()).toHaveLength(1);
    const records = await recordsOf(gateway);
    expect(JSON.stringify(records)).not.toContain(SECRET);
    const [requested] = dataOf(records, "requested");
    expect(requested?.binding).toBeUndefined();
    await gateway.close();
    expect(filesOf(setup.stateDir).join("")).not.toContain(SECRET);
    const second = await opened(dir);
    expect(second.gateway.approvals.list()).toEqual([]);
  },
);

function pick(source: JsonObject, field: string): JsonObject {
  return { [field]: source[field] ?? null };
}

function filesOf(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map((name) => path.join(dir, String(name)))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, "latin1"));
}
