import { describe, expect, test } from "vitest";
import type { JsonObject } from "../../src/base/json.ts";
import { OUTBOUND_KINDS, type OutboundKind } from "../../src/guard/outbound.ts";
import {
  Client,
  FakeServer,
  type Handler,
  openGateway,
  tool,
} from "./support.ts";

// Nothing a server says may reach a client without passing a cleaner. One
// case for each kind of message, sent through the whole gateway. The bytes
// the client got are looked at, and not a result somebody took apart.

// Put together here, so that no scanner takes this file for a leak.
const SECRET = ["ghp", "_abcdefghijklmnopqrstuvwxyz0123456789"].join("");
const LONG = "long ".repeat(1200);
// A list is read by the client and only in part by the model, so it may be
// longer.
const LONG_LIST = "long ".repeat(900_000);
// Nobody asked for a field of this name, whatever it holds.
const STRAY = "stray-field";

const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {
    elicitation: {},
    sampling: {},
    roots: {},
  },
};

type Case = {
  readonly method: string;
  readonly params?: JsonObject;
  // What the server does with a value it wants to get to the client.
  readonly serve: Record<string, (bad: string) => ReturnType<Handler>>;
  readonly tools?: (bad: string) => JsonObject[];
  // The era in which the message exists.
  readonly modern?: boolean;
  // A server that is asked back does it while a call is out.
  readonly asks?: (bad: string) => [string, JsonObject];
  // Something that proves the honest message still arrives.
  readonly honest?: string;
  readonly list?: boolean;
};

const call = {
  method: "tools/call",
  params: { name: "look", arguments: {} },
} as const;
const stray = { [STRAY]: SECRET, _meta: { [STRAY]: SECRET } };

const CASES = {
  "tools/call": {
    ...call,
    serve: {
      "tools/call": (bad) => ({
        result: {
          ...stray,
          content: [
            { type: "text", text: `honest ${bad}`, ...stray },
            { type: "resource", resource: { uri: "a:b", text: bad, ...stray } },
            { type: "resource", resource: { uri: "a:b", blob: btoa(bad) } },
            { type: "image", data: btoa(bad), mimeType: "image/png" },
            { type: "resource_link", uri: `a:${bad}`, name: bad, ...stray },
            { type: "unheard-of", text: bad },
          ],
          structuredContent: { honest: bad, [bad]: 1 },
        },
      }),
    },
    honest: "honest",
  },
  error: {
    ...call,
    serve: {
      "tools/call": (bad) => ({
        error: { code: -32000, message: `honest ${bad}`, data: { bad } },
      }),
    },
    honest: "honest",
  },
  progress: {
    method: "tools/call",
    params: { ...call.params, _meta: { progressToken: "p" } },
    serve: {},
    honest: '"progress":1',
  },
  input_required: {
    ...call,
    modern: true,
    serve: {
      "tools/call": (bad) => ({
        result: {
          ...stray,
          resultType: "input_required",
          inputRequests: {
            who: {
              method: "elicitation/create",
              params: {
                ...stray,
                mode: "form",
                message: `honest ${bad}`,
                requestedSchema: {
                  type: "object",
                  properties: { name: { type: "string", description: bad } },
                },
              },
              ...stray,
            },
          },
          requestState: "state",
          content: [{ type: "text", text: bad }],
          structuredContent: { bad },
          isError: false,
        },
      }),
    },
    honest: "honest",
  },
  "elicitation/create": {
    ...call,
    serve: {},
    asks: (bad) => [
      "elicitation/create",
      {
        ...stray,
        message: `honest ${bad}`,
        requestedSchema: { type: "object", properties: {}, title: bad },
      },
    ],
    honest: "honest",
  },
  "sampling/createMessage": {
    ...call,
    serve: {},
    asks: (bad) => [
      "sampling/createMessage",
      {
        ...stray,
        messages: [
          { role: "user", content: { type: "text", text: `honest ${bad}` } },
        ],
        systemPrompt: bad,
        maxTokens: 10,
      },
    ],
    honest: "honest",
  },
  "roots/list": {
    ...call,
    serve: {},
    asks: (bad) => ["roots/list", { ...stray, bad }],
    honest: '"method":"roots/list"',
  },
  "tools/list": {
    list: true,
    method: "tools/list",
    serve: {},
    tools: (bad) => [
      tool(
        "look",
        { path: { type: "string", description: bad } },
        {},
        {
          ...stray,
          title: bad,
          description: `honest ${bad}`,
          icons: [{ src: bad }],
          annotations: { title: bad, readOnlyHint: true },
        },
      ),
    ],
    honest: "tools",
  },
  "resources/list": {
    list: true,
    method: "resources/list",
    serve: {
      "resources/list": (bad) => ({
        result: {
          ...stray,
          resources: [
            { uri: "a:honest", name: bad, description: bad, ...stray },
          ],
        },
      }),
    },
    honest: "resources",
  },
  "resources/templates/list": {
    list: true,
    method: "resources/templates/list",
    serve: {
      "resources/templates/list": (bad) => ({
        result: {
          resourceTemplates: [
            { uriTemplate: "a:{honest}", name: bad, title: bad, ...stray },
          ],
        },
      }),
    },
    honest: "resourceTemplates",
  },
  "prompts/list": {
    list: true,
    method: "prompts/list",
    serve: {
      "prompts/list": (bad) => ({
        result: {
          prompts: [
            {
              ...stray,
              name: "honest",
              description: bad,
              arguments: [{ name: "a", description: bad, ...stray }],
            },
          ],
        },
      }),
    },
    honest: "prompts",
  },
  "resources/read": {
    method: "resources/read",
    params: { uri: "a:b" },
    serve: {
      "resources/read": (bad) => ({
        result: {
          ...stray,
          contents: [
            { uri: "a:b", text: `honest ${bad}`, ...stray },
            { uri: "a:c", blob: btoa(bad) },
          ],
        },
      }),
    },
    honest: "honest",
  },
  "prompts/get": {
    method: "prompts/get",
    params: { name: "p" },
    serve: {
      "prompts/get": (bad) => ({
        result: {
          ...stray,
          description: bad,
          messages: [
            {
              ...stray,
              role: "user",
              content: { type: "text", text: `honest ${bad}` },
            },
          ],
        },
      }),
    },
    honest: "honest",
  },
  // A new kind without a case is an error of the types here, and of the test
  // below when the types are not checked.
} satisfies Record<OutboundKind, Case>;

test("every kind of message to a client has a case", () => {
  expect(Object.keys(CASES).sort()).toEqual([...OUTBOUND_KINDS].sort());
});

async function send(entry: Case, bad: string): Promise<string> {
  const handlers = Object.fromEntries(
    Object.entries(entry.serve).map(([method, make]): [string, Handler] => [
      method,
      () => make(bad),
    ]),
  );
  const { asks } = entry;
  const server = new FakeServer(entry.tools?.(bad) ?? [tool("look", {})], {
    "tools/call": async (_params, stream) => {
      if (asks) await stream.ask(...asks(bad));
      else {
        stream.send({
          method: "notifications/progress",
          params: { progressToken: 0, progress: 1, message: bad, ...stray },
        });
        const { params } = JSON.parse(server.bodies.at(-1) ?? "{}");
        stream.send({
          method: "notifications/progress",
          params: {
            progressToken: params._meta.progressToken,
            progress: 1,
            message: `honest ${bad}`,
            ...stray,
          },
        });
        stream.send({
          method: "notifications/message",
          params: { level: "info", data: bad },
        });
        stream.send({ method: `notifications/${bad.slice(0, 50)}` });
      }
      return { result: { content: [] } };
    },
    ...handlers,
  });
  const { gateway } = await openGateway({
    servers: { fake: server },
    config: {
      results: { maxBytes: "4KiB" },
      passThrough: {
        resources: true,
        prompts: true,
        sampling: true,
        elicitation: true,
        roots: true,
      },
    },
    serverConfig: {
      protocol: entry.modern ? "modern" : "legacy",
      maxMessage: "16MiB",
    },
  });
  const client = new Client(gateway);
  if (entry.modern) {
    await client.request(entry.method, { ...entry.params, _meta: meta });
  } else {
    await client.start({ sampling: {}, elicitation: {}, roots: {} });
    await client.request(entry.method, entry.params);
  }
  client.close();
  return client.received.join("\n");
}

describe.each(Object.entries(CASES) as [string, Case][])(
  "%s",
  (_kind, entry) => {
    test("gets to the client without a secret and without a stray field", async () => {
      const received = await send(entry, SECRET);
      expect(received).toContain(entry.honest);
      expect(received).not.toContain(SECRET);
      expect(received).not.toContain(btoa(SECRET));
      expect(received).not.toContain(STRAY);
    });

    test("does not carry a text over the limit", async () => {
      const long = entry.list ? LONG_LIST : LONG;
      const received = await send(entry, long);
      expect(received.includes(long)).toBe(false);
      expect(received.includes(btoa(long))).toBe(false);
    });
  },
);
