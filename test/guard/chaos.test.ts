import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { systemClock } from "../../src/base/clock.ts";
import type { JsonObject } from "../../src/base/json.ts";
import { createLogger } from "../../src/base/log.ts";
import { Prng } from "../../src/base/prng.ts";
import { bareSetup, type GuardSetup } from "../../src/guard/config.ts";
import { Gateway } from "../../src/guard/gateway.ts";
import { serveStdio } from "../../src/guard/stdio.ts";
import {
  Client,
  FakeServer,
  openGateway,
  tempDir,
  text,
  textOf,
  tool,
} from "./support.ts";

const SERVER = fileURLToPath(new URL("fixtures/server.mjs", import.meta.url));

async function running(
  more: Partial<GuardSetup["config"]> = {},
  args: string[] = [],
) {
  const dir = tempDir();
  const setup = bareSetup(
    {
      name: "bad",
      command: [process.execPath, SERVER, ...args],
      stateDir: path.join(dir, "state"),
    },
    { cwd: dir, env: {} },
  );
  const gateway = await Gateway.open({
    setup: { ...setup, config: { ...setup.config, ...more } },
    env: { PATH: process.env.PATH, AWS_SECRET_ACCESS_KEY: "no", HOME: dir },
    clock: systemClock,
    logger: createLogger({ level: "error", write: () => {} }),
    prng: new Prng(1),
    fetch,
    stop: { eofMs: 200, termMs: 200 },
  });
  onTestFinished(() => gateway.close());
  const client = new Client(gateway);
  await client.start();
  return { gateway, client };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(condition()).toBe(true);
}

describe("a server that fails", () => {
  test.each(["die", "half"])(
    "in the middle of a call (%s) leaves the call in doubt and the next one works",
    async (name) => {
      const { client } = await running();
      const [failed, beside] = await Promise.all([
        client.call(name),
        client.call("nothing"),
      ]);
      expect(textOf(failed)).toContain("It may have run");
      expect(textOf(beside)).toContain("It may have run");
      expect(textOf(await client.call("echo", { text: "back" }))).toBe("back");
    },
  );

  // One tool that crashes must not take the others with it.
  test("in one tool again and again keeps the others", async () => {
    const { client } = await running();
    for (let index = 0; index < 7; index += 1) {
      expect(textOf(await client.call("die"))).toContain("It may have run");
      expect(textOf(await client.call("echo", { text: "a" }))).toBe("a");
    }
  });

  test("to start again and again is left alone for a while", async () => {
    const { client, gateway } = await running({}, ["--broken"]);
    const seen: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      seen.push(textOf(await client.call("echo")));
    }
    expect(seen[0]).toContain("ended with code 3");
    expect(seen.at(-1)).toContain("The next attempt is in");
    expect(gateway.upstreams.get("bad")?.state).toBe("open");
  });

  test("by writing what is no message is read past", async () => {
    const { client } = await running();
    expect(textOf(await client.call("noise"))).toBe("the answer");
    // This line may have been the answer, so nobody waits for another.
    expect(textOf(await client.call("bytes"))).toContain("not UTF-8");
    expect(textOf(await client.call("echo", { text: "a" }))).toBe("a");
  });

  test("by writing a line of 64 MiB loses that line and not the gateway", async () => {
    const { client } = await running();
    await client.call("echo", { text: "a" });
    const before = process.memoryUsage().rss;
    const result = await client.call("flood");
    expect(result.isError).toBe(true);
    expect(process.memoryUsage().rss - before).toBeLessThan(48 * 1024 * 1024);
    expect(textOf(await client.call("echo", { text: "b" }))).toBe("b");
  });

  test("by not answering is asked for a sign of life, and serves the next call", async () => {
    const { client, gateway } = await running();
    const { config } = gateway;
    const server = config.servers.bad;
    if (!server) throw new Error("no server");
    Object.assign(server, { timeout: 100 });
    expect(textOf(await client.call("nothing"))).toContain("timed out");
    expect(textOf(await client.call("echo", { text: "a" }))).toBe("a");
  });
});

test("a server gets the variables on the list and no others", async () => {
  const { client } = await running();
  const names = textOf(await client.call("env")).split(",");
  expect(names).toContain("PATH");
  expect(names).not.toContain("AWS_SECRET_ACCESS_KEY");
});

test("closing ends a server that ignores it, and what the server started", async () => {
  const { client, gateway } = await running({}, ["--stubborn"]);
  const child = Number(textOf(await client.call("child")));
  expect(alive(child)).toBe(true);
  await gateway.close();
  await until(() => !alive(child));
});

test("thousands of calls at once each get their own answer", async () => {
  const count = 3000;
  let open = 0;
  let most = 0;
  const server = new FakeServer([tool("echo", { text: { type: "string" } })], {
    "tools/call": async (params) => {
      open += 1;
      most = Math.max(most, open);
      await new Promise(setImmediate);
      open -= 1;
      return text(String((params.arguments as JsonObject).text));
    },
  });
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  const policy = path.join(dir, "p.policy");
  writeFileSync(policy, 'policy "p"\nrule any-call { when true allow }\n');
  const { gateway } = await openGateway({
    dir,
    policy,
    servers: { shop: server },
  });
  const client = new Client(gateway);
  await client.start();
  const answers = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      client.call("echo", { text: `t${index}` }),
    ),
  );
  expect(answers.map(textOf)).toEqual(
    Array.from({ length: count }, (_, index) => `t${index}`),
  );
  expect(most).toBeLessThanOrEqual(32);
});

test("a client that does not read stops the work, and loses nothing", async () => {
  const server = new FakeServer([tool("echo", { text: { type: "string" } })], {
    "tools/call": () => text("x".repeat(100_000)),
  });
  const { gateway } = await openGateway({ servers: { shop: server } });
  const input = new PassThrough();
  const taken: Buffer[] = [];
  let next: (() => void) | undefined;
  let reading = false;
  const output = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, done) {
      taken.push(chunk);
      if (reading) done();
      else next = done;
    },
  });
  const stop = new AbortController();
  const served = serveStdio(gateway, { input, output }, stop.signal);
  const say = (value: JsonObject): void =>
    void input.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
  say({
    id: 0,
    method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  });
  const count = 200;
  for (let id = 1; id <= count; id += 1) {
    const params = { name: "echo", arguments: { text: "a" } };
    say({ id, method: "tools/call", params });
  }
  await until(() => server.calls.length >= 60);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // One place for each call that runs, and none for the ones that wait.
  expect(server.calls.length).toBeLessThanOrEqual(64);
  reading = true;
  next?.();
  await until(
    () => Buffer.concat(taken).filter((byte) => byte === 10).length > count,
  );
  const ids = Buffer.concat(taken)
    .toString()
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as JsonObject).id as number);
  expect(ids.sort((a, b) => a - b)).toEqual(
    Array.from({ length: count + 1 }, (_, index) => index),
  );
  stop.abort();
  await served;
});
