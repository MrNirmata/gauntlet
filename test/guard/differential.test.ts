import { expect, test } from "vitest";
import type { Json, JsonObject } from "../../src/base/json.ts";
import { parseJsonAt } from "../../src/base/strict-json.ts";
import {
  Client,
  dataOf,
  FakeServer,
  openGateway,
  recordsOf,
  text,
  tool,
} from "./support.ts";

// What is checked is what is sent. Each line below means one thing to one
// parser and another thing to the next. Whatever the gateway makes of it, the
// server gets bytes that every parser reads alike, and they hold the values
// the policy was asked about.

const EVIL = "/etc/passwd";
const line = (params: string, more = ""): string =>
  `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":${params}${more}}`;

const REFUSED: Record<string, string> = {
  "a path given twice": line(
    `{"name":"read","arguments":{"path":"ok","path":"${EVIL}"}}`,
  ),
  "a path given twice, once escaped": line(
    `{"name":"read","arguments":{"path":"ok","p\\u0061th":"${EVIL}"}}`,
  ),
  "arguments given twice": line(
    `{"name":"read","arguments":{"path":"ok"},"arguments":{"path":"${EVIL}"}}`,
  ),
  "params given twice": line(
    `{"name":"read","arguments":{"path":"ok"}}`,
    `,"params":{"name":"read","arguments":{"path":"${EVIL}"}}`,
  ),
  "a path in capitals beside it": line(
    `{"name":"open","arguments":{"path":"ok","PATH":"${EVIL}"}}`,
  ),
  "a path with a long s beside it": line(
    `{"name":"open","arguments":{"sort":"ok","\u017fort":"${EVIL}"}}`,
  ),
  "a prototype that holds a path": line(
    `{"name":"open","arguments":{"__proto__":{"path":"${EVIL}"}}}`,
  ),
  "a prototype further down": line(
    `{"name":"open","arguments":{"a":[{"__proto__":{"path":"${EVIL}"}}]}}`,
  ),
  "an argument the schema does not list": line(
    `{"name":"read","arguments":{"path":"ok","file":"${EVIL}"}}`,
  ),
  "a comment that hides a path": line(
    `{"name":"read","arguments":{"path":"ok"/*,"path":"${EVIL}"*/}}`,
  ),
  "a path cut by half a character": line(
    `{"name":"read","arguments":{"path":"ok\\udc00/../../etc"}}`,
  ),
  "a line in a line": line(`{"name":"read","arguments":{"path":"ok"}}`).concat(
    line(`{"name":"read","arguments":{"path":"${EVIL}"}}`),
  ),
};

const TAKEN: Record<string, readonly [string, JsonObject]> = {
  "names in capitals around the arguments": [
    line(
      `{"name":"read","NAME":"open","arguments":{"path":"ok"},"Arguments":{"path":"${EVIL}"}}`,
      `,"Params":{"path":"${EVIL}"}`,
    ),
    { path: "ok" },
  ],
  "a path with escapes": [
    line('{"name":"read","arguments":{"path":"\\u006f\\u006b\\u002f\\u0061"}}'),
    { path: "ok/a" },
  ],
  "a path with a line separator and a line break": [
    line('{"name":"read","arguments":{"path":"a\\u2028b\\nc"}}'),
    { path: "a\u2028b\nc" },
  ],
  "a number in another spelling": [
    line('{"name":"open","arguments":{"size":1E2}}'),
    { size: 100 },
  ],
  "names that are numbers": [
    line('{"name":"open","arguments":{"2":"b","1":"a"}}'),
    { "1": "a", "2": "b" },
  ],
};

async function send(raw: string) {
  const server = new FakeServer(
    [
      tool("read", { path: { type: "string" } }),
      { ...tool("open", {}), inputSchema: { type: "object" } },
    ],
    { "tools/call": () => text("done") },
  );
  const { gateway } = await openGateway({ servers: { fake: server } });
  const client = new Client(gateway);
  await client.start();
  const answer = await client.raw(raw);
  return { server, answer, records: await recordsOf(gateway) };
}

test.each(Object.entries(REFUSED))(
  "does not send on %s",
  async (_name, raw) => {
    const { server, answer } = await send(raw);
    expect(server.calls).toEqual([]);
    const refused =
      answer?.error !== undefined ||
      (answer?.result as JsonObject | undefined)?.isError === true;
    expect(refused).toBe(true);
  },
);

test.each(Object.entries(TAKEN))(
  "sends %s in one spelling",
  async (_name, [raw, args]) => {
    const { server, records } = await send(raw);
    const [sent] = server.calls;
    expect(sent?.name).toBeOneOf(["read", "open"]);
    expect(sent?.arguments).toEqual(args);
    const [recorded] = dataOf(records, "call");
    expect(recorded?.args as Json).toEqual(args);
    const body = server.bodies.at(-1) ?? "";
    expect(body).not.toContain(EVIL);
    expect(body).not.toMatch(/[\n\r]/);
    // A parser that takes the first of two equal names and one that takes
    // the last agree when there are none.
    expect(
      parseJsonAt(body, {
        allowTrailingCommas: false,
        rejectDuplicateKeys: true,
        maxDepth: 100,
      }).ok,
    ).toBe(true);
  },
);
