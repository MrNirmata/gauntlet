// Tiny MCP servers for the shutdown check, one behavior each.
//
//   node mcp-shutdown.mjs <mode> <pidfile>
//
// eof    exits when stdin reaches EOF
// term   ignores stdin EOF and exits on SIGTERM
// kill   ignores stdin EOF and SIGTERM
// stall  never answers initialize, and ignores SIGTERM
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.argv[2];
const pidFile = process.argv[3];
writeFileSync(pidFile, `${process.pid}\n`);

if (mode === "kill" || mode === "stall") {
  process.on("SIGTERM", () => {});
}
// Anything but eof has to stay up after the client closes stdin.
if (mode !== "eof") setInterval(() => {}, 1000);

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

function onLine(line) {
  if (line.trim().length === 0) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) return;
  const ok = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  if (message.method === "initialize") {
    ok({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "shutdown", version: mode },
    });
    return;
  }
  if (message.method === "tools/list") {
    ok({
      tools: [
        {
          name: "ping",
          description: "Reply pong.",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
        },
      ],
    });
    return;
  }
  if (message.method === "tools/call") {
    const name = message.params?.name;
    if (name !== "ping") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32602, message: `Unknown tool ${name}` },
      });
      return;
    }
    ok({ content: [{ type: "text", text: "pong" }] });
    return;
  }
  send({
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: "Method not found" },
  });
}

if (mode === "stall") await new Promise(() => {});

if (mode === "eof") {
  for await (const line of createInterface({ input: process.stdin })) {
    onLine(line);
  }
} else {
  createInterface({ input: process.stdin }).on("line", onLine);
}
