import { GauntletError } from "../base/errors.ts";
import {
  canonicalJson,
  digest,
  isPlainObject,
  type Json,
  type JsonObject,
  parseJson,
} from "../base/json.ts";
import { type CompiledSchema, compileSchema } from "../base/schema.ts";
import type { ToolCallPart } from "../models/types.ts";
import type { DataOf } from "./events.ts";
import type { Call } from "./state.ts";
import { errorText, preview } from "./text.ts";
import type { Tool } from "./types.ts";

// One call may have this many bytes of arguments.
export const DEFAULT_ARGUMENT_BYTES = 64 * 1024;
// Schema errors that go back to the model.
const MAX_ERRORS = 5;
const MAX_ECHO = 80;
// Of arguments that are too long to store.
const MAX_ARGUMENT_PREVIEW = 1000;
const MAX_TOOLS = 512;
// What every provider takes as the name of a tool.
const TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/;

export type ReadyTool = {
  readonly tool: Tool;
  readonly schema: CompiledSchema;
  // Of the name, the description, the schema, the effect, and the way doubt
  // is handled. A tool that changed is another tool.
  readonly digest: string;
};

export type Toolbox = ReadonlyMap<string, ReadyTool>;

// Everything that can be wrong with a set of tools is found here, before a
// run begins.
export function toolbox(tools: readonly Tool[]): Toolbox {
  const refuse = (name: string, why: string): never => {
    throw new GauntletError(
      "invalid-config",
      `tool ${preview(JSON.stringify(name), MAX_ECHO)} ${why}`,
    );
  };
  if (tools.length > MAX_TOOLS) {
    throw new GauntletError(
      "invalid-config",
      `an agent has at most ${MAX_TOOLS} tools`,
    );
  }
  // A Map has no inherited names. tools["constructor"] of an object finds a
  // function.
  const ready = new Map<string, ReadyTool>();
  for (const tool of tools) {
    const { spec, effect, inDoubt } = tool;
    if (!TOOL_NAME.test(spec.name))
      refuse(spec.name, "has a name no provider takes");
    if (ready.has(spec.name)) refuse(spec.name, "is there twice");
    if (inDoubt === "reconcile" && !tool.reconcile) {
      refuse(spec.name, "is to be reconciled and has no reconcile function");
    }
    if (tool.timeoutMs !== undefined && !(tool.timeoutMs > 0)) {
      refuse(spec.name, "has a timeout that is not above 0");
    }
    let schema: CompiledSchema;
    try {
      schema = compileSchema(spec.inputSchema, { maxErrors: MAX_ERRORS });
    } catch (error) {
      return refuse(spec.name, `has a broken schema: ${errorText(error)}`);
    }
    ready.set(spec.name, {
      tool,
      schema,
      digest: digest({ spec, effect, inDoubt }),
    });
  }
  return ready;
}

export type Judged =
  | {
      readonly ok: true;
      readonly tool: ReadyTool;
      readonly args: JsonObject;
    }
  | {
      readonly ok: false;
      readonly problem: DataOf<"call.rejected">["problem"];
      // For the model.
      readonly text: string;
    };

// Decides whether a call says what it means. What is wrong goes back to the
// model in words. Nothing is repaired: a comma put in, a string unwrapped, or
// a name matched to its nearest neighbour is a call the model did not make.
export function judgeCall(
  call: Pick<Call, "part" | "altered">,
  tools: Toolbox,
  maxArgumentBytes: number,
): Judged {
  const { part, altered } = call;
  const reject = (
    problem: DataOf<"call.rejected">["problem"],
    why: string,
  ): Judged => ({ ok: false, problem, text: `Not run: ${why}` });
  if (altered?.why === "not-unicode") {
    return reject(
      "not-unicode",
      "the call holds text that is not valid Unicode.",
    );
  }
  const bytes = altered?.bytes ?? Buffer.byteLength(part.rawArguments);
  if (altered || bytes > maxArgumentBytes) {
    return reject(
      "oversize",
      `the arguments are ${bytes} bytes, and the limit is ${maxArgumentBytes}. Split the work into smaller calls.`,
    );
  }
  const tool = tools.get(part.name);
  if (!tool) {
    const names = [...tools.keys()].join(", ");
    return reject(
      "unknown-tool",
      `there is no tool ${preview(JSON.stringify(part.name), MAX_ECHO)}. The tools are: ${preview(names, 2000) || "none"}.`,
    );
  }
  if (part.rawArguments.trim() === "") {
    return reject(
      "invalid-json",
      "the arguments are empty. Send {} for a call without arguments.",
    );
  }
  let args: Json;
  try {
    args = parseJson(part.rawArguments);
    // A string with half a surrogate pair is JSON and has no canonical form.
    canonicalJson(args);
  } catch (error) {
    const why = errorText(error);
    return why.includes("surrogate")
      ? reject("not-unicode", "the arguments hold half of a surrogate pair.")
      : reject(
          "invalid-json",
          `the arguments could not be read: ${why}. Send one complete JSON object.`,
        );
  }
  if (!isPlainObject(args)) {
    return reject(
      "invalid-arguments",
      "the arguments are not a JSON object. Send the object itself, not a string or a list that holds it.",
    );
  }
  const checked = tool.schema.validate(args);
  if (!checked.ok) {
    const errors = checked.errors.map(
      ({ path, message }) => `${path || "the arguments"}: ${message}`,
    );
    return reject(
      "invalid-arguments",
      `the arguments do not fit the schema of ${part.name}. ${errors.join("; ")}.`,
    );
  }
  return { ok: true, tool, args: args as JsonObject };
}

// The identity of one call: what a person approves. The call id is in it, so
// the same arguments a second time are another call, and the digest of the
// tool is in it, so a tool that was changed under its name is another tool.
export function callDigest(
  run: { readonly runId: string; readonly principal: string },
  callId: string,
  tool: ReadyTool,
  args: JsonObject,
): string {
  return digest({
    run: run.runId,
    principal: run.principal,
    call: callId,
    name: tool.tool.spec.name,
    tool: tool.digest,
    args,
  });
}

// An approval names the call by its digest, so it cannot be moved to another
// one.
export function approvalId(digest: string): string {
  return `apr_${digest.slice(0, 24)}`;
}

export type StoredCalls = {
  readonly content: DataOf<"model.responded">["content"];
  readonly altered: DataOf<"model.responded">["altered"];
};

// A response in the form the journal takes. Text that is not Unicode has no
// place there. In what the model says that is a blemish. In a call it is a
// change, so the call is marked and never run.
export function storeCalls(
  content: readonly (
    | { readonly type: "text"; readonly text: string }
    | ToolCallPart
  )[],
  maxArgumentBytes: number,
): StoredCalls {
  const altered: DataOf<"model.responded">["altered"][number][] = [];
  let index = -1;
  const stored = content.map((part) => {
    if (part.type === "text") {
      return { type: part.type, text: part.text.toWellFormed() };
    }
    index += 1;
    const { id, name, rawArguments } = part;
    const bytes = Buffer.byteLength(rawArguments);
    const clean = [id, name, rawArguments].every((text) => text.isWellFormed());
    if (!clean) altered.push({ index, why: "not-unicode", bytes });
    else if (bytes > maxArgumentBytes) {
      altered.push({ index, why: "oversize", bytes });
    }
    return {
      type: part.type,
      id: id.toWellFormed(),
      name: name.toWellFormed(),
      // It goes back to the model with every later request.
      rawArguments:
        bytes > maxArgumentBytes
          ? preview(rawArguments, MAX_ARGUMENT_PREVIEW)
          : rawArguments.toWellFormed(),
    };
  });
  return { content: stored, altered };
}
