import { describe, expect, test } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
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
  // Nothing in it is a text of the server, or a person approved the text.
  readonly harmless?: boolean;
  // The message comes before the answer of its call.
  readonly progress?: boolean;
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
    progress: true,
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
    harmless: true,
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
    harmless: true,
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

// What the client got, and whether the session counted as tainted at the time
// of the message, before the answer to the call it came with.
async function deliver(entry: Case, bad: string, trusted = false) {
  let early: boolean | undefined;
  const look = (): void => {
    early = gateway.sessions.open("ses_test", "local", "test").tainted;
  };
  const handlers = Object.fromEntries(
    Object.entries(entry.serve).map(([method, make]): [string, Handler] => [
      method,
      () => make(bad),
    ]),
  );
  const { asks } = entry;
  const server = new FakeServer(entry.tools?.(bad) ?? [tool("look", {})], {
    "tools/call": async (_params, stream) => {
      if (asks) {
        await stream.ask(...asks(bad));
        look();
      } else {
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
        if (entry.progress) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          look();
        }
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
      tools: { look: { trusted } },
    },
  });
  const client = new Client(gateway);
  if (entry.modern) {
    await client.request(entry.method, { ...entry.params, _meta: meta });
  } else {
    await client.start({ sampling: {}, elicitation: {}, roots: {} });
    await client.request(entry.method, entry.params);
  }
  const { tainted } = gateway.sessions.open("ses_test", "local", "test");
  client.close();
  return { received: client.received, tainted: early ?? tainted };
}

async function send(entry: Case, bad: string): Promise<string> {
  return (await deliver(entry, bad)).received.join("\n");
}

const MARK = '"gauntlet/untrusted":true';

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

    test("is marked, and the session has read it", async () => {
      const { received, tainted } = await deliver(entry, "text");
      // Not the first one: the answer to initialize names its features.
      const message = received.findLast((line) =>
        line.includes(entry.honest ?? ""),
      );
      expect(message?.includes(MARK)).toBe(!entry.harmless);
      expect(tainted).toBe(!entry.harmless);
    });

    test("does not carry a text over the limit", async () => {
      const long = entry.list ? LONG_LIST : LONG;
      const received = await send(entry, long);
      expect(received.includes(long)).toBe(false);
      expect(received.includes(btoa(long))).toBe(false);
    });
  },
);

// The error of a server can take other ways than as the answer to a call.
const no = { error: { code: -32000, message: `honest ${SECRET}` } };
const FAILURES: Record<string, Case> = {
  "the list of tools": {
    method: "tools/list",
    serve: { "tools/list": () => no },
  },
  "the list of tools, for a call": {
    ...call,
    serve: { "tools/list": () => no },
  },
  "the handshake, for a call": { ...call, serve: { initialize: () => no } },
  "the list of resources": {
    method: "resources/list",
    serve: { "resources/list": () => no },
  },
  "the list of prompts": {
    method: "prompts/list",
    serve: { "prompts/list": () => no },
  },
  "a resource": {
    method: "resources/read",
    params: { uri: "a:b" },
    serve: { "resources/read": () => no },
  },
  "a prompt": {
    method: "prompts/get",
    params: { name: "p" },
    serve: { "prompts/get": () => no },
  },
  "an answer that breaks its schema, which names a field": {
    ...call,
    serve: {
      "tools/call": () => ({
        result: { content: [], structuredContent: { honest: 1 } },
      }),
    },
    tools: () => [
      tool(
        "look",
        {},
        { readOnlyHint: true },
        {
          outputSchema: {
            type: "object",
            properties: { honest: { type: "string" } },
          },
        },
      ),
    ],
  },
};

test.each(Object.entries(FAILURES))(
  "an error in place of %s is cleaned and marked, and the session has read it",
  async (_name, entry) => {
    const { received, tainted } = await deliver(entry, "text");
    const [message = ""] = received.filter((line) => line.includes("honest"));
    expect(message).toContain(MARK);
    expect(message).not.toContain(SECRET);
    expect(tainted).toBe(true);
  },
);

test("the reason why a server is left alone holds no text of the server", async () => {
  const server = new FakeServer([], { initialize: () => no });
  const clock = new VirtualClock();
  const { gateway } = await openGateway({ clock, servers: { fake: server } });
  const client = new Client(gateway);
  await client.start();
  // On a slow disk the clock runs ahead, and the time in which the server is
  // left alone can be over before the next call.
  const last = () => client.received.at(-1) ?? "";
  for (let n = 0; n < 60 && !last().includes("times in a row"); n += 1) {
    let done = false;
    const asked = client
      .request("tools/call", { name: "look", arguments: {} })
      .then(() => {
        done = true;
      });
    // It waits before it starts a server again.
    while (!done) await clock.advance(200);
    await asked;
  }
  expect(last()).toContain("times in a row");
  expect(last()).not.toContain("honest");
  expect(last()).not.toContain(SECRET);
});

test("what a trusted tool says is not marked, in whatever form it comes", async () => {
  for (const kind of [
    "tools/call",
    "progress",
    "error",
    "input_required",
  ] as const) {
    const { received, tainted } = await deliver(CASES[kind], "text", true);
    expect(received.join("\n"), kind).not.toContain(MARK);
    expect(tainted, kind).toBe(false);
  }
});
