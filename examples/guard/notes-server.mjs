// A small MCP server over stdio that keeps notes in memory. It is the second
// server in two.json.
import { createInterface } from "node:readline";

const notes = [];
const tools = [
  {
    name: "list_notes",
    description: "Lists the notes.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "add_note",
    description: "Adds a note.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", maxLength: 1000 } },
      required: ["text"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

const run = {
  list_notes: () => notes.map((note) => `- ${note}`).join("\n"),
  add_note: ({ text }) => `note ${notes.push(text)}`,
};

function answer({ method, params = {} }) {
  switch (method) {
    case "initialize":
      return {
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "notes", version: "1.0.0" },
        },
      };
    case "ping":
      return { result: {} };
    case "tools/list":
      return { result: { tools } };
    case "tools/call": {
      if (!Object.hasOwn(run, params.name)) {
        return { error: { code: -32602, message: "Unknown tool" } };
      }
      const text = run[params.name](params.arguments ?? {});
      return { result: { content: [{ type: "text", text }] } };
    }
    default:
      return { error: { code: -32601, message: "Method not found" } };
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const reply = { jsonrpc: "2.0", id: message.id, ...answer(message) };
  process.stdout.write(`${JSON.stringify(reply)}\n`);
});
