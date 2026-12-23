# Models

`src/models` talks to model providers. A `ModelClient` has `generate`,
`stream`, and `cost`. The agent runtime and the eval runner see only that type,
so a provider, a script, and a recording are the same to them.

There is no SDK in it. `fetch` is passed in.

The wire formats follow the public API references of Anthropic and OpenAI as
they were on 2026-12-23. The tests speak them over a local HTTP server. No test
calls a live API, and none of the clients has been run against one.

## Configuration

```ts
import { Prng, systemClock } from "@mrnirmata/gauntlet/base";
import { modelFromConfig, resilientClient } from "@mrnirmata/gauntlet/models";

const deps = { fetch, clock: systemClock };
const model = resilientClient(
  modelFromConfig("anthropic/claude-opus-5-6", process.env, deps),
  { clock: systemClock, prng: new Prng(1), requestsPerMinute: 50 },
);
```

A spec is a string or an object with these fields.

| Field                 | Meaning                                                              |
| --------------------- | -------------------------------------------------------------------- |
| `model`               | `<provider>/<model>`. The model is everything after the first slash. |
| `baseUrl`             | Where the API is. Required for `openai-compatible`.                  |
| `apiKeyEnv`           | The name of the variable that holds the key.                         |
| `api`                 | `chat` or `responses`, for the two OpenAI providers.                 |
| `apiVersion`          | The `anthropic-version` header.                                      |
| `eagerInputStreaming` | `false` for a proxy that refuses the field.                          |
| `allowHttp`           | Allows a key over plain HTTP to another machine.                     |
| `extraBody`           | Fields to add to each request, such as `reasoning`.                  |

| Provider            | API                                                    | Key                                |
| ------------------- | ------------------------------------------------------ | ---------------------------------- |
| `anthropic`         | Messages, version `2026-10-21`                         | `ANTHROPIC_API_KEY`                |
| `openai`            | Responses, or Chat Completions with `api: "chat"`      | `OPENAI_API_KEY`                   |
| `openai-compatible` | Chat Completions, or Responses with `api: "responses"` | none, unless `apiKeyEnv` names one |

`openai-compatible` is for servers that copy the OpenAI format: vLLM, SGLang,
Ollama, OpenRouter. It sends `max_tokens`, which those servers know. The base
URL includes the version, as in `http://localhost:8000/v1`.

A key never goes into a spec. A spec with a field that is not in the table is
refused. A `baseUrl` for `anthropic` or `openai` needs an `apiKeyEnv` next to
it, so the key of a provider does not go to another host by default. A redirect
is an error and is not followed.

### What a provider does not take

- `temperature` with the Messages API. Version `2026-10-21` refuses it for every
  model. The client refuses it before the call. `apiVersion: "2023-06-01"` lets
  it through for the models that still take it.
- `seed` with the Messages and the Responses API. Neither has the field. It is
  not sent, and nothing reports that.
- `isError` of a tool result with the OpenAI APIs. They have no field for it.
  The text of the result has to say that the call failed.
- `metadata`. It is for the caller and is never sent.

The Responses client sends `store: false` and keeps no state at the provider.
It sends `strict: false` for each tool. Without that the API rewrites the schema
and holds the model to it.

## Raw arguments

`rawArguments` is the text of the arguments. No client parses it, repairs it,
or prints it again. Duplicate keys, `1.0`, a trailing comma, and a Markdown
fence arrive as they were sent. The deltas of a streamed call, joined, are equal
to its `rawArguments`.

Whose text it is depends on the API.

| Call                                       | Text                                                                                                              |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| OpenAI, both APIs, `generate` and `stream` | What the API sends as the argument string.                                                                        |
| Anthropic, `stream`                        | What the model wrote, by the account of the API reference. The client asks for this with `eager_input_streaming`. |
| Anthropic, `generate`                      | The slice of the response body. The API parsed the model's text and printed it.                                   |

It does not hold in these cases.

- Anthropic, `generate`. The API has parsed the arguments before the body exists.
  A duplicate key or invalid JSON can be gone by then. Use `collect(client,
  request)` where the exact text matters. It runs a stream to its end and returns
  the response.
- Anthropic, `stream`, with `eagerInputStreaming: false`. The API then buffers
  and checks each value before it sends it.
- Anthropic, a call with no argument text. The stream sends nothing for it, and
  the client puts in the `{}` that the API sent when the call began. A response
  that was cut off keeps the empty text.
- A compatible server that sends an object where the format has a string. The
  client keeps the slice of the body.
- A compatible server that parses tool calls out of the text of the model. What
  it sends is what its parser made.

A call with invalid arguments also has to go back to the model as history. The
OpenAI APIs take a string, and get the text as it is. The Messages API takes an
object, and several compatible servers parse the string. For those, text that is
not one JSON object, or that has a duplicate key, is sent as
`{"INVALID_JSON": "<text>"}`.

Reasoning is not kept. The types have no part for it, so thinking blocks and
reasoning items are dropped, and the next request goes out without them. The
model does not see its earlier reasoning.

## Errors

Every error is a `GauntletError`. `details.kind` says what happened.

| `kind`               | From                                                | Code               | Retried |
| -------------------- | --------------------------------------------------- | ------------------ | ------- |
| `rate-limit`         | 429                                                 | `unavailable`      | yes     |
| `overloaded`         | 503, 529, or in a stream                            | `unavailable`      | yes     |
| `server`             | other 5xx                                           | `unavailable`      | yes     |
| `server-timeout`     | 408, 504                                            | `timeout`          | yes     |
| `conflict`           | 409                                                 | `conflict`         | yes     |
| `network`            | no answer, or a broken connection                   | `unavailable`      | yes     |
| `truncated-stream`   | a stream without its last event                     | `unavailable`      | yes     |
| `protocol`           | a response that is not in the format                | `unavailable`      | yes     |
| `quota`              | 402, or a 429 for a spent budget                    | `limit-exceeded`   | no      |
| `context-length`     | 400                                                 | `limit-exceeded`   | no      |
| `request-too-large`  | 413                                                 | `limit-exceeded`   | no      |
| `response-too-large` | more than 64 MiB, or an event over 16 Mi characters | `limit-exceeded`   | no      |
| `auth`               | 401, 403                                            | `denied`           | no      |
| `not-found`          | 404                                                 | `not-found`        | no      |
| `bad-request`        | other 4xx                                           | `invalid-argument` | no      |
| `redirect`           | 3xx                                                 | `invalid-config`   | no      |

An `x-should-retry` header is followed over this table. `details.retryAfterMs`
comes from `retry-after-ms`, or from `retry-after` in seconds or as a date.

Anthropic and several compatible servers say only in the message that a prompt
is too long. `context-length` then depends on the wording. When they change it,
the error becomes `bad-request`.

A response without usage is a `protocol` error. Zero in its place would switch
off every limit on tokens and cost.

The text of a provider is cut at 500 characters. The API key is replaced first,
in the message and in each detail. A key with fewer than 8 characters is taken
for a placeholder and is not replaced. A key that the provider encodes in some
way other than JSON escapes is not found.

## Retries

`resilientClient` wraps a client. Defaults are in brackets.

- `retry` (4 attempts, 250 ms doubling to 10 s, full jitter). Only errors that
  can be retried are. A wait the provider asks for replaces the computed one,
  and up to `baseMs` is added so that callers do not come back together. A
  provider that asks for more than `maxRetryAfterMs` (60 s) is not asked again.
- `totalMs` (10 min) covers the call with its waits and attempts.
- `firstByteMs` (2 min) and `idleMs` (1 min) are for one attempt of a stream.
  Any byte counts, a ping too. `generate` has only `totalMs`, because the API is
  silent until it is done.
- `maxConcurrent` (8) and `maxQueued` (1000). One more call fails with
  `queue-full`.
- `requestsPerMinute` and `tokensPerMinute` (off). Tokens are charged before the
  call, as a third of the bytes of the request plus `maxOutputTokens`. The usage
  of the response corrects the charge.
- `breaker` (5 failures in a row, open for 30 s, 1 probe). A request the
  provider refuses counts as an answer. A rate limit counts as neither.
- `fallbacks`. The next client is asked when the last attempt fails with an
  error that can be retried, or with `quota`. It is not asked for a request that
  is wrong or a key that is refused.

Limits and breakers are kept for each client, and live in this process.

Nothing is retried after the first event reached the caller. The error then has
`details.outputDelivered`. `generate` delivers nothing before the end, so it can
always be retried. A retry can be billed twice: a provider may have finished a
response that never arrived.

`onMetric` gets one record for each attempt, retry, fallback, and change of a
breaker.

## Prices

`src/models/prices.json` has US dollars for a million tokens, with the page and
the day each entry was read. All of them are from the price pages of Anthropic
and OpenAI on 2026-12-23. Prices change. Pass `prices` to use another table.

`cost` is `undefined` when the model is not in the table, when the prompt is
longer than its last tier, or when it has no price for a kind of token in the
usage. It is also `undefined` with a `baseUrl`, or with an `extraBody` field that
may change the price, unless `prices` is passed.

A model id has to match exactly. An alias and its dated id are two entries.

Give `cost` the usage of one response. A tier goes by the length of one prompt,
and tokens written to a cache are counted in `cacheWriteInputTokens`, which the
`Usage` type does not have. A sum of usages loses both, and its cost is wrong.
Add up costs. Cache writes are priced at the shortest lifetime on the page.

## Tests and evals

`ScriptedModel` answers from a list or a function. Faults go by the number of the
call: an error, a stream that is cut, or a delay before each event.

`RecordingModel` writes each response to `<digest>.json`. The digest covers the
model id and the request without `metadata`. `ReplayModel` reads them back.
Asked for a request that has no recording, or more often than it was recorded,
it fails with `not-found`. With `onMiss` it asks that client. Errors are not
recorded.

A recorder replaces the `secrets` it is given, text in the shape of a known kind
of key, and a string under a name such as `password`, in the request and in the
response. The digest is made before that, so the
replay finds the file. A cassette with `redacted: true` does not replay exactly
what the model said. A secret that is encoded, split over two strings, or not
listed is written as it is. Look at a cassette before you commit it.

`FaultyModel` breaks a share of the tool calls the way models do.

| Fault                   | Arguments still parse |
| ----------------------- | --------------------- |
| `truncated-json`        | no                    |
| `trailing-comma`        | no                    |
| `duplicate-key`         | no                    |
| `markdown-fence`        | no                    |
| `string-encoded`        | yes                   |
| `unknown-tool`          | yes                   |
| `hallucinated-argument` | yes                   |
| `wrong-type`            | yes                   |
| `repeated-call`         | yes                   |

`onInject` gets the call before and after. The fault depends on the seed and the
request, so it is the same in any order of trials. A call whose arguments were
broken already is left alone. The faults are made up from kinds of mistakes, and
their shares say nothing about how often a model makes them.
