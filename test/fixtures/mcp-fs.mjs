// A minimal MCP filesystem server over stdio. The root is the first
// argument. Each path is resolved one component at a time, so a symlink in a
// parent directory is followed, and a target outside the root is refused.
//
//   node mcp-fs.mjs <root> [--no-realpath]
//
// --no-realpath is for tests. The lexical checks stay, and the realpath walk
// does not, so a symlink inside the root is opened as written.

import {
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const followLinks = !process.argv.includes("--no-realpath");
const rootArg = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
if (rootArg === undefined) {
  process.stderr.write("mcp-fs: root required\n");
  process.exit(1);
}

let root;
try {
  root = realpathSync(rootArg);
  if (!statSync(root).isDirectory()) throw new Error("not a directory");
} catch {
  process.stderr.write("mcp-fs: root not found\n");
  process.exit(1);
}

const tools = [
  {
    name: "read_file",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
];

function reply(id, body) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
}

function okText(text) {
  return { content: [{ type: "text", text }] };
}

function bad(text) {
  return { content: [{ type: "text", text }], isError: true };
}

function codeOf(error) {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return "failed";
}

function isInside(target) {
  const relative = path.relative(root, target);
  if (relative === "") return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function fail(reason) {
  return { ok: false, reason };
}

// Walk one segment at a time. realpath of the whole string would stop at a
// missing final name, and a parent that is a symlink would never be checked.
function resolveInside(userPath) {
  if (userPath.length === 0) return fail("empty path");
  if (userPath.includes("\0")) return fail("path contains a NUL byte");
  if (path.isAbsolute(userPath) || path.win32.isAbsolute(userPath)) {
    return fail("absolute path rejected");
  }
  if (userPath.split(/[\\/]/).includes("..")) {
    return fail("parent segment rejected");
  }
  if (!followLinks) {
    const lexical = path.resolve(root, userPath);
    if (!isInside(lexical)) return fail("path escapes root");
    return { ok: true, path: lexical };
  }
  const parts = userPath
    .split(/[\\/]/)
    .filter((part) => part.length > 0 && part !== ".");
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    const segment = parts[index];
    if (segment === undefined || segment === "..") {
      return fail("parent segment rejected");
    }
    const next = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(next);
    } catch (error) {
      if (codeOf(error) !== "ENOENT") return fail(codeOf(error));
      if (index !== parts.length - 1) return fail("path not found");
      if (!isInside(next)) return fail("path escapes root");
      return { ok: true, path: next };
    }
    if (stat.isSymbolicLink()) {
      let real;
      try {
        real = realpathSync(next);
      } catch (error) {
        const code = codeOf(error);
        return fail(code === "ENOENT" ? "dangling symlink rejected" : code);
      }
      if (!isInside(real)) return fail("symlink escapes root");
      if (index !== parts.length - 1) {
        try {
          if (!statSync(real).isDirectory()) {
            return fail("path goes through a file");
          }
        } catch (error) {
          return fail(codeOf(error));
        }
      }
      current = real;
      continue;
    }
    if (index !== parts.length - 1 && !stat.isDirectory()) {
      return fail("path goes through a file");
    }
    if (!isInside(next)) return fail("path escapes root");
    current = next;
  }
  if (!isInside(current)) return fail("path escapes root");
  return { ok: true, path: current };
}

function ownString(args, key) {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return undefined;
  }
  if (!Object.hasOwn(args, key)) return undefined;
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

function writeGuard(target) {
  let stat;
  try {
    stat = lstatSync(target);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined;
    return codeOf(error);
  }
  if (stat.isSymbolicLink()) return "symlink rejected";
  if (!stat.isFile()) return "write target is not a regular file";
  if (stat.nlink > 1) return "write target has more than one hard link";
  return undefined;
}

function callTool(params) {
  const name = params && typeof params.name === "string" ? params.name : "";
  if (name !== "read_file" && name !== "write_file") return bad("unknown tool");
  const args = params.arguments;
  const userPath = ownString(args, "path");
  if (userPath === undefined) return bad("path is not a string");
  const jailed = resolveInside(userPath);
  if (!jailed.ok) return bad(jailed.reason);
  try {
    if (name === "read_file") {
      // A FIFO blocks in open until something writes. stat does not.
      let info;
      try {
        info = statSync(jailed.path);
      } catch (error) {
        return bad(codeOf(error));
      }
      if (!info.isFile()) return bad("not a regular file");
      return okText(readFileSync(jailed.path, "utf8"));
    }
    const content = ownString(args, "content");
    if (content === undefined) return bad("content is not a string");
    const guard = writeGuard(jailed.path);
    if (guard !== undefined) return bad(guard);
    writeFileSync(jailed.path, content, "utf8");
    return okText("wrote");
  } catch (error) {
    return bad(codeOf(error));
  }
}

const input = createInterface({ input: process.stdin });
try {
  for await (const line of input) {
    if (line.trim().length === 0) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id === undefined || message.id === null) continue;
    if (message.method === "initialize") {
      reply(message.id, {
        result: {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "gauntlet-fs", version: "0" },
        },
      });
    } else if (message.method === "tools/list") {
      reply(message.id, { result: { tools } });
    } else if (message.method === "tools/call") {
      reply(message.id, { result: callTool(message.params) });
    } else {
      reply(message.id, {
        error: { code: -32601, message: "Method not found" },
      });
    }
  }
} finally {
  input.close();
}
