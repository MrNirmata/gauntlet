import { request as httpRequest } from "node:http";
import { describe, expect, onTestFinished, test } from "vitest";
import type { JsonObject } from "../../src/base/json.ts";
import { serveHttp } from "../../src/guard/http.ts";
import {
  Client,
  FakeServer,
  openGateway,
  text,
  textOf,
  tool,
} from "./support.ts";

const TOKENS = { ada: "a".repeat(32), bob: "b".repeat(32) };
const string = { type: "string" };

type Answer = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
};

// fetch does not let anyone set Host.
function send(
  url: string,
  method: string,
  headers: Record<string, string>,
  body = "",
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(url, { method, headers }, (response) => {
      let received = "";
      response.on("data", (chunk) => {
        received += String(chunk);
      });
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: received,
        }),
      );
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

async function served(config: JsonObject = {}, server = shop()) {
  const opened = await openGateway({
    servers: { shop: server },
    config: { http: { port: 0, tokens: TOKENS, ...config } },
  });
  const front = await serveHttp(opened.gateway);
  onTestFinished(() => front.close());
  return { ...opened, server, url: front.url };
}

function shop(): FakeServer {
  return new FakeServer([tool("look", { path: string })], {
    "tools/call": () => text("found"),
  });
}

const base = {
  authorization: `Bearer ${TOKENS.ada}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};
const rpc = (method: string, params: JsonObject = {}, id = 1): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });
const hello = rpc("initialize", {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "t", version: "1" },
});
const look = { name: "look", arguments: { path: "a" } };

describe("who is let in", () => {
  test("nobody without a token, and nobody with half of one", async () => {
    const { url } = await served();
    for (const given of [
      undefined,
      "",
      "Bearer",
      `Bearer ${TOKENS.ada.slice(1)}`,
      `Bearer ${TOKENS.ada}a`,
      `Basic ${TOKENS.ada}`,
      `Bearer ${TOKENS.ada} ${TOKENS.bob}`,
    ]) {
      const { authorization: _none, ...rest } = base;
      const headers =
        given === undefined ? rest : { ...rest, authorization: given };
      const answer = await send(url, "POST", headers, hello);
      expect(answer.status, String(given)).toBe(401);
      expect(answer.headers["www-authenticate"]).toContain("Bearer");
    }
    expect((await send(url, "POST", base, hello)).status).toBe(200);
  });

  // A name of an attacker that resolves to 127.0.0.1 reaches this port from
  // any page.
  test("no page of another site, under whatever name it reaches the port", async () => {
    const { url } = await served({ origins: ["https://good.test"] });
    const port = new URL(url).port;
    const cases: [Record<string, string>, number][] = [
      [{ host: "evil.test" }, 403],
      [{ host: `evil.test:${port}` }, 403],
      [{ host: `localhost.evil.test:${port}` }, 403],
      [{ host: `localhost:${port}` }, 200],
      [{ origin: "https://evil.test" }, 403],
      [{ origin: "null" }, 403],
      [{ origin: `http://127.0.0.1:${port}` }, 403],
      [{ origin: "https://good.test.evil.test" }, 403],
      [{ origin: "https://good.test" }, 200],
    ];
    for (const [headers, status] of cases) {
      const answer = await send(url, "POST", { ...base, ...headers }, hello);
      expect(answer.status, JSON.stringify(headers)).toBe(status);
    }
  });

  test("the server does not start open by accident", async () => {
    const { gateway } = await openGateway({ servers: { shop: shop() } });
    await expect(serveHttp(gateway)).rejects.toThrow(/tokens is empty/);
    const { gateway: wide } = await openGateway({
      servers: { shop: shop() },
      config: { http: { host: "0.0.0.0", port: 0 } },
    });
    await expect(serveHttp(wide, { open: true })).rejects.toThrow(/loopback/);
  });
});

describe("sessions", () => {
  test("belong to who opened them", async () => {
    const { url } = await served();
    const opened = await send(url, "POST", base, hello);
    const session = String(opened.headers["mcp-session-id"]);
    expect(session).toMatch(/^ses_/);
    const mine = { ...base, "mcp-session-id": session };
    const called = await send(url, "POST", mine, rpc("tools/call", look));
    expect(JSON.parse(called.body).result.content[0].text).toBe("found");
    const theirs = { ...mine, authorization: `Bearer ${TOKENS.bob}` };
    for (const method of ["POST", "GET", "DELETE"]) {
      const body = method === "POST" ? rpc("ping") : "";
      const answer = await send(url, method, theirs, body);
      expect(answer.status, method).toBe(404);
    }
    const none = await send(url, "POST", base, rpc("tools/call", look));
    expect(none.status).toBe(400);
    expect((await send(url, "DELETE", mine)).status).toBe(204);
    expect((await send(url, "POST", mine, rpc("ping"))).status).toBe(404);
  });

  test("send progress before the answer, in one stream", async () => {
    const server = new FakeServer([tool("look", { path: string })], {
      "tools/call": (params, stream) => {
        const { progressToken } = params._meta as JsonObject;
        for (const progress of [1, 2]) {
          stream.send({
            method: "notifications/progress",
            params: { progressToken: progressToken ?? null, progress },
          });
        }
        return text("found");
      },
    });
    const { url } = await served({}, server);
    const opened = await send(url, "POST", base, hello);
    const headers = {
      ...base,
      "mcp-session-id": String(opened.headers["mcp-session-id"]),
    };
    const params = { ...look, _meta: { progressToken: "mine" } };
    const answer = await send(url, "POST", headers, rpc("tools/call", params));
    expect(answer.headers["content-type"]).toBe("text/event-stream");
    const events = answer.body
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));
    const _meta = { "gauntlet/untrusted": true };
    expect(events.map((event) => event.params ?? event.id)).toEqual([
      { progress: 1, progressToken: "mine", _meta },
      { progress: 2, progressToken: "mine", _meta },
      1,
    ]);
  });
});

describe("requests without a session", () => {
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const headers = {
    ...base,
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "tools/call",
    "mcp-name": "look",
  };
  const body = rpc("tools/call", { ...look, _meta: meta });

  test("are answered when the headers say what the body says", async () => {
    const { url, server } = await served();
    const answer = await send(url, "POST", headers, body);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body).result).toMatchObject({
      resultType: "complete",
    });
    // A proxy that routes by a header would have let the other tool pass.
    for (const wrong of [
      { "mcp-name": "other" },
      { "mcp-method": "tools/list" },
      { "mcp-protocol-version": "2025-11-25" },
    ]) {
      const refused = await send(url, "POST", { ...headers, ...wrong }, body);
      expect(refused.status).toBe(400);
      expect(JSON.parse(refused.body).error.code).toBe(-32020);
    }
    expect(server.calls).toHaveLength(1);
  });

  test("get the status of the revision for what goes wrong", async () => {
    const { url } = await served();
    const ask = async (method: string, version = "2026-07-28") => {
      const params = {
        _meta: {
          ...meta,
          "io.modelcontextprotocol/protocolVersion": version,
        },
      };
      const { status, body: received } = await send(
        url,
        "POST",
        { ...headers, "mcp-method": method, "mcp-protocol-version": version },
        rpc(method, params),
      );
      return [status, JSON.parse(received).error?.code];
    };
    expect(await ask("no/such")).toEqual([404, -32601]);
    expect(await ask("tools/list", "2027-01-01")).toEqual([400, -32022]);
    expect(await ask("server/discover")).toEqual([200, undefined]);
  });
});

test("refuses a body that is not one JSON message", async () => {
  const { url } = await served();
  const wrong = { ...base, "content-type": "text/plain" };
  expect((await send(url, "POST", wrong, hello)).status).toBe(415);
  expect((await send(url, "POST", base, "{")).status).toBe(400);
  expect((await send(url, "POST", base, `[${hello}]`)).status).toBe(400);
  expect((await send(url, "PUT", base, hello)).status).toBe(405);
});

test("shows metrics to who has a token", async () => {
  const { url } = await served();
  const metrics = new URL("/metrics", url).href;
  expect((await send(metrics, "GET", {})).status).toBe(401);
  const answer = await send(metrics, "GET", base);
  expect(answer.body).toContain("gauntlet_guard_");
});

test.each(["legacy", "modern", "auto"])(
  "one gateway is a server to another, in the %s revision",
  async (protocol) => {
    const { url } = await served();
    const { gateway } = await openGateway({
      servers: { near: { fetch } },
      serverConfig: {
        url,
        protocol,
        headers: { authorization: `Bearer ${TOKENS.ada}` },
      },
    });
    const client = new Client(gateway);
    await client.start();
    expect(textOf(await client.call("look", { path: "a" }))).toBe("found");
  },
);
