import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { systemClock } from "../../src/base/index.ts";
import {
  anthropicClient,
  type ClientOptions,
  type ModelClient,
  type ModelRequest,
  openAiChatClient,
  openAiResponsesClient,
} from "../../src/models/index.ts";

export type Answer = {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly chunks: readonly (string | Uint8Array)[];
  // Closes the socket after the last chunk and does not end the response.
  readonly drop?: boolean;
};

export type Seen = {
  readonly path: string;
  readonly headers: IncomingMessage["headers"];
  readonly text: string;
};

export type WireServer = {
  readonly url: string;
  readonly seen: Seen[];
  close(): Promise<void>;
};

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function serve(
  answer: (request: Seen, call: number) => Answer,
): Promise<WireServer> {
  const seen: Seen[] = [];
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const item = {
      path: request.url ?? "",
      headers: request.headers,
      text: Buffer.concat(parts).toString("utf8"),
    };
    seen.push(item);
    const {
      status = 200,
      headers = {},
      chunks,
      drop,
    } = answer(item, seen.length);
    response.writeHead(status, headers);
    response.flushHeaders();
    for (const chunk of chunks) {
      response.write(chunk);
      await turn();
    }
    if (drop) response.socket?.destroy();
    else response.end();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export const KEY = "sk-test-0123456789abcdefghij";

export const REQUEST: ModelRequest = {
  messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
  tools: [
    {
      name: "move",
      description: "Moves a file.",
      inputSchema: { type: "object" },
    },
  ],
  maxOutputTokens: 100,
};

// A reply before it is put into a wire format.
export type Said = {
  readonly text: string;
  readonly calls: readonly {
    readonly id: string;
    readonly name: string;
    readonly args: string;
  }[];
  readonly input: number;
  readonly cached: number;
  readonly output: number;
};

export type Format = {
  readonly name: "anthropic" | "chat" | "responses";
  client(url: string, more?: Partial<ClientOptions>): ModelClient;
  body(said: Said): string;
  // cut turns a text into the pieces it is streamed in.
  stream(said: Said, cut: (text: string) => string[]): string;
};

const options = (
  url: string,
  more?: Partial<ClientOptions>,
): ClientOptions => ({
  id: "test/model",
  model: "model",
  baseUrl: url,
  apiKey: KEY,
  fetch,
  clock: systemClock,
  ...more,
});

const sse = (events: readonly { readonly type: string }[]): string =>
  events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");

export const anthropic: Format = {
  name: "anthropic",
  client: (url, more) => anthropicClient(options(url, more)),
  body: (said) => {
    const blocks = [
      ...(said.text === ""
        ? []
        : [`{"type":"text","text":${JSON.stringify(said.text)}}`]),
      ...said.calls.map(
        (call) =>
          `{"type":"tool_use","id":${JSON.stringify(call.id)},"name":${JSON.stringify(call.name)},"input": ${call.args} }`,
      ),
    ];
    const stop = said.calls.length > 0 ? "tool_use" : "end_turn";
    return `{"id":"msg_1","type":"message","role":"assistant","model":"model-1","content":[${blocks.join(",")}],"stop_reason":"${stop}","stop_sequence":null,"usage":{"input_tokens":${said.input - said.cached},"cache_creation_input_tokens":0,"cache_read_input_tokens":${said.cached},"output_tokens":${said.output}}}`;
  },
  stream: (said, cut) => {
    const events: { type: string; [key: string]: unknown }[] = [
      {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "model-1",
          content: [],
          stop_reason: null,
          usage: {
            input_tokens: said.input - said.cached,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: said.cached,
            output_tokens: 1,
          },
        },
      },
      { type: "ping" },
    ];
    let index = 0;
    const block = (start: object, deltas: object[]): void => {
      events.push({ type: "content_block_start", index, content_block: start });
      for (const delta of deltas) {
        events.push({ type: "content_block_delta", index, delta });
      }
      events.push({ type: "content_block_stop", index });
      index += 1;
    };
    if (said.text !== "") {
      block(
        { type: "text", text: "" },
        cut(said.text).map((text) => ({ type: "text_delta", text })),
      );
    }
    for (const { id, name, args } of said.calls) {
      block(
        { type: "tool_use", id, name, input: {} },
        ["", ...cut(args)].map((partial_json) => ({
          type: "input_json_delta",
          partial_json,
        })),
      );
    }
    events.push(
      {
        type: "message_delta",
        delta: {
          stop_reason: said.calls.length > 0 ? "tool_use" : "end_turn",
          stop_sequence: null,
        },
        usage: { output_tokens: said.output },
      },
      { type: "message_stop" },
    );
    return sse(events);
  },
};

const chatUsage = (said: Said) => ({
  prompt_tokens: said.input,
  completion_tokens: said.output,
  total_tokens: said.input + said.output,
  prompt_tokens_details: { cached_tokens: said.cached },
});

export const chat: Format = {
  name: "chat",
  client: (url, more) =>
    openAiChatClient({ ...options(url, more), dialect: "openai" }),
  body: (said) =>
    JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion",
      model: "model-1",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: said.text === "" ? null : said.text,
            refusal: null,
            ...(said.calls.length > 0
              ? {
                  tool_calls: said.calls.map((call) => ({
                    id: call.id,
                    type: "function",
                    function: { name: call.name, arguments: call.args },
                  })),
                }
              : {}),
          },
          finish_reason: said.calls.length > 0 ? "tool_calls" : "stop",
        },
      ],
      usage: chatUsage(said),
    }),
  stream: (said, cut) => {
    const chunk = (choices: unknown[], usage: unknown = null): string =>
      `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model: "model-1", choices, usage })}\n\n`;
    const delta = (value: unknown, finish: string | null = null): string =>
      chunk([{ index: 0, delta: value, finish_reason: finish }]);
    return [
      delta({ role: "assistant", content: "" }),
      ...(said.text === ""
        ? []
        : cut(said.text).map((content) => delta({ content }))),
      ...said.calls.flatMap((call, index) => [
        delta({
          tool_calls: [
            {
              index,
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: "" },
            },
          ],
        }),
        ...cut(call.args).map((text) =>
          delta({ tool_calls: [{ index, function: { arguments: text } }] }),
        ),
      ]),
      delta({}, said.calls.length > 0 ? "tool_calls" : "stop"),
      chunk([], chatUsage(said)),
      "data: [DONE]\n\n",
    ].join("");
  },
};

const responseObject = (said: Said) => ({
  id: "resp_1",
  object: "response",
  status: "completed",
  model: "model-1",
  error: null,
  incomplete_details: null,
  output: [
    ...(said.text === ""
      ? []
      : [
          {
            type: "message",
            id: "item_text",
            role: "assistant",
            status: "completed",
            content: [
              { type: "output_text", text: said.text, annotations: [] },
            ],
          },
        ]),
    ...said.calls.map((call) => ({
      type: "function_call",
      id: `item_${call.id}`,
      call_id: call.id,
      name: call.name,
      arguments: call.args,
      status: "completed",
    })),
  ],
  usage: {
    input_tokens: said.input,
    input_tokens_details: { cached_tokens: said.cached },
    output_tokens: said.output,
    total_tokens: said.input + said.output,
  },
});

export const responses: Format = {
  name: "responses",
  client: (url, more) => openAiResponsesClient(options(url, more)),
  body: (said) => JSON.stringify(responseObject(said)),
  stream: (said, cut) => {
    const whole = responseObject(said);
    const events: { type: string; [key: string]: unknown }[] = [
      {
        type: "response.created",
        response: { ...whole, status: "in_progress", output: [], usage: null },
      },
    ];
    for (const [output_index, item] of whole.output.entries()) {
      const ids = { output_index, item_id: item.id };
      if ("arguments" in item) {
        const { arguments: args } = item;
        events.push(
          {
            type: "response.output_item.added",
            output_index,
            item: { ...item, arguments: "", status: "in_progress" },
          },
          ...cut(args).map((delta) => ({
            type: "response.function_call_arguments.delta",
            ...ids,
            delta,
          })),
          {
            type: "response.function_call_arguments.done",
            ...ids,
            arguments: args,
          },
        );
      } else {
        events.push(
          {
            type: "response.output_item.added",
            output_index,
            item: { ...item, content: [], status: "in_progress" },
          },
          ...cut(said.text).map((delta) => ({
            type: "response.output_text.delta",
            ...ids,
            content_index: 0,
            delta,
          })),
        );
      }
      events.push({ type: "response.output_item.done", output_index, item });
    }
    events.push({ type: "response.completed", response: whole });
    return sse(
      events.map((event, index) => ({ ...event, sequence_number: index })),
    );
  },
};

export const FORMATS = [anthropic, chat, responses] as const;

export const JSON_ANSWER = { "content-type": "application/json" };
export const SSE_ANSWER = {
  "content-type": "text/event-stream; charset=utf-8",
};
