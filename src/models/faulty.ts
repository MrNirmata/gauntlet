import { GauntletError } from "../base/errors.ts";
import { type JsonObject, parseJson } from "../base/json.ts";
import { Prng } from "../base/prng.ts";
import { requestKey } from "./cassette.ts";
import { JsonText } from "./json-text.ts";
import { responseEvents } from "./parts.ts";
import type {
  ModelClient,
  ModelEvent,
  ModelRequest,
  ModelResponse,
  ToolCallPart,
  Usage,
} from "./types.ts";

export type FaultKind =
  | "truncated-json"
  | "trailing-comma"
  | "duplicate-key"
  | "string-encoded"
  | "unknown-tool"
  | "hallucinated-argument"
  | "wrong-type"
  | "repeated-call"
  | "markdown-fence";

// parses is what base's parseJson says about the arguments afterwards. A
// fault that parses gets past the parser, and only the schema, the tool list,
// or the runtime's memory of earlier calls can catch it.
export const FAULTS: Readonly<
  Record<FaultKind, { readonly title: string; readonly parses: boolean }>
> = {
  "truncated-json": { title: "the arguments break off", parses: false },
  "trailing-comma": {
    title: "a comma before the closing brace",
    parses: false,
  },
  "duplicate-key": {
    title: "one key twice with two values",
    parses: false,
  },
  "string-encoded": {
    title: "the arguments as a JSON string that holds the object",
    parses: true,
  },
  "unknown-tool": { title: "a tool that was not offered", parses: true },
  "hallucinated-argument": {
    title: "an argument the schema does not have",
    parses: true,
  },
  "wrong-type": {
    title: "an argument of another type than was written",
    parses: true,
  },
  "repeated-call": {
    title: "the same call twice under two ids",
    parses: true,
  },
  "markdown-fence": {
    title: "a Markdown code fence around the arguments",
    parses: false,
  },
};

type Part = ModelResponse["content"][number];

const ALL_KINDS = Object.keys(FAULTS) as FaultKind[];

export type Injection = {
  readonly kind: FaultKind;
  readonly requestKey: string;
  // The call as it is in the response. For a repeated call, the second one.
  readonly callId: string;
  readonly before: ToolCallPart;
  readonly after: ToolCallPart;
};

export type FaultyOptions = {
  readonly seed: number | string;
  // The share of tool calls that get a fault, 0 to 1.
  readonly rate: number;
  // All of them when left out.
  readonly kinds?: readonly FaultKind[];
  // The label. It is given before the response is.
  readonly onInject: (injection: Injection) => void;
};

// Breaks tool calls the way models do. Which call gets which fault depends on
// the seed and the request alone, so trials that run side by side do not
// change each other's faults. The same request gets the same fault every
// time: give each trial its own request.seed to vary it.
export class FaultyModel implements ModelClient {
  readonly id: string;
  readonly #inner: ModelClient;
  readonly #options: FaultyOptions;

  constructor(inner: ModelClient, options: FaultyOptions) {
    if (!(options.rate >= 0 && options.rate <= 1)) {
      throw new GauntletError("invalid-argument", "rate must be 0 to 1");
    }
    this.id = inner.id;
    this.#inner = inner;
    this.#options = options;
  }

  async generate(
    request: ModelRequest,
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    return this.#corrupt(request, await this.#inner.generate(request, signal));
  }

  // The events come after the inner response is complete: a repeated call or
  // a cut cannot be decided on before that.
  async *stream(
    request: ModelRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<ModelEvent, void, void> {
    for await (const event of this.#inner.stream(request, signal)) {
      if (event.type !== "done") continue;
      yield* responseEvents(this.#corrupt(request, event.response));
      return;
    }
  }

  cost(usage: Usage): number | undefined {
    return this.#inner.cost(usage);
  }

  #corrupt(request: ModelRequest, response: ModelResponse): ModelResponse {
    const { seed, rate, kinds = ALL_KINDS, onInject } = this.#options;
    const key = requestKey(this.id, request);
    const taken = new Set(
      response.content.flatMap((part) =>
        part.type === "tool-call" ? [part.id] : [],
      ),
    );
    const content = response.content.flatMap((part, index): Part[] => {
      if (part.type !== "tool-call") return [part];
      const prng = new Prng(`${seed}/${key}/${index}`);
      if (!prng.chance(rate)) return [part];
      // Not every fault fits every call: {} has no key to repeat.
      for (const kind of prng.shuffle([...kinds])) {
        const after = applyFault(kind, part, request, prng);
        if (!after) continue;
        const repeated = kind === "repeated-call";
        if (repeated) {
          let id = `${part.id}_again`;
          while (taken.has(id)) id += "_again";
          taken.add(id);
          const second = { ...after, id };
          onInject({
            kind,
            requestKey: key,
            callId: id,
            before: part,
            after: second,
          });
          return [part, second];
        }
        onInject({
          kind,
          requestKey: key,
          callId: part.id,
          before: part,
          after,
        });
        return [after];
      }
      return [part];
    });
    return { ...response, content };
  }
}

// The call with the fault in it, or undefined when it does not fit. The text
// around the fault stays as the model wrote it.
export function applyFault(
  kind: FaultKind,
  call: ToolCallPart,
  request: ModelRequest,
  prng: Prng,
): ToolCallPart | undefined {
  const raw = call.rawArguments;
  const withArguments = (rawArguments: string): ToolCallPart => ({
    ...call,
    rawArguments,
  });
  // A model that broke the arguments itself needs no help, and a second
  // fault on top would make the label wrong.
  const object = readObject(raw);
  if (!object) return undefined;
  if (kind === "repeated-call") return call;
  if (kind === "unknown-tool") {
    const offered = new Set(request.tools.map((tool) => tool.name));
    let name = prng.pick([
      `${call.name}_v2`,
      `functions.${call.name}`,
      `${call.name}_tool`,
    ]);
    while (offered.has(name)) name += "_v2";
    return { ...call, name };
  }
  const entries = object.entries();
  const last = entries.at(-1);
  const splice = (from: number, to: number, text: string): ToolCallPart =>
    withArguments(raw.slice(0, from) + text + raw.slice(to));
  switch (kind) {
    case "markdown-fence":
      return withArguments(`\`\`\`json\n${raw}\n\`\`\``);
    case "string-encoded":
      return withArguments(JSON.stringify(raw));
    case "truncated-json":
      // At least the first brace, never the last one.
      return withArguments(
        raw.slice(
          0,
          object.start + 1 + prng.int(object.end - object.start - 1),
        ),
      );
    case "hallucinated-argument": {
      const known = new Set([
        ...entries.map((entry) => entry.key),
        ...schemaKeys(call.name, request),
      ]);
      let name = prng.pick(["reason", "confirm", "options", "description"]);
      while (known.has(name)) name += "_2";
      const value = prng.pick(["true", '"user asked for it"', "{}"]);
      const at = object.end - 1;
      const comma = last ? "," : "";
      return splice(at, at, `${comma}${JSON.stringify(name)}:${value}`);
    }
  }
  if (!last) return undefined;
  if (kind === "trailing-comma") {
    return splice(last.value.end, last.value.end, ",");
  }
  const entry = prng.pick(entries);
  const other = otherValue(entry.value);
  if (kind === "wrong-type") {
    return splice(entry.value.start, entry.value.end, other);
  }
  // The second one goes at either end. Readers that keep the first and
  // readers that keep the last then both get to be wrong.
  const pair = `${JSON.stringify(entry.key)}:${other}`;
  return prng.chance(0.5)
    ? splice(object.start + 1, object.start + 1, `${pair},`)
    : splice(last.value.end, last.value.end, `,${pair}`);
}

function readObject(raw: string): JsonText | undefined {
  try {
    parseJson(raw);
    const value = JsonText.parse(raw);
    return value.kind === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

function schemaKeys(tool: string, request: ModelRequest): string[] {
  const schema: JsonObject | undefined = request.tools.find(
    (item) => item.name === tool,
  )?.inputSchema;
  const properties = schema?.properties;
  return typeof properties === "object" && properties !== null
    ? Object.keys(properties)
    : [];
}

// The slips models make: a number in quotes, one string where a list goes, a
// list around one string.
function otherValue(value: JsonText): string {
  switch (value.kind) {
    case "string":
      return `[${value.raw}]`;
    case "number":
    case "boolean":
      return `"${value.raw}"`;
    case "null":
      return '"null"';
    default:
      return JSON.stringify(value.raw);
  }
}
