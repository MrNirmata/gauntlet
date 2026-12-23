import { GauntletError, messageOf } from "../base/errors.ts";
import { isRecord, type Json, type JsonObject } from "../base/json.ts";
import type { Tool, ToolContext, ToolResult } from "../runtime/types.ts";
import type { CatalogTool } from "./catalog.ts";
import type { Gateway } from "./gateway.ts";
import { UNTRUSTED_META } from "./response.ts";
import type { Session } from "./session.ts";

export type ToolsetOptions = {
  readonly gateway: Gateway;
  // Who the calls are made for. The principal of the configuration when it is
  // left out.
  readonly principal?: string;
};

// The tools behind a gateway, for the agent runtime in this repository. Each
// call takes the same way as one from a client. A run is a session, together
// with the runs it starts.
export async function mcpToolset(
  options: ToolsetOptions,
): Promise<readonly Tool[]> {
  const { gateway } = options;
  const principal = options.principal ?? gateway.config.principal;
  const sessionOf = ({ session, untrusted }: ToolContext): Session => {
    const id = `run-${session}`;
    const found = gateway.sessions.open(id, principal, "gauntlet runtime");
    // The gateway sees what comes from its own servers. This run may have read
    // a web page as well.
    if (untrusted && !found.tainted) taint(found);
    return found;
  };
  const tools = await gateway.tools();
  return tools.map((tool): Tool => {
    const reads = tool.effect === "read";
    return {
      spec: specOf(tool),
      effect: tool.effect,
      inDoubt: reads ? "retry" : "reconcile",
      async execute(args, context) {
        const { idempotencyKey: key, signal } = context;
        const { result } = await gateway.pipeline.call(
          sessionOf(context),
          tool.exposed,
          args,
          { signal, key },
        );
        return resultOf(result);
      },
      ...(reads
        ? {}
        : { reconcile: (_args, context) => lookBack(gateway, context) }),
    };
  });
}

// Nothing was sent yet when this fails, and the runtime is told so.
function taint(session: Session): void {
  try {
    session.taint();
  } catch (error) {
    throw new GauntletError("denied", messageOf(error), { cause: error });
  }
}

function specOf(tool: CatalogTool): Tool["spec"] {
  const { description, inputSchema } = tool.shown;
  return {
    name: tool.exposed,
    description: typeof description === "string" ? description : "",
    inputSchema: isRecord(inputSchema) ? (inputSchema as JsonObject) : {},
  };
}

function resultOf(result: JsonObject): ToolResult {
  if (result.resultType === "input_required") {
    return {
      text: "gauntlet: the server asks for input, and a run cannot give it",
      isError: true,
      untrusted: true,
    };
  }
  const { content, structuredContent, _meta, isError } = result;
  const blocks = Array.isArray(content) ? content.filter(isRecord) : [];
  const text = blocks.map((block) => textOf(block as JsonObject)).join("\n");
  return {
    text,
    isError: isError === true,
    ...(structuredContent === undefined ? {} : { data: structuredContent }),
    untrusted: isRecord(_meta) && _meta[UNTRUSTED_META] === true,
  };
}

function textOf(block: JsonObject): string {
  if (typeof block.text === "string") return block.text;
  const { resource, uri, type } = block;
  const inner: Json | undefined = isRecord(resource)
    ? (resource as JsonObject).text
    : undefined;
  if (typeof inner === "string") return inner;
  return typeof uri === "string" ? uri : `[${String(type)}]`;
}

// What became of a call that a crash of the runtime cut off. The journal has
// every call that went out, and no results. So it can tell that a call did
// not happen, or that it did and how it ended, and not what it returned.
async function lookBack(
  gateway: Gateway,
  { session, idempotencyKey }: ToolContext,
): Promise<ToolResult | undefined> {
  const seen = await gateway.lookBack(`run-${session}`, idempotencyKey);
  if (seen === "none") return undefined;
  if (seen === "unknown") {
    throw new GauntletError(
      "unavailable",
      "the call went out and has no recorded end, so it may have happened",
    );
  }
  return {
    text:
      seen === "ok"
        ? "gauntlet: the call ran before a restart and ended well. Its result was not kept."
        : "gauntlet: the call ran before a restart and ended with an error. Its result was not kept.",
    isError: seen !== "ok",
  };
}
