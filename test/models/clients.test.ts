import { afterEach, describe, expect, it } from "vitest";
import { Prng } from "../../src/base/index.ts";
import {
  collect,
  type Fetch,
  type ModelClient,
  type ModelEvent,
  type ModelRequest,
  type ModelResponse,
} from "../../src/models/index.ts";
import { randomObject } from "./random-json.ts";
import {
  type Answer,
  anthropic,
  chat,
  FORMATS,
  type Format,
  JSON_ANSWER,
  REQUEST,
  responses,
  type Said,
  type Seen,
  SSE_ANSWER,
  serve,
  type WireServer,
} from "./wire-server.ts";

let server: WireServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const start = async (
  answer: (request: Seen, call: number) => Answer,
): Promise<WireServer> => {
  server = await serve(answer);
  return server;
};

const failsWith = (code: string, kind: string) =>
  expect.objectContaining({
    code,
    details: expect.objectContaining({ kind }),
  });

async function events(client: ModelClient): Promise<ModelEvent[]> {
  const all: ModelEvent[] = [];
  for await (const event of client.stream(REQUEST)) all.push(event);
  return all;
}

// What a caller that only listens to the events ends up with.
function heard(all: readonly ModelEvent[]) {
  let text = "";
  const calls = new Map<string, { name: string; args: string }>();
  for (const event of all) {
    if (event.type === "text") text += event.text;
    if (event.type === "tool-call-start") {
      calls.set(event.id, { name: event.name, args: "" });
    }
    if (event.type === "tool-call-delta") {
      const call = calls.get(event.id);
      if (!call) throw new Error("a delta came before its start");
      call.args += event.text;
    }
  }
  return {
    text,
    calls: [...calls].map(([id, call]) => ({ id, ...call })),
  };
}

const said = (response: ModelResponse) => ({
  text: response.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join(""),
  calls: response.content.flatMap((part) =>
    part.type === "tool-call"
      ? [{ id: part.id, name: part.name, args: part.rawArguments }]
      : [],
  ),
});

const cutter =
  (prng: Prng) =>
  (text: string): string[] => {
    const pieces: string[] = [];
    for (let from = 0; from < text.length; ) {
      const to = from + 1 + prng.int(12);
      pieces.push(text.slice(from, to));
      from = to;
    }
    return pieces;
  };

function slices(prng: Prng, text: string): Uint8Array[] {
  const wire = Buffer.from(text);
  const chunks: Uint8Array[] = [];
  for (let from = 0; from < wire.length; ) {
    const to = from + 1 + prng.int(200);
    chunks.push(wire.subarray(from, to));
    from = to;
  }
  return chunks;
}

const BROKEN = ['{"a":1,}', '{"a":', '```json\n{"a":1}\n```', '"{\\"a\\":1}"'];

function randomSaid(prng: Prng, format: Format): Said {
  const calls = Array.from({ length: prng.int(4) }, (_, index) => ({
    id: `call_${index}`,
    name: prng.pick(["move", "read_file"]),
    // The Messages API can hold only an object when it does not stream.
    args:
      format.name !== "anthropic" && prng.chance(0.3)
        ? prng.pick(BROKEN)
        : randomObject(prng, { duplicates: true }).trim(),
  }));
  const input = prng.int(10_000);
  return {
    text: prng.pick(["", "é漢🙂 done", "a\r\nb\u2028c", 'quote " and \\']),
    calls,
    input,
    cached: prng.int(input + 1),
    output: 1 + prng.int(500),
  };
}

describe.each(FORMATS)("$name client", (format) => {
  it("gives one response for a reply, streamed or not", async () => {
    let reply = randomSaid(new Prng(0), format);
    let prng = new Prng(0);
    const { url } = await start((request) =>
      JSON.parse(request.text).stream === true
        ? {
            headers: SSE_ANSWER,
            chunks: slices(prng, format.stream(reply, cutter(prng))),
          }
        : { headers: JSON_ANSWER, chunks: [format.body(reply)] },
    );
    const client = format.client(url);
    for (let seed = 0; seed < 60; seed += 1) {
      prng = new Prng(seed);
      reply = randomSaid(prng, format);
      const whole = await client.generate(REQUEST);
      const streamed = await events(client);
      const label = `seed ${seed}: ${JSON.stringify(reply)}`;
      const last = streamed.at(-1);
      expect(last?.type, label).toBe("done");
      if (last?.type !== "done") return;
      expect(last.response, label).toEqual(whole);
      const expected = { text: reply.text, calls: reply.calls };
      expect(said(whole), label).toEqual(expected);
      expect(heard(streamed), label).toEqual(expected);
      expect(whole.usage, label).toEqual({
        inputTokens: reply.input,
        outputTokens: reply.output,
        cachedInputTokens: reply.cached,
      });
      expect(whole.stop, label).toBe(
        reply.calls.length > 0 ? "tool-calls" : "end",
      );
    }
  });

  const recorded: Said = {
    text: "Ich räume auf 🙂",
    calls: [
      { id: "call_a", name: "move", args: '{"to": "ü/漢", "to":1.0}' },
      { id: "call_b", name: "move", args: "{}" },
    ],
    input: 20,
    cached: 4,
    output: 9,
  };

  it("reads a stream cut in two at every byte", async () => {
    const wire = Buffer.from(
      format.stream(recorded, (text) => text.match(/[\s\S]{1,9}/g) ?? []),
    );
    let at = 0;
    const { url } = await start(() => ({
      headers: SSE_ANSWER,
      chunks: [wire.subarray(0, at), wire.subarray(at)].filter(
        (chunk) => chunk.length > 0,
      ),
    }));
    const client = format.client(url);
    const expected = await events(client);
    expect(heard(expected)).toEqual({
      text: recorded.text,
      calls: recorded.calls,
    });
    for (at = 1; at < wire.length; at += 1) {
      expect(await events(client), `cut at ${at}`).toEqual(expected);
    }
  });

  it("fails on a stream that ends anywhere before its last event", async () => {
    const wire = Buffer.from(format.stream(recorded, (text) => [text]));
    const lastEvent = wire.lastIndexOf("\n\n", wire.length - 3) + 2;
    let at = 0;
    let drop = false;
    const { url } = await start(() => ({
      headers: SSE_ANSWER,
      chunks: at === 0 ? [] : [wire.subarray(0, at)],
      drop,
    }));
    const client = format.client(url);
    for (at = 0; at <= lastEvent; at += 13) {
      drop = false;
      await expect(events(client), `ended at ${at}`).rejects.toThrowError(
        failsWith("unavailable", "truncated-stream"),
      );
      drop = true;
      await expect(events(client), `dropped at ${at}`).rejects.toThrowError(
        failsWith("unavailable", "network"),
      );
    }
  });

  it("fails on a body that breaks off", async () => {
    const body = Buffer.from(format.body(recorded));
    const { url } = await start((_, call) => ({
      headers: JSON_ANSWER,
      chunks: [body.subarray(0, body.length / 2)],
      drop: call === 1,
    }));
    const client = format.client(url);
    await expect(client.generate(REQUEST)).rejects.toThrowError(
      failsWith("unavailable", "network"),
    );
    await expect(client.generate(REQUEST)).rejects.toThrowError(
      failsWith("unavailable", "protocol"),
    );
  });

  it("closes the connection when the caller stops reading", async () => {
    let cancelled = false;
    const wire = Buffer.from(format.stream(recorded, (text) => [...text]));
    const endless: Fetch = async () =>
      new Response(
        new ReadableStream({
          start: (controller) => controller.enqueue(wire.subarray(0, -40)),
          cancel: () => {
            cancelled = true;
          },
        }),
        { headers: SSE_ANSWER },
      );
    const client = format.client("http://127.0.0.1", { fetch: endless });
    for await (const event of client.stream(REQUEST)) {
      expect(event.type).toBe("text");
      break;
    }
    expect(cancelled).toBe(true);
  });

  it("ends with the reason of the caller when the signal aborts", async () => {
    const { url } = await start(() => ({
      headers: SSE_ANSWER,
      chunks: [format.stream(recorded, (text) => [text]).slice(0, -30)],
    }));
    const controller = new AbortController();
    const reading = (async () => {
      const client = format.client(url);
      for await (const _ of client.stream(REQUEST, controller.signal)) {
        controller.abort();
      }
    })();
    await expect(reading).rejects.toThrowError(
      expect.objectContaining({ code: "cancelled", retryable: false }),
    );
  });

  it("refuses a page where a stream should be", async () => {
    const { url } = await start(() => ({
      headers: { "content-type": "text/html" },
      chunks: ["<h1>Proxy login</h1>"],
    }));
    await expect(events(format.client(url))).rejects.toThrowError(
      /content type text\/html: <h1>Proxy login/,
    );
  });

  it("does not follow a redirect", async () => {
    const { url, seen } = await start(() => ({
      status: 307,
      headers: { location: "/elsewhere" },
      chunks: [],
    }));
    await expect(format.client(url).generate(REQUEST)).rejects.toThrowError(
      failsWith("invalid-config", "redirect"),
    );
    expect(seen).toHaveLength(1);
  });

  it("refuses an extraBody field that it writes itself", () => {
    expect(() =>
      format.client("http://127.0.0.1", { extraBody: { stream: true } }),
    ).toThrowError(/extraBody cannot set "stream"/);
  });
});

const HISTORY: ModelRequest = {
  messages: [
    { role: "system", content: [{ type: "text", text: "Be brief." }] },
    { role: "user", content: [{ type: "text", text: "Move it." }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Moving." },
        {
          type: "tool-call",
          id: "c1",
          name: "move",
          rawArguments: '{"a": 1.0}',
        },
        { type: "tool-call", id: "c2", name: "move", rawArguments: '{"a":1,}' },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool-result",
          id: "c1",
          name: "move",
          text: "ok",
          isError: false,
        },
        {
          type: "tool-result",
          id: "c2",
          name: "move",
          text: "bad",
          isError: true,
        },
        { type: "text", text: "Go on." },
      ],
    },
  ],
  tools: [
    {
      name: "move",
      description: "Moves a file.",
      inputSchema: { type: "object", properties: { a: { type: "number" } } },
    },
  ],
  maxOutputTokens: 64,
  metadata: { run: "r-1" },
};

async function sent(
  format: Format,
  request: ModelRequest,
  stream: boolean,
): Promise<Seen> {
  const reply = { text: "ok", calls: [], input: 1, cached: 0, output: 1 };
  const { url, seen } = await start(() =>
    stream
      ? { headers: SSE_ANSWER, chunks: [format.stream(reply, (t) => [t])] }
      : { headers: JSON_ANSWER, chunks: [format.body(reply)] },
  );
  const client = format.client(url);
  await (stream ? collect(client, request) : client.generate(request));
  const [first] = seen;
  if (!first) throw new Error("nothing was sent");
  return first;
}

const SCHEMA = HISTORY.tools[0]?.inputSchema;

describe("request bodies", () => {
  it("writes a Messages request", async () => {
    const { path, headers, text } = await sent(anthropic, HISTORY, true);
    expect(path).toBe("/v1/messages");
    expect(headers["anthropic-version"]).toBe("2026-10-21");
    expect(headers.authorization).toMatch(/^Bearer sk-test/);
    expect(text).toContain('"input":{"a": 1.0}');
    expect(JSON.parse(text)).toEqual({
      model: "model",
      max_tokens: 64,
      stream: true,
      system: [{ type: "text", text: "Be brief." }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Move it." }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Moving." },
            { type: "tool_use", id: "c1", name: "move", input: { a: 1 } },
            {
              type: "tool_use",
              id: "c2",
              name: "move",
              input: { INVALID_JSON: '{"a":1,}' },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "c1", content: "ok" },
            {
              type: "tool_result",
              tool_use_id: "c2",
              content: "bad",
              is_error: true,
            },
            { type: "text", text: "Go on." },
          ],
        },
      ],
      tools: [
        {
          name: "move",
          description: "Moves a file.",
          input_schema: SCHEMA,
          eager_input_streaming: true,
        },
      ],
    });
  });

  it("writes a Chat Completions request", async () => {
    const request = { ...HISTORY, temperature: 0, seed: 7 };
    const { path, text } = await sent(chat, request, true);
    expect(path).toBe("/chat/completions");
    expect(JSON.parse(text)).toEqual({
      model: "model",
      max_completion_tokens: 64,
      temperature: 0,
      seed: 7,
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Move it." },
        {
          role: "assistant",
          content: "Moving.",
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "move", arguments: '{"a": 1.0}' },
            },
            {
              id: "c2",
              type: "function",
              function: { name: "move", arguments: '{"a":1,}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: "ok" },
        { role: "tool", tool_call_id: "c2", content: "bad" },
        { role: "user", content: "Go on." },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "move",
            description: "Moves a file.",
            parameters: SCHEMA,
          },
        },
      ],
    });
  });

  it("writes a Responses request that leaves nothing at the provider", async () => {
    const { path, text } = await sent(responses, HISTORY, false);
    expect(path).toBe("/responses");
    expect(JSON.parse(text)).toEqual({
      model: "model",
      max_output_tokens: 64,
      store: false,
      input: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Move it." },
        { role: "assistant", content: "Moving." },
        {
          type: "function_call",
          call_id: "c1",
          name: "move",
          arguments: '{"a": 1.0}',
        },
        {
          type: "function_call",
          call_id: "c2",
          name: "move",
          arguments: '{"a":1,}',
        },
        { type: "function_call_output", call_id: "c1", output: "ok" },
        { type: "function_call_output", call_id: "c2", output: "bad" },
        { role: "user", content: "Go on." },
      ],
      tools: [
        {
          type: "function",
          name: "move",
          description: "Moves a file.",
          parameters: SCHEMA,
          strict: false,
        },
      ],
    });
  });

  it("refuses a temperature the API version does not take", async () => {
    const client = anthropic.client("http://127.0.0.1");
    await expect(
      client.generate({ ...REQUEST, temperature: 0 }),
    ).rejects.toThrowError(/refuses temperature/);
  });
});

// A client that is given these events or this body, without a socket.
const fed = (format: Format, data: readonly unknown[]): ModelClient =>
  format.client("http://127.0.0.1", {
    fetch: async (_, init) =>
      String(init.body).includes('"stream":true')
        ? new Response(
            data
              .map((item) =>
                typeof item === "string"
                  ? `data: ${item}\n\n`
                  : `data: ${JSON.stringify(item)}\n\n`,
              )
              .join(""),
            { headers: SSE_ANSWER },
          )
        : Response.json(data[0]),
  });

const messageStart = {
  type: "message_start",
  message: { model: "m", usage: { input_tokens: 5, output_tokens: 1 } },
};
const toolStart = {
  type: "content_block_start",
  index: 0,
  content_block: { type: "tool_use", id: "t", name: "move", input: {} },
};
const piece = (partial_json: string) => ({
  type: "content_block_delta",
  index: 0,
  delta: { type: "input_json_delta", partial_json },
});
const stopWith = (stop_reason: string) => [
  {
    type: "message_delta",
    delta: { stop_reason },
    usage: { output_tokens: 3 },
  },
  { type: "message_stop" },
];

describe("Messages streams", () => {
  it("adds cache reads and writes to the input tokens", async () => {
    const response = await fed(anthropic, [
      {
        content: [],
        stop_reason: "end_turn",
        usage: {
          input_tokens: 5,
          cache_creation_input_tokens: 70,
          cache_read_input_tokens: 600,
          output_tokens: 1,
        },
      },
    ]).generate(REQUEST);
    expect(response.usage).toEqual({
      inputTokens: 675,
      cachedInputTokens: 600,
      cacheWriteInputTokens: 70,
      outputTokens: 1,
    });
  });

  it("refuses an answer that leaves out a token count", async () => {
    const whole = { content: [], stop_reason: "end_turn" };
    for (const usage of [{}, { input_tokens: 5 }, { output_tokens: 1 }]) {
      await expect(
        fed(anthropic, [{ ...whole, usage }]).generate(REQUEST),
        JSON.stringify(usage),
      ).rejects.toThrowError(/how many tokens/);
    }
    // The count in message_start is not the count of the answer.
    await expect(
      collect(
        fed(anthropic, [
          messageStart,
          { type: "message_delta", delta: { stop_reason: "end_turn" } },
          { type: "message_stop" },
        ]),
        REQUEST,
      ),
    ).rejects.toThrowError(/how many tokens/);
  });

  it("keeps a call that max_tokens cut, and does not say tool-calls", async () => {
    const response = await collect(
      fed(anthropic, [
        messageStart,
        toolStart,
        piece('{"path":"/et'),
        ...stopWith("max_tokens"),
      ]),
      REQUEST,
    );
    expect(response.stop).toBe("length");
    expect(said(response).calls[0]?.args).toBe('{"path":"/et');
  });

  it("takes {} for a call that streams no arguments, in the events too", async () => {
    const all = await events(
      fed(anthropic, [
        messageStart,
        toolStart,
        piece(""),
        { type: "content_block_stop", index: 0 },
        ...stopWith("tool_use"),
      ]),
    );
    expect(heard(all).calls).toEqual([{ id: "t", name: "move", args: "{}" }]);
    const last = all.at(-1);
    expect(last?.type === "done" && said(last.response).calls).toEqual(
      heard(all).calls,
    );
  });

  it("refuses a call that was left open by a finished message", async () => {
    await expect(
      events(
        fed(anthropic, [
          messageStart,
          toolStart,
          piece('{"path":"/et'),
          ...stopWith("tool_use"),
        ]),
      ),
    ).rejects.toThrowError(/never closed/);
  });

  it("skips events and blocks it does not know", async () => {
    const all = await events(
      fed(anthropic, [
        messageStart,
        { type: "something_new", index: 9 },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "secret plan" },
        },
        { type: "content_block_stop", index: 0 },
        ...stopWith("end_turn"),
      ]),
    );
    expect(all).toHaveLength(1);
    expect(JSON.stringify(all)).not.toContain("secret plan");
  });

  it("does not offer the calls of a message to discard", async () => {
    const response = await collect(
      fed(anthropic, [
        messageStart,
        toolStart,
        piece("{}"),
        { type: "content_block_stop", index: 0 },
        ...stopWith("schema_enforcement_failed"),
      ]),
      REQUEST,
    );
    expect(response.stop).toBe("other");
  });

  it("reports an overload in the middle of a stream as one", async () => {
    const all: ModelEvent[] = [];
    const reading = (async () => {
      const client = fed(anthropic, [
        messageStart,
        toolStart,
        piece('{"a"'),
        {
          type: "error",
          error: { type: "overloaded_error", message: "Overloaded" },
        },
      ]);
      for await (const event of client.stream(REQUEST)) all.push(event);
    })();
    await expect(reading).rejects.toThrowError(
      expect.objectContaining({
        code: "unavailable",
        retryable: true,
        details: expect.objectContaining({ kind: "overloaded" }),
      }),
    );
    expect(all).toHaveLength(2);
  });
});

const delta = (value: unknown, finish_reason: string | null = null) => ({
  choices: [{ index: 0, delta: value, finish_reason }],
});
const callDelta = (call: object) => delta({ tool_calls: [call] });
const chatEnd = [
  { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } },
  "[DONE]",
];

describe("Chat Completions streams", () => {
  it("keeps two calls apart whose pieces alternate", async () => {
    const response = await collect(
      fed(chat, [
        callDelta({ index: 1, id: "b", function: { name: "two" } }),
        callDelta({ index: 0, id: "a", function: { name: "one" } }),
        callDelta({ index: 1, function: { arguments: '{"n":' } }),
        callDelta({ index: 0, function: { arguments: "{}" } }),
        callDelta({ index: 1, function: { arguments: "2}" } }),
        delta({}, "tool_calls"),
        ...chatEnd,
      ]),
      REQUEST,
    );
    expect(said(response).calls).toEqual([
      { id: "a", name: "one", args: "{}" },
      { id: "b", name: "two", args: '{"n":2}' },
    ]);
  });

  it("takes an id and a name that are repeated on every chunk", async () => {
    const chunk = (text: string) =>
      callDelta({
        index: 0,
        id: "a",
        function: { name: "one", arguments: text },
      });
    const response = await collect(
      fed(chat, [chunk("{"), chunk("}"), delta({}, "stop"), ...chatEnd]),
      REQUEST,
    );
    expect(response.stop).toBe("tool-calls");
    expect(said(response).calls).toEqual([
      { id: "a", name: "one", args: "{}" },
    ]);
  });

  it("does not join two calls a server sent under one index", async () => {
    await expect(
      events(
        fed(chat, [
          callDelta({ id: "a", function: { name: "one", arguments: "{}" } }),
          callDelta({ id: "b", function: { name: "one", arguments: "{}" } }),
          delta({}, "tool_calls"),
          ...chatEnd,
        ]),
      ),
    ).rejects.toThrowError(/changed its id/);
  });

  it("reads an error object that takes the place of a chunk", async () => {
    await expect(
      events(
        fed(chat, [
          delta({ content: "par" }),
          { error: { code: 502, message: "Provider disconnected" } },
        ]),
      ),
    ).rejects.toThrowError(
      expect.objectContaining({ code: "unavailable", retryable: true }),
    );
  });

  it("calls a refusal and a content filter a refusal", async () => {
    const body = (message: object, finish_reason: string) =>
      fed(chat, [
        {
          choices: [{ message, finish_reason }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        },
      ]).generate(REQUEST);
    const refused = await body({ content: null, refusal: "No." }, "stop");
    expect(refused.stop).toBe("refusal");
    expect(said(refused).text).toBe("No.");
    const filtered = await body({ content: "Wel" }, "content_filter");
    expect(filtered.stop).toBe("refusal");
  });

  it("does not make up usage that is missing", async () => {
    await expect(
      events(fed(chat, [delta({ content: "a" }, "stop"), "[DONE]"])),
    ).rejects.toThrowError(/no usage/);
  });
});

describe("Responses streams", () => {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const call = (args: string) => ({
    type: "function_call",
    id: "fc",
    call_id: "c",
    name: "move",
    arguments: args,
  });

  it("refuses arguments that differ from what was streamed", async () => {
    await expect(
      events(
        fed(responses, [
          {
            type: "response.output_item.added",
            output_index: 0,
            item: call(""),
          },
          {
            type: "response.function_call_arguments.delta",
            output_index: 0,
            delta: '{"a":1}',
          },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: call('{"a":2}'),
          },
        ]),
      ),
    ).rejects.toThrowError(/not what was streamed/);
  });

  it("refuses a last event that leaves out a streamed call", async () => {
    await expect(
      events(
        fed(responses, [
          {
            type: "response.output_item.added",
            output_index: 1,
            item: call('{"a":1}'),
          },
          {
            type: "response.completed",
            response: {
              status: "completed",
              usage,
              output: [
                {
                  type: "message",
                  content: [{ type: "output_text", text: "" }],
                },
              ],
            },
          },
        ]),
      ),
    ).rejects.toThrowError(/left out a part/);
  });

  it("tells an incomplete response from a failed one", async () => {
    const response = (value: object) => ({ output: [], usage, ...value });
    const cut = await fed(responses, [
      response({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      }),
    ]).generate(REQUEST);
    expect(cut.stop).toBe("length");
    const failed = response({
      status: "failed",
      error: { code: "rate_limit_exceeded", message: "Slow down" },
    });
    await expect(
      fed(responses, [failed]).generate(REQUEST),
    ).rejects.toThrowError(failsWith("unavailable", "rate-limit"));
    await expect(
      events(fed(responses, [{ type: "response.failed", response: failed }])),
    ).rejects.toThrowError(failsWith("unavailable", "rate-limit"));
  });
});
