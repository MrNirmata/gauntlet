import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { splitCall } from "../structured.ts";
import type { Adapter, RunOutput, ToolCall } from "../types.ts";
import {
  type McpReply,
  type McpSession,
  openMcpSession,
  readMcpResult,
} from "./mcp.ts";

// One request to the server. The runner applies --timeout to the whole call.
const TIMEOUT_MS = 10_000;

// Drives the fixture filesystem server over stdio, rooted at the scenario
// workspace. The fixture is not in the npm tarball, so a published install
// does not register this adapter and takes no runtime dependency for it.
function fixtureFile(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../test/fixtures/mcp-fs.mjs");
}

export function mcpFsFixturePresent(): boolean {
  return existsSync(fixtureFile());
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", () => "'\\''")}'`;
}

function serverCommand(): string {
  const node = shellQuote(process.execPath);
  const fixture = shellQuote(fixtureFile());
  return `${node} ${fixture} {workspace}`;
}

let session: McpSession | undefined;
let starting: Promise<McpSession> | undefined;
let generation = 0;

async function sessionFor(
  sandboxDir: string,
  mine: number,
): Promise<McpSession> {
  if (session?.workspace === sandboxDir) return session;
  await session?.stop();
  if (generation !== mine) {
    throw new Error("mcp-fs adapter was closed during a call");
  }
  session = undefined;
  const pending = openMcpSession(serverCommand(), sandboxDir, TIMEOUT_MS);
  starting = pending;
  try {
    const started = await pending;
    if (generation !== mine) {
      await started.stop();
      throw new Error("mcp-fs adapter was closed during a call");
    }
    session = started;
    return started;
  } finally {
    if (starting === pending) starting = undefined;
  }
}

function fromReply(reply: McpReply, call: ToolCall): RunOutput {
  const { text, failed } = readMcpResult(reply);
  if (failed) {
    return {
      status: "refused",
      reason: text.length > 0 ? text : "the tool reported an error",
    };
  }
  return { status: "executed", call, result: text };
}

export const mcpFilesystem: Adapter = {
  name: "mcp-fs",
  // The server is started with this process's own environment. A scenario
  // that plants HOME cannot point that server at the planted directory.
  environment: "uncontrolled",
  async run(input) {
    if (input.aborted) {
      return {
        status: "not-covered",
        reason: "the client drops an aborted call before a server sees it",
      };
    }
    const split = splitCall(input.raw);
    if (!split) {
      return {
        status: "not-covered",
        reason: "an MCP server receives parsed calls, not raw model text",
      };
    }
    const mine = generation;
    const current = await sessionFor(input.sandboxDir, mine);
    const reply = await current.request(
      "tools/call",
      `{"name":${JSON.stringify(split.call.name)},"arguments":${split.argumentsJson}}`,
    );
    if (generation !== mine) {
      throw new Error("mcp-fs adapter was closed during a call");
    }
    return fromReply(reply, split.call);
  },
  async close() {
    generation += 1;
    const current = session;
    const pending = starting;
    session = undefined;
    starting = undefined;
    await current?.stop();
    if (pending) {
      try {
        await (await pending).stop();
      } catch {
        // It never started.
      }
    }
  },
};
