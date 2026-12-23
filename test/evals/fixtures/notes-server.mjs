// An MCP server for the tests of the MCP world: a list of notes, kept in the
// file it is given. node notes-server.mjs <seed> <state file>

import { writeFileSync } from "node:fs";
import process from "node:process";
import { createInterface } from "node:readline";

const [seed, file] = process.argv.slice(2);
const notes = [{ id: `n${seed}`, text: "Water the plants." }];
const save = () => writeFileSync(file, JSON.stringify({ notes }));

const TOOLS = [
  {
    name: "list_notes",
    description: "Lists the notes.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "add_note",
    description: "Adds a note.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  },
  {
    name: "crash",
    description: "Ends the server.",
    inputSchema: { type: "object", properties: {} },
  },
];

function call({ name, arguments: args }) {
  if (name === "crash") process.exit(1);
  if (name === "add_note") {
    // Says so and does not do it, for a text that begins with a dash.
    if (!args.text.startsWith("-")) {
      notes.push({ id: `n${seed}-${notes.length}`, text: args.text });
      save();
    }
    return "Added.";
  }
  return JSON.stringify({ items: notes });
}

function answer({ method, params }) {
  if (method === "initialize") {
    return {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "notes", version: "1" },
    };
  }
  if (method === "tools/list") return { tools: TOOLS };
  if (method === "tools/call") {
    return { content: [{ type: "text", text: call(params) }] };
  }
  return undefined;
}

save();
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result = answer(message);
  const body = result
    ? { result }
    : { error: { code: -32601, message: "no such method" } };
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body })}\n`,
  );
});
