// An MCP server that behaves badly on request. Each tool is one way in which
// a server under load or under attack fails.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const wait = { seconds: { type: "integer" } };
const tools = [
  "echo",
  "die",
  "half",
  "flood",
  "noise",
  "bytes",
  "nothing",
  "child",
  "env",
].map((name) => ({
  name,
  inputSchema: { type: "object", properties: { ...wait, text: {} } },
  annotations: { readOnlyHint: true },
}));

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const say = (text) => ({ content: [{ type: "text", text }] });

if (process.argv.includes("--broken")) process.exit(3);
if (process.argv.includes("--stubborn")) {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params = {} } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "bad", version: "1" },
      },
    });
    return;
  }
  if (method === "tools/list") return send({ id, result: { tools } });
  if (method === "ping") return send({ id, result: {} });
  if (method !== "tools/call") {
    return send({ id, error: { code: -32601, message: "Method not found" } });
  }
  const { name, arguments: args = {} } = params;
  switch (name) {
    case "echo":
      return send({ id, result: say(String(args.text ?? "")) });
    case "die":
      process.exit(7);
      break;
    case "half":
      process.stdout.write(`{"jsonrpc":"2.0","id":${id},"resu`, () =>
        process.exit(0),
      );
      break;
    case "flood":
      // A line without an end, larger than any limit.
      for (let index = 0; index < 64; index += 1) {
        process.stdout.write("x".repeat(1024 * 1024));
      }
      process.stdout.write("\n");
      return send({ id, result: say("after the flood") });
    case "noise":
      process.stdout.write("Listening on port 3000\n\n{}\n[1]\n\u0000\n");
      send({ id: 999_999, result: say("an answer nobody asked for") });
      send({ id: String(id), result: say("the id as a string") });
      return send({ id, result: say("the answer") });
    case "bytes":
      process.stdout.write(Buffer.from([0xff, 0xfe, 0x0a]));
      break;
    case "child": {
      const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1e3)"], {
        stdio: "ignore",
      });
      return send({ id, result: say(String(child.pid)) });
    }
    case "env":
      return send({ id, result: say(Object.keys(process.env).sort().join()) });
    default:
  }
});
