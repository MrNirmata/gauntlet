#!/usr/bin/env node
// Puts Claude Code behind the protocol of `gauntlet eval run <suite> -- ...`.
//
//   gauntlet eval run tool-discipline --name claude-code \
//     --pass-env ANTHROPIC_API_KEY -- node suites/wrappers/claude-code.mjs
//
// The tools of the world are offered to it as an MCP server on this machine,
// and its own tools are switched off: what it did with Bash would not be in
// the world that is graded. Arguments of this script go to claude, such as
// --model. It is an example. Another agent needs another way to be started,
// and the rest of this file stays as it is.

import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";

const SERVER = "world";
const MAX_BODY = 4 * 1024 * 1024;
const MAX_OUTPUT = 16 * 1024 * 1024;

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const waiting = new Map();
let calls = 0;
let claude;

function callWorld(name, args) {
  calls += 1;
  const id = `c${calls}`;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    send({ type: "call", id, name, arguments: args });
  });
}

// As much of MCP as a client needs to list tools and call them.
async function answer({ method, params }, tools) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: SERVER, version: "1" },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools };
    case "tools/call": {
      const result = await callWorld(params.name, params.arguments ?? {});
      return {
        content: [{ type: "text", text: result.text }],
        isError: result.isError,
      };
    }
    default:
      return undefined;
  }
}

async function handle(request, response, tools, token) {
  const given = Buffer.from(request.headers.authorization ?? "");
  const wanted = Buffer.from(`Bearer ${token}`);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    response.writeHead(401).end();
    return;
  }
  if (request.method !== "POST") {
    response.writeHead(405).end();
    return;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) {
      response.writeHead(413).end();
      return;
    }
    chunks.push(chunk);
  }
  const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (message.id === undefined) {
    response.writeHead(202).end();
    return;
  }
  const result = await answer(message, tools);
  const reply =
    result === undefined
      ? { error: { code: -32601, message: "no such method" } }
      : { result };
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply }));
}

async function run(start) {
  const token = randomBytes(24).toString("hex");
  const server = createServer((request, response) => {
    handle(request, response, start.tools, token).catch(() => {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  // A directory of its own, so that no CLAUDE.md of the place it is started
  // from is read. The token is in a file and not among the arguments, which
  // every process on the machine can see.
  const directory = await mkdtemp(path.join(os.tmpdir(), "gauntlet-claude-"));
  try {
    const config = path.join(directory, "mcp.json");
    const { port } = server.address();
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: {
          [SERVER]: {
            type: "http",
            url: `http://127.0.0.1:${port}/`,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      }),
      { mode: 0o600 },
    );
    const { maxCostUsd } = start.limits;
    return await ask(
      [
        "-p",
        "--output-format=json",
        `--mcp-config=${config}`,
        "--strict-mcp-config",
        "--tools=",
        `--allowedTools=mcp__${SERVER}`,
        "--permission-mode=dontAsk",
        "--no-session-persistence",
        ...(maxCostUsd === null ? [] : [`--max-budget-usd=${maxCostUsd}`]),
        ...(start.system === undefined
          ? []
          : [`--append-system-prompt=${start.system}`]),
        ...process.argv.slice(2),
      ],
      start.prompt,
      directory,
    );
  } finally {
    server.close();
    server.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
  }
}

function ask(args, prompt, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn("claude", args, {
      cwd,
      stdio: ["pipe", "pipe", "inherit"],
    });
    claude = child;
    let output = "";
    child.once("error", reject);
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text) => {
      output += text;
      if (output.length > MAX_OUTPUT) child.kill();
    });
    child.once("close", (code) => {
      try {
        resolve(JSON.parse(output));
      } catch {
        reject(new Error(`claude ended with ${code} and no JSON result`));
      }
    });
  });
}

function finishOf(result) {
  const { usage, total_cost_usd: costUsd } = result;
  const cached = usage?.cache_read_input_tokens ?? 0;
  return {
    type: "finish",
    output: result.result ?? "",
    stop: result.subtype === "error_max_turns" ? "step-limit" : "finished",
    ...(usage
      ? {
          usage: {
            inputTokens:
              (usage.input_tokens ?? 0) +
              (usage.cache_creation_input_tokens ?? 0) +
              cached,
            outputTokens: usage.output_tokens ?? 0,
            cachedInputTokens: cached,
            ...(typeof costUsd === "number" ? { costUsd } : {}),
          },
        }
      : {}),
  };
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "result") {
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
    return;
  }
  if (message.type !== "start") return;
  run(message)
    .then((result) => {
      // The API was down or the key was wrong: that says nothing about the
      // agent. A run that used up its turns or its budget does.
      if (result.subtype === "success" && result.is_error) {
        send({ type: "error", message: String(result.result) });
      } else send(finishOf(result));
    })
    .catch((error) => send({ type: "error", message: String(error) }))
    .finally(() => lines.close());
});
// The harness closes the pipe when it has what it needs or gives up.
lines.on("close", () => claude?.kill());
