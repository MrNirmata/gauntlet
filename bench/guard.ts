// node bench/guard.ts [calls]
//
// What the gateway adds to a tool call over stdio. The same client talks to
// the same server, bare and through a gateway in a process of its own, one
// call at a time and 32 at once. The server only repeats its argument, so the
// difference is the gateway. The journal goes to the system temp directory.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { systemClock } from "../src/base/clock.ts";

const calls = Number(process.argv[2] ?? 2000);
if (!Number.isSafeInteger(calls) || calls < 100) {
  process.stderr.write("usage: node bench/guard.ts [calls, from 100]\n");
  process.exit(2);
}
const file = (name: string): string =>
  path.join(import.meta.dirname, "../test/guard/fixtures", name);
const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-bench-"));
const SERVER = [process.execPath, file("server.mjs")];

const policy = path.join(root, "bench.policy");
writeFileSync(
  policy,
  `policy "bench"
rule echo {
  when tool == "echo" and size(args.text) <= 4KiB
  allow
  limit 1000000 per 1m by session
}
rule keys { when args.text matches "*.pem" deny }
default deny
`,
);

function guarded(sync: string): string[] {
  const config = path.join(root, `${sync}.json`);
  const [command, ...args] = SERVER;
  writeFileSync(
    config,
    JSON.stringify({
      servers: { bench: { command, args } },
      policy,
      stateDir: `state-${sync}`,
      lockFile: "bench.lock.json",
      journal: { sync },
    }),
  );
  return [process.execPath, file("gauntlet.ts"), "guard", "--config", config];
}

type Session = {
  call(text: string): Promise<void>;
  end(): Promise<void>;
  readonly startMs: number;
};

async function connect([command = "", ...args]: string[]): Promise<Session> {
  const from = systemClock.monotonic();
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map<number, () => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const { id, error, result } = JSON.parse(line);
    if (error || result?.isError) throw new Error(line);
    waiting.get(id)?.();
    waiting.delete(id);
  });
  let next = 1;
  const request = (method: string, params: object): Promise<void> => {
    const id = next;
    next += 1;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    child.stdin.write(`${line}\n`);
    return new Promise((resolve) => waiting.set(id, resolve));
  };
  await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "bench", version: "1" },
  });
  await request("tools/list", {});
  return {
    startMs: systemClock.monotonic() - from,
    call: (text) =>
      request("tools/call", { name: "echo", arguments: { text } }),
    end: () =>
      new Promise((resolve) => {
        child.on("exit", () => resolve());
        child.stdin.end();
      }),
  };
}

// The time of each call, in milliseconds, and of all of them together.
async function measure(
  session: Session,
  atOnce: number,
): Promise<{ readonly times: number[]; readonly total: number }> {
  const text = "x".repeat(200);
  const times: number[] = [];
  let left = calls;
  const from = systemClock.monotonic();
  await Promise.all(
    Array.from({ length: atOnce }, async () => {
      while (left > 0) {
        left -= 1;
        const start = systemClock.monotonic();
        await session.call(text);
        times.push(systemClock.monotonic() - start);
      }
    }),
  );
  return { times, total: systemClock.monotonic() - from };
}

function at(times: readonly number[], share: number): string {
  const sorted = [...times].sort((a, b) => a - b);
  return (sorted[Math.ceil(sorted.length * share) - 1] ?? 0).toFixed(2);
}

const row = (cells: readonly string[]): void => {
  const [first = "", ...rest] = cells;
  process.stdout.write(
    `${first.padEnd(24)}${rest.map((cell) => cell.padStart(11)).join("")}\n`,
  );
};

try {
  row(["ms", "start", "p50", "p99", "p50 of 32", "p99 of 32", "calls/s"]);
  for (const [label, command] of [
    ["bare", SERVER],
    ["guard, sync never", guarded("never")],
    ["guard, sync interval", guarded("interval")],
    ["guard, sync always", guarded("always")],
  ] as const) {
    const session = await connect([...command]);
    // The first calls are slow on both sides until the code is compiled.
    await measure(session, 8);
    const one = await measure(session, 1);
    const many = await measure(session, 32);
    await session.end();
    row([
      label,
      session.startMs.toFixed(0),
      at(one.times, 0.5),
      at(one.times, 0.99),
      at(many.times, 0.5),
      at(many.times, 0.99),
      Math.round((calls / many.total) * 1000).toString(),
    ]);
  }
} finally {
  rmSync(root, { recursive: true });
}
