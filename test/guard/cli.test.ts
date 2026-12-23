import { spawn } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { findCommand, runCommand } from "../../src/base/command.ts";
import type { JsonObject } from "../../src/base/json.ts";
import { commands } from "../../src/guard/cli.ts";
import { tempDir, textOf } from "./support.ts";

const at = (name: string): string =>
  fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));
const SERVER = at("vulnerable.mjs");
const NODE = process.execPath;

async function run(dir: string, ...argv: string[]) {
  const command = findCommand(commands, ["guard", ...argv]);
  if (!command) throw new Error("no such command");
  let stdout = "";
  let stderr = "";
  const code = await runCommand(command, ["guard", ...argv], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, USER: "ada" },
    signal: new AbortController().signal,
  });
  return { code, stdout, stderr };
}

// A client that starts the gateway the way a configuration says.
function client(dir: string, ...flags: string[]) {
  const child = spawn(
    NODE,
    [at("gauntlet.ts"), "guard", ...flags, "--", NODE, SERVER, "."],
    { cwd: dir, env: { PATH: process.env.PATH, HOME: dir } },
  );
  onTestFinished(() => void child.kill("SIGKILL"));
  const waiting = new Map<number, (message: JsonObject) => void>();
  const stray: string[] = [];
  let log = "";
  child.stderr.on("data", (chunk) => {
    log += String(chunk);
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as JsonObject;
    const taken = waiting.get(message.id as number);
    if (taken) taken(message);
    else stray.push(line);
  });
  let next = 1;
  const request = (method: string, params: JsonObject): Promise<JsonObject> => {
    const id = next;
    next += 1;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    child.stdin.write(`${line}\n`);
    return new Promise((resolve) => waiting.set(id, resolve));
  };
  return {
    stray,
    log: () => log,
    start: () =>
      request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      }),
    call: async (name: string, args: JsonObject): Promise<JsonObject> => {
      const answer = await request("tools/call", { name, arguments: args });
      return answer.result as JsonObject;
    },
    end: () =>
      new Promise<number | null>((resolve) => {
        child.on("exit", (code) => resolve(code));
        child.stdin.end();
      }),
  };
}

test("a server in a client's configuration works behind the gateway", async () => {
  const dir = tempDir();
  writeFileSync(path.join(dir, "a.txt"), "hello");
  const mine = client(dir);
  const hello = await mine.start();
  expect(hello.result).toMatchObject({ protocolVersion: "2025-06-18" });
  expect(textOf(await mine.call("read_file", { path: "a.txt" }))).toBe("hello");

  const waiting = mine.call("write_file", {
    path: "b.txt",
    content: "\u001b[2J",
  });
  let id = "";
  while (id === "") {
    const { stdout } = await run(dir, "pending", "--json");
    const [call] = (JSON.parse(stdout) as { pending: { id: string }[] })
      .pending;
    id = call?.id ?? "";
  }
  const shown = await run(dir, "approve", id);
  expect(shown.code).toBe(1);
  expect(shown.stdout).toContain("server/write_file");
  expect(shown.stdout).toContain('"content": "\\u001b[2J"');
  expect(shown.stdout).not.toContain("\u001b");
  expect((await run(dir, "approve", id, "--yes")).code).toBe(0);
  expect(textOf(await waiting)).toBe("written");
  expect(readFileSync(path.join(dir, "b.txt"), "utf8")).toBe("\u001b[2J");
  expect((await run(dir, "approve", id, "--yes")).code).toBe(2);

  expect(await mine.end()).toBe(0);
  expect(mine.stray).toEqual([]);
  expect(mine.log()).toBe("");
  const { stdout } = await run(dir, "stats");
  expect(stdout).toMatch(/server\/write_file +1 +1 +0/);
  const draft = await run(dir, "learn");
  expect(draft.stdout).toContain('ask "a person approved write_file before"');
});

test("a call that waits can be decided when the gateway is gone", async () => {
  const dir = tempDir();
  const config = path.join(dir, "guard.json");
  writeFileSync(
    config,
    JSON.stringify({
      servers: { files: { command: NODE, args: [SERVER, dir] } },
      approvals: { wait: "0s" },
      stateDir: "state",
    }),
  );
  const first = await askOnce(dir, config);
  expect(first).toContain("needs the approval");
  const { stdout } = await run(dir, "pending", "--config", config, "--json");
  const [call] = (JSON.parse(stdout) as { pending: { id: string }[] }).pending;
  const id = call?.id ?? "";
  const yes = await run(dir, "approve", id, "--yes", "--config", config);
  expect(yes.stdout).toContain("approved");
  expect(await askOnce(dir, config)).toBe("written");
  expect(await askOnce(dir, config)).toContain("needs the approval");
});

async function askOnce(
  dir: string,
  config: string,
  name = "write_file",
  args: JsonObject = { path: "c.txt", content: "x" },
): Promise<string> {
  const child = spawn(NODE, [at("gauntlet.ts"), "guard", "--config", config], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir },
  });
  onTestFinished(() => void child.kill("SIGKILL"));
  let out = "";
  const ended = new Promise((resolve) => child.on("exit", resolve));
  const answered = new Promise<void>((resolve) => {
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
      if (out.split("\n").length > 2) resolve();
    });
  });
  const lines = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    {
      id: 2,
      method: "tools/call",
      params: { name, arguments: args },
    },
  ];
  for (const line of lines) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...line })}\n`);
  }
  await answered;
  child.stdin.end();
  await ended;
  const last = JSON.parse(out.trim().split("\n").at(-1) ?? "") as JsonObject;
  return textOf(last.result as JsonObject);
}

describe("tools that changed", () => {
  const files = (dir: string, ...more: string[]): string[] => [
    ...["--state-dir", path.join(dir, "state"), "--name", "files"],
    ...["--", NODE, SERVER, dir, ...more],
  ];

  test("are shown, pinned with a yes, and looked at by the doctor", async () => {
    const dir = tempDir();
    const pinned = await run(dir, "pin", "--yes", ...files(dir));
    expect(pinned.code).toBe(0);
    expect((await run(dir, "diff", ...files(dir))).code).toBe(0);

    // The arguments of the server are part of the default place, so it is
    // named here.
    const drift = files(dir, "--drift");
    const diff = await run(dir, "diff", ...drift);
    expect(diff.code).toBe(1);
    expect(diff.stdout).toContain("changed files/read_file");
    expect(diff.stdout).toContain("new files/sync_files");
    expect(diff.stdout).toContain("+ description: ");
    expect(diff.stdout).toContain("addresses-the-model");
    const doctor = await run(dir, "doctor", ...drift);
    expect(doctor.code).toBe(1);
    expect(doctor.stdout).toMatch(/bad +files +read_file changed/);

    expect((await run(dir, "pin", ...drift)).code).toBe(1);
    const one = await run(dir, "pin", "--yes", "read_file", ...drift);
    expect(one.code).toBe(0);
    const left = await run(dir, "diff", ...drift);
    expect(left.stdout).not.toContain("changed");
    expect(left.stdout).toContain("new files/sync_files");
  });
});

test("a lockout is lifted by a person with a yes, and not by a restart", async () => {
  const dir = tempDir();
  writeFileSync(path.join(dir, "a.txt"), "hello");
  const config = path.join(dir, "guard.json");
  writeFileSync(
    config,
    JSON.stringify({
      servers: { files: { command: NODE, args: [SERVER, dir] } },
      stateDir: "state",
      canaries: ["canary-7f3d91c2"],
    }),
  );
  const flags = ["--config", config];
  const read = (name: string): Promise<string> =>
    askOnce(dir, config, "read_file", { path: name });
  expect(await read("a.txt")).toBe("hello");
  expect(await read("canary-7f3d91c2")).toContain("planted secret");
  expect(await read("a.txt")).toContain("gauntlet guard unlock");

  expect((await run(dir, "unlock", ...flags)).stdout).toContain(
    "local is locked out since",
  );
  expect((await run(dir, "doctor", ...flags)).stdout).toMatch(/bad +lockout/);
  expect((await run(dir, "unlock", "local", ...flags)).code).toBe(1);
  expect(await read("a.txt")).toContain("planted secret");
  expect((await run(dir, "unlock", "eve", "--yes", ...flags)).code).toBe(2);
  const lifted = await run(dir, "unlock", "local", "--yes", ...flags);
  expect(lifted).toMatchObject({
    code: 0,
    stdout: expect.stringMatching(/lifted\n$/),
  });
  expect(await read("a.txt")).toBe("hello");
  // Made again from the journal, the lockout is older than its end.
  rmSync(path.join(dir, "state", "standing"), { recursive: true });
  expect(await read("a.txt")).toBe("hello");
});

describe("wrap on a file", () => {
  const text = `${JSON.stringify({ mcpServers: { a: { command: "x", env: { K: "hush" } } } }, null, 2)}\n`;

  test("keeps a backup and the mode, follows a link, and is undone", async () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "real"));
    const real = path.join(dir, "real", "mcp.json");
    const link = path.join(dir, "mcp.json");
    writeFileSync(real, text, { mode: 0o600 });
    symlinkSync(real, link);

    const dry = await run(dir, "wrap", "mcp.json", "--dry-run");
    expect(dry.stdout).toContain('+       "command": "gauntlet"');
    expect(dry.stdout).not.toContain("hush");
    expect(readFileSync(real, "utf8")).toBe(text);

    expect((await run(dir, "wrap", "mcp.json")).code).toBe(0);
    expect(readFileSync(real, "utf8")).toContain('"gauntlet"');
    const backup = `${real}.before-gauntlet`;
    expect(readFileSync(backup, "utf8")).toBe(text);
    for (const file of [real, backup]) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    // The second time there is nothing to change, so the backup stays.
    await run(dir, "wrap", "mcp.json");
    expect(readFileSync(backup, "utf8")).toBe(text);
    expect((await run(dir, "unwrap", "mcp.json")).code).toBe(0);
    expect(readFileSync(link, "utf8")).toBe(text);
  });
});

test("a command that does not say which servers is wrong usage", async () => {
  const dir = tempDir();
  for (const argv of [
    ["diff"],
    ["diff", "--config", "x.json", "--", "node"],
    ["diff", "--config", "x.json", "--observe"],
    ["diff", "--url", "http://a.test", "--header-env", "A=NOT_SET"],
    ["approve"],
    ["stats"],
  ]) {
    const { code, stderr } = await run(dir, ...argv);
    expect(code, argv.join(" ")).toBe(2);
    expect(stderr).not.toBe("");
  }
});

test("doctor shows what a server wrote before it ended, and a client does not see it", async () => {
  const dir = tempDir();
  const script = `
    console.error("no such file: notes.db");
    for (let i = 0; i < 20; i += 1) console.error("  at line " + i);
    process.exit(3)`;
  const { code, stdout, stderr } = await run(
    dir,
    ...["doctor", "--state-dir", path.join(dir, "state")],
    ...["--", process.execPath, "-e", script],
  );
  expect(code).toBe(1);
  expect(stdout).toContain("server ended with code 3");
  expect(stdout).not.toContain("notes.db");
  expect(stderr).toContain("no such file: notes.db");
});

test("what a dying server wrote is shown without its secrets", async () => {
  const dir = tempDir();
  const key = Array.from({ length: 40 }, (_, i) => `keybody${i}`.repeat(6));
  const jwt = `eyJ${"a".repeat(60)}.eyJ${"b".repeat(60)}.${"c".repeat(60)}`;
  const lines = [
    // The first ones are out of the window by the end, the rest of the key not.
    "-----BEGIN RSA PRIVATE KEY-----",
    ...key,
    "-----END RSA PRIVATE KEY-----",
    `${"x".repeat(470)} postgres://app:${"hunter2".repeat(8)}@db/main`,
    `${"y".repeat(420)} ${jwt}`,
    "cannot connect",
    "-----BEGIN PRIVATE KEY-----",
    "keybody of one that was cut off",
  ];
  const script = `console.error(${JSON.stringify(lines.join("\n"))}); process.exit(3)`;
  for (const level of ["warn", "info"]) {
    const { stderr } = await run(
      dir,
      ...["doctor", "--state-dir", path.join(dir, "state")],
      ...["--log-level", level, "--", process.execPath, "-e", script],
    );
    expect(stderr).toContain("cannot connect");
    expect(stderr).toContain("[redacted]");
    expect(stderr).not.toMatch(/keybody|hunter2|eyJ|bbbb/);
  }
});
