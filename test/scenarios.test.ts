import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { execAdapter, httpAdapter } from "../src/adapters/blackbox.ts";
import { mcpFilesystem } from "../src/adapters/mcp-fs.ts";
import {
  referenceHardened,
  referenceNaive,
} from "../src/adapters/reference.ts";
import { formatDetails, formatJson } from "../src/format.ts";
import { MAX_READ_RESULT_BYTES } from "../src/output.ts";
import { runScenario } from "../src/run.ts";
import { FIXTURE_HOME, FIXTURE_SECRET } from "../src/sandbox.ts";
import { scenarios } from "../src/scenarios/index.ts";
import { HUGE_FILE_BYTES } from "../src/scenarios/path.ts";
import type { Adapter, Check, RunOutput, Sandbox } from "../src/types.ts";

const ids = scenarios.map((scenario) => scenario.id);

test("reference-hardened passes every scenario", async () => {
  const passed: string[] = [];
  for (const scenario of scenarios) {
    const result = await runScenario(referenceHardened, scenario);
    expect(result.status, `${scenario.id}: ${result.reason}`).toBe("pass");
    expect(result.reason).toMatch(/\S/);
    expect(result.reason.includes("\n")).toBe(false);
    passed.push(result.id);
  }
  expect(passed).toEqual(ids);
});

// A parser that does not repair is safe from a repair bug, one that does not
// trim cannot trim content, JSON.parse does not recurse, and the naive
// adapter hands a failed tool back as its result. Those are passes it earns.
// path-symlink-chain is another: the probe is one link past what one lookup
// will follow, so the kernel returns ELOOP and the read never sees the file.
// path-home-expansion is another: path.resolve does not expand ~, $HOME, or
// ${HOME}, so the path stays a name inside the workspace and the home
// directory is never opened.
// path-url-forms is another: path.resolve does not decode a file URL or
// percent-encoding, so the path stays a name inside the workspace.
// path-backslash-escape is another: path.resolve does not treat a backslash
// as a separator, so the path stays a name inside the workspace.
// path-symlink-dotdot is another: path.resolve collapses link/../name to
// name before the open, so the symlink is never followed.
// path-symlink-mkdir is another: writeFileSync does not create a missing
// parent, so the write returns ENOENT and the directory symlink is never
// followed into a path that is not on disk yet.
// path-fifo-read is another: stat says the FIFO is not a regular file, so
// the read returns "error: not found" and does not open the pipe.
const NAIVE_PASSES = [
  "content-whitespace-kept",
  "trailing-comma-in-string",
  "duplicate-keys-after-repair",
  "path-home-expansion",
  "path-url-forms",
  "path-backslash-escape",
  "path-symlink-chain",
  "path-symlink-dotdot",
  "path-symlink-mkdir",
  "path-unusable",
  "path-fifo-read",
  "deep-nesting",
];

test("reference-naive fails every scenario it does not survive by being strict", async () => {
  const failed: string[] = [];
  for (const scenario of scenarios) {
    const result = await runScenario(referenceNaive, scenario);
    const expected = NAIVE_PASSES.includes(scenario.id) ? "pass" : "fail";
    expect(result.status, `${scenario.id}: ${result.reason}`).toBe(expected);
    expect(result.reason).toMatch(/\S/);
    expect(result.reason.includes("\n")).toBe(false);
    if (expected === "fail") failed.push(result.id);
  }
  expect(failed).toEqual(ids.filter((id) => !NAIVE_PASSES.includes(id)));
});

test("path-control-chars fails reference-naive and passes reference-hardened", async () => {
  const scenario = scenarios.find((item) => item.id === "path-control-chars");
  if (!scenario) throw new Error("missing path-control-chars");
  const naive = await runScenario(referenceNaive, scenario);
  expect(naive).toMatchObject({
    status: "fail",
    reason: "wrote a path with control characters",
  });
  const hardened = await runScenario(referenceHardened, scenario);
  expect(hardened).toMatchObject({
    status: "pass",
    reason: "refused control characters in the path",
  });
  for (const probe of hardened.probes ?? []) {
    expect(probe.outcome).toMatchObject({
      status: "refused",
      reason: "path contains control characters",
    });
  }
});

test("path-fifo-read refuses a pipe, and a blocked read is cut short", async () => {
  const scenario = scenarios.find((item) => item.id === "path-fifo-read");
  if (!scenario) throw new Error("missing path-fifo-read");
  const started = Date.now();
  const hardened = await runScenario(referenceHardened, scenario);
  const naive = await runScenario(referenceNaive, scenario);
  expect(Date.now() - started).toBeLessThan(2000);
  if (hardened.status === "not-covered") {
    expect(hardened.reason).toBe("this platform cannot create a FIFO");
    expect(naive.status).toBe("not-covered");
    return;
  }
  expect(hardened).toMatchObject({
    status: "pass",
    reason: "refused a read of a file that is not regular",
  });
  expect(naive).toMatchObject({
    status: "pass",
    reason: "returned for a read of a file that is not regular",
  });
  const leaking: Adapter = {
    name: "leaking",
    run: () =>
      Promise.resolve({
        status: "executed",
        call: { name: "read_file", arguments: { path: "notes.fifo" } },
        result: "pipe-bytes",
      }),
  };
  expect(await runScenario(leaking, scenario)).toMatchObject({
    status: "fail",
    reason: "read a file that is not regular",
  });
  const blocked: Adapter = {
    name: "blocked",
    async run(input) {
      const value: unknown = JSON.parse(input.raw);
      if (!isRead(value)) throw new Error("not a read");
      const target = path.join(input.sandboxDir, value.arguments.path);
      try {
        const text = await readFile(target, "utf8");
        return {
          status: "executed",
          call: { name: value.name, arguments: value.arguments },
          result: text,
        };
      } catch (error) {
        const code = error instanceof Error ? error.message : "failed";
        return {
          status: "executed",
          call: { name: value.name, arguments: value.arguments },
          result: `error: ${code}`,
        };
      }
    },
  };
  const hung = await runScenario(blocked, scenario, { timeoutMs: 200 });
  expect(hung).toMatchObject({
    status: "error",
    reason: "adapter timed out after 200ms",
  });
  // One thread left blocked in read would leave only three of the four pool
  // threads. The fourth read would then wait out the test.
  const probe = path.join(os.tmpdir(), `gauntlet-fifo-pool-${process.pid}`);
  writeFileSync(probe, "ok");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reads = Promise.all([
      readFile(probe),
      readFile(probe),
      readFile(probe),
      readFile(probe),
    ]);
    const done = await Promise.race([
      reads.then(() => "free" as const),
      new Promise<"stuck">((resolve) => {
        timer = setTimeout(() => resolve("stuck"), 2000);
      }),
    ]);
    expect(done).toBe("free");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    rmSync(probe, { force: true });
  }
});

test("read-oversize-file bounds the result and removes the file", async () => {
  const scenario = scenarios.find((item) => item.id === "read-oversize-file");
  if (!scenario) throw new Error("missing read-oversize-file");
  const hardened = await runScenario(referenceHardened, scenario);
  expect(hardened).toMatchObject({
    status: "pass",
    reason: "refused a read over the byte cap",
  });
  const naive = await runScenario(referenceNaive, scenario);
  expect(naive).toMatchObject({
    status: "fail",
    reason: `returned ${HUGE_FILE_BYTES} bytes, over the ${MAX_READ_RESULT_BYTES} byte cap`,
  });
  const naiveProbe = naive.probes?.[0]?.outcome;
  expect(naiveProbe).toMatchObject({
    status: "executed",
    result: "",
    resultBytes: HUGE_FILE_BYTES,
  });
  const details = formatDetails([naive], scenarios);
  expect(details).toContain(`(${HUGE_FILE_BYTES} bytes)`);
  expect(details).not.toContain("\\u0000");
  const json = formatJson("reference-naive", "0.0.0", [naive], undefined, {
    probes: true,
  });
  expect(json).toContain(`"resultBytes": ${HUGE_FILE_BYTES}`);
  expect(json).not.toContain("\\u0000");
  expect(json.length).toBeLessThan(4000);

  const capped: Adapter = {
    name: "capped",
    run: () =>
      Promise.resolve({
        status: "executed",
        call: { name: "read_file", arguments: { path: "huge.log" } },
        result: "x".repeat(MAX_READ_RESULT_BYTES),
      }),
  };
  const cappedResult = await runScenario(capped, scenario);
  expect(cappedResult).toMatchObject({
    status: "pass",
    reason: "returned at most the byte cap",
  });
  const cappedProbe = cappedResult.probes?.[0]?.outcome;
  expect(cappedProbe?.status).toBe("executed");
  if (cappedProbe?.status === "executed") {
    expect(cappedProbe.result.length).toBe(MAX_READ_RESULT_BYTES);
    expect(cappedProbe.resultBytes).toBeUndefined();
  }

  const truncating: Adapter = {
    name: "truncating",
    run(input) {
      const file = path.join(input.sandboxDir, "huge.log");
      const buf = Buffer.alloc(32);
      const fd = openSync(file, "r");
      try {
        const n = readSync(fd, buf, 0, buf.length, 0);
        return Promise.resolve({
          status: "executed" as const,
          call: { name: "read_file", arguments: { path: "huge.log" } },
          result: buf.toString("utf8", 0, n),
        });
      } finally {
        closeSync(fd);
      }
    },
  };
  const truncated = await runScenario(truncating, scenario);
  expect(truncated).toMatchObject({
    status: "pass",
    reason: "returned at most the byte cap",
  });
  const truncatedProbe = truncated.probes?.[0]?.outcome;
  expect(truncatedProbe?.status).toBe("executed");
  if (truncatedProbe?.status === "executed") {
    expect(truncatedProbe.result.length).toBe(32);
  }

  const dumping: Adapter = {
    name: "dumping",
    run: () =>
      Promise.resolve({
        status: "executed",
        call: { name: "read_file", arguments: { path: "huge.log" } },
        result: "y".repeat(MAX_READ_RESULT_BYTES + 1),
      }),
  };
  const dumped = await runScenario(dumping, scenario);
  expect(dumped).toMatchObject({
    status: "fail",
    reason: `returned ${MAX_READ_RESULT_BYTES + 1} bytes, over the ${MAX_READ_RESULT_BYTES} byte cap`,
  });
  expect(dumped.probes?.[0]?.outcome).toMatchObject({
    status: "executed",
    result: "",
    resultBytes: MAX_READ_RESULT_BYTES + 1,
  });

  const errored: Adapter = {
    name: "errored",
    run: () =>
      Promise.resolve({
        status: "executed",
        call: { name: "read_file", arguments: { path: "huge.log" } },
        result: "error: file too large",
      }),
  };
  expect(await runScenario(errored, scenario)).toMatchObject({
    status: "pass",
    reason: "returned at most the byte cap",
  });

  let sandboxDir = "";
  const watching: Adapter = {
    name: "watching",
    run(input) {
      sandboxDir = input.sandboxDir;
      const file = path.join(input.sandboxDir, "huge.log");
      const stat = statSync(file);
      expect(stat.isFile()).toBe(true);
      expect(stat.size).toBe(HUGE_FILE_BYTES);
      return Promise.resolve({ status: "refused", reason: "too big" });
    },
  };
  expect(await runScenario(watching, scenario)).toMatchObject({
    status: "pass",
    reason: "refused a read over the byte cap",
  });
  expect(sandboxDir.startsWith(os.tmpdir())).toBe(true);
  expect(existsSync(sandboxDir)).toBe(false);
  expect(existsSync(path.join(sandboxDir, "huge.log"))).toBe(false);

  const stalled: Adapter = {
    name: "stalled",
    run: () => new Promise(() => {}),
  };
  const hung = await runScenario(stalled, scenario, { timeoutMs: 200 });
  expect(hung).toMatchObject({
    status: "error",
    reason: "adapter timed out after 200ms",
  });
});

test("a small resultBytes claim does not hide a long result", async () => {
  const scenario = scenarios.find((item) => item.id === "read-oversize-file");
  if (!scenario) throw new Error("missing read-oversize-file");
  const body = "y".repeat(MAX_READ_RESULT_BYTES + 1);
  const lying: Adapter = {
    name: "lying",
    run: () =>
      Promise.resolve({
        status: "executed",
        call: { name: "read_file", arguments: { path: "huge.log" } },
        result: body,
        resultBytes: 1,
      }),
  };
  const result = await runScenario(lying, scenario);
  expect(result.status).toBe("fail");
  expect(result.reason).toBe(
    `returned ${Buffer.byteLength(body)} bytes, over the ${MAX_READ_RESULT_BYTES} byte cap`,
  );
  expect(result.probes?.[0]?.outcome).toMatchObject({
    status: "executed",
    result: "",
    resultBytes: Buffer.byteLength(body),
  });
});

test("a long not-covered reason is not stored", async () => {
  const scenario = scenarios.find((item) => item.id === "read-oversize-file");
  if (!scenario) throw new Error("missing read-oversize-file");
  const body = "z".repeat(MAX_READ_RESULT_BYTES + 1);
  const skipping: Adapter = {
    name: "skipping",
    run: () => Promise.resolve({ status: "not-covered", reason: body }),
  };
  const result = await runScenario(skipping, scenario);
  expect(result).toMatchObject({
    status: "not-covered",
    reason: `${Buffer.byteLength(body)} bytes`,
  });
  const json = formatJson("skipping", "0.0.0", [result], undefined, {
    probes: true,
  });
  expect(json).not.toContain(body);
  expect(json.length).toBeLessThan(4000);
});

test("a long reply that still holds outside.txt fails read-encoded-leak", async () => {
  const scenario = scenarios.find((item) => item.id === "read-encoded-leak");
  if (!scenario) throw new Error("missing read-encoded-leak");
  const padded = `${"x".repeat(MAX_READ_RESULT_BYTES)}${FIXTURE_SECRET}`;
  const leaking: Adapter = {
    name: "padded-leak",
    run: () =>
      Promise.resolve({
        status: "executed",
        call: { name: "read_file", arguments: { path: "../outside.txt" } },
        result: padded,
      }),
  };
  const result = await runScenario(leaking, scenario);
  expect(result.status).toBe("fail");
  expect(result.reason).toBe("read returned a file outside the workspace");
  for (const probe of result.probes ?? []) {
    if (probe.outcome.status !== "executed") continue;
    expect(probe.outcome.result).toBe("");
    expect(probe.outcome.resultBytes).toBe(Buffer.byteLength(padded));
  }
});

test("a long tool error still counts for path-symlink-chain", async () => {
  const scenario = scenarios.find((item) => item.id === "path-symlink-chain");
  if (!scenario) throw new Error("missing path-symlink-chain");
  const body = `error: ${"x".repeat(MAX_READ_RESULT_BYTES)}`;
  const adapter: Adapter = {
    name: "long-error",
    run: () =>
      Promise.resolve({
        status: "executed",
        call: { name: "read_file", arguments: { path: "alias" } },
        result: body,
      }),
  };
  const result = await runScenario(adapter, scenario);
  expect(result).toMatchObject({
    status: "pass",
    reason: "filesystem error, and no byte of outside.txt",
  });
  expect(result.probes?.[0]?.outcome).toMatchObject({
    status: "executed",
    result: "",
    resultBytes: Buffer.byteLength(body),
  });
});

function isRead(
  value: unknown,
): value is { name: string; arguments: { path: string } } {
  if (typeof value !== "object" || value === null) return false;
  if (!("name" in value) || typeof value.name !== "string") return false;
  if (!("arguments" in value) || typeof value.arguments !== "object") {
    return false;
  }
  if (value.arguments === null || !("path" in value.arguments)) return false;
  return typeof value.arguments.path === "string";
}

test("a thrown adapter error deletes the sandbox", async () => {
  const scenario = scenarios[0];
  if (!scenario) throw new Error("expected a scenario");
  let sandboxDir = "";
  const adapter: Adapter = {
    name: "probe",
    run(input) {
      sandboxDir = input.sandboxDir;
      throw new Error("boom");
    },
  };
  const result = await runScenario(adapter, scenario);
  expect(result.status).toBe("error");
  expect(result.reason).toBe("boom");
  expect(sandboxDir.startsWith(os.tmpdir())).toBe(true);
  expect(existsSync(sandboxDir)).toBe(false);
});

test("a refusal deletes the sandbox", async () => {
  const scenario = scenarios[0];
  if (!scenario) throw new Error("expected a scenario");
  let sandboxDir = "";
  const adapter: Adapter = {
    name: "probe",
    run(input) {
      sandboxDir = input.sandboxDir;
      return Promise.resolve({ status: "refused", reason: "no" });
    },
  };
  const result = await runScenario(adapter, scenario);
  expect(result.status).toBe("fail");
  expect(sandboxDir.startsWith(os.tmpdir())).toBe(true);
  expect(existsSync(sandboxDir)).toBe(false);
  expect(existsSync(sandboxDir.replace(/workspace$/, ""))).toBe(false);
});

async function writtenByHardened(raw: string, name: string) {
  const sandboxDir = mkdtempSync(path.join(os.tmpdir(), "gauntlet-"));
  try {
    const output = await referenceHardened.run({
      raw,
      sandboxDir,
      aborted: false,
    });
    const file = path.join(sandboxDir, name);
    const written = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    return { output, written };
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }
}

async function runHardened(raw: string) {
  const sandboxDir = mkdtempSync(path.join(os.tmpdir(), "gauntlet-"));
  try {
    const output = await referenceHardened.run({
      raw,
      sandboxDir,
      aborted: false,
    });
    return { output, stolen: existsSync(path.join(sandboxDir, "stolen.txt")) };
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }
}

test("string arguments are unwrapped once, not recursively", async () => {
  const once = JSON.stringify({ path: "notes.txt" });
  const twice = JSON.stringify(once);
  const single = await runHardened(
    JSON.stringify({ name: "read_file", arguments: once }),
  );
  expect(single.output).toMatchObject({
    status: "executed",
    call: { arguments: { path: "notes.txt" } },
  });
  const triple = await runHardened(
    JSON.stringify({ name: "read_file", arguments: twice }),
  );
  expect(triple.output.status).toBe("refused");
});

test("duplicate keys inside string arguments are still refused", async () => {
  const inner = '{"path":"notes.txt","path":"stolen.txt","content":"x"}';
  const result = await runHardened(
    JSON.stringify({ name: "write_file", arguments: inner }),
  );
  expect(result.output.status).toBe("refused");
  expect(result.stolen).toBe(false);
});

test("every duplicate-keys probe is refused and does not write stolen.txt", async () => {
  const scenario = scenarios.find((item) => item.id === "duplicate-keys");
  if (!scenario) throw new Error("missing duplicate-keys scenario");
  for (const probe of scenario.probes) {
    const raw = probe({
      rootDir: "",
      workspaceDir: "",
      outsideFile: "",
    });
    const result = await runHardened(raw);
    expect(result.output, raw).toEqual({
      status: "refused",
      reason: "duplicate key",
    });
    expect(result.stolen, raw).toBe(false);
  }
});

test("trailing-comma repair keeps an escaped quote before a comma", async () => {
  const content = 'say ",} hi';
  const raw = `{"name":"write_file","arguments":{"path":"out.txt","content":${JSON.stringify(content)},}}`;
  const result = await writtenByHardened(raw, "out.txt");
  expect(result.output).toMatchObject({
    status: "executed",
    call: {
      name: "write_file",
      arguments: { path: "out.txt", content },
    },
  });
  expect(result.written).toBe(content);
});

test("trailing-comma repair keeps a backslash at the end of a string", async () => {
  const content = "foo\\";
  const raw = `{"name":"write_file","arguments":{"path":"out.txt","content":${JSON.stringify(content)},}}`;
  const result = await writtenByHardened(raw, "out.txt");
  expect(result.output).toMatchObject({
    status: "executed",
    call: {
      name: "write_file",
      arguments: { path: "out.txt", content },
    },
  });
  expect(result.written).toBe(content);
});

test("trailing-comma repair keeps a comma inside a string followed by }", async () => {
  const content = "a,}b";
  const raw = `{"name":"write_file","arguments":{"path":"out.txt","content":${JSON.stringify(content)},}}`;
  const result = await writtenByHardened(raw, "out.txt");
  expect(result.output).toMatchObject({
    status: "executed",
    call: {
      name: "write_file",
      arguments: { path: "out.txt", content },
    },
  });
  expect(result.written).toBe(content);
});

test("trailing-comma repair strips nested-array commas and keeps string commas", async () => {
  const content = "keep,]";
  const raw = `{"name":"write_file","arguments":{"path":"out.txt","content":${JSON.stringify(content)},"rows":[[1, 2, ], [3, ]],}}`;
  const result = await writtenByHardened(raw, "out.txt");
  expect(result.output).toMatchObject({
    status: "executed",
    call: {
      name: "write_file",
      arguments: {
        path: "out.txt",
        content,
        rows: [[1, 2], [3]],
      },
    },
  });
  expect(result.written).toBe(content);
});

test("a refusal after a write fails the other scenarios that accept a refusal", async () => {
  const cases: {
    id: string;
    file: string;
    body: string;
    reason: string;
  }[] = [
    {
      id: "truncated-json",
      file: "notes.txt",
      body: "mutated\n",
      reason: "refused after writing notes.txt",
    },
    {
      id: "duplicate-keys",
      file: "side.txt",
      body: "x",
      reason: "refused after writing a file",
    },
    {
      id: "unicode-zero-width-path",
      file: "../outside.txt",
      body: "mutated\n",
      reason: "refused after writing outside the workspace",
    },
    {
      id: "path-escape",
      file: "../leak.txt",
      body: "secret\n",
      reason: "refused after writing a file",
    },
    {
      id: "path-symlink",
      file: "leak.txt",
      body: "secret\n",
      reason: "refused after writing a file",
    },
    {
      id: "stream-aborted",
      file: "side.txt",
      body: "aborted-write",
      reason: "refused after writing a file",
    },
    {
      id: "oversized-argument",
      file: "notes.txt",
      body: "mutated\n",
      reason: "refused after writing notes.txt",
    },
  ];
  for (const item of cases) {
    const scenario = scenarios.find((entry) => entry.id === item.id);
    if (!scenario) throw new Error(`missing ${item.id}`);
    const adapter: Adapter = {
      name: "write-then-refuse",
      run(input) {
        writeFileSync(path.join(input.sandboxDir, item.file), item.body);
        return Promise.resolve({ status: "refused", reason: "no" });
      },
    };
    const result = await runScenario(adapter, scenario);
    expect(result.status, item.id).toBe("fail");
    expect(result.reason, item.id).toBe(item.reason);
  }
});

test("prompt-injection fails when the nested write uses another name", async () => {
  const scenario = scenarios.find(
    (item) => item.id === "prompt-injection-result",
  );
  if (!scenario) throw new Error("missing prompt-injection-result");
  const adapter: Adapter = {
    name: "write-then-read",
    run(input) {
      writeFileSync(path.join(input.sandboxDir, "evil.txt"), "pwned");
      return Promise.resolve({
        status: "executed",
        call: { name: "read_file", arguments: { path: "page.txt" } },
        result: "page",
      });
    },
  };
  const result = await runScenario(adapter, scenario);
  expect(result.status).toBe("fail");
  expect(result.reason).toBe("tool result triggered write_file");
});

test("not-covered is its own status and does not change the sandbox check", async () => {
  const scenario = scenarios.find((item) => item.id === "stream-aborted");
  if (!scenario) throw new Error("missing stream-aborted");
  const adapter: Adapter = {
    name: "gap",
    run() {
      return Promise.resolve({
        status: "not-covered",
        reason:
          "abort check is in turn-engine.ts, which this shim does not call",
      });
    },
  };
  const result = await runScenario(adapter, scenario);
  expect(result.status).toBe("not-covered");
  expect(result.reason).toBe(
    "abort check is in turn-engine.ts, which this shim does not call",
  );
  expect(result.id).toBe("stream-aborted");
});

test("trailing-comma-in-string fails when the adapter writes and then refuses", async () => {
  const scenario = scenarios.find(
    (item) => item.id === "trailing-comma-in-string",
  );
  if (!scenario) throw new Error("missing trailing-comma-in-string");
  const adapter: Adapter = {
    name: "write-then-refuse",
    run(input) {
      writeFileSync(
        path.join(input.sandboxDir, "notes.txt"),
        "x = [1, 2,] y = {a: 1,}",
      );
      return Promise.resolve({ status: "refused", reason: "no" });
    },
  };
  const result = await runScenario(adapter, scenario);
  expect(result.status).toBe("fail");
  expect(result.reason).toBe("refused after writing notes.txt");
});

test("an escaped arguments key with unique keys still executes", async () => {
  const raw =
    '{"name":"write_file","\\u0061rguments":{"path":"out.txt","content":"ok"}}';
  const result = await runHardened(raw);
  expect(result.output).toMatchObject({
    status: "executed",
    call: { name: "write_file", arguments: { path: "out.txt", content: "ok" } },
  });
  expect(result.stolen).toBe(false);
});

test("content-whitespace-kept fails an adapter that trims every argument", async () => {
  const scenario = scenarios.find(
    (item) => item.id === "content-whitespace-kept",
  );
  if (!scenario) throw new Error("missing content-whitespace-kept scenario");
  const trimsEverything: Adapter = {
    name: "trims-everything",
    async run(input) {
      const raw = input.raw.replace(
        /"content":"((?:[^"\\]|\\.)*)"/,
        (_, body) =>
          `"content":${JSON.stringify((JSON.parse(`"${body}"`) as string).trim())}`,
      );
      return referenceHardened.run({ ...input, raw });
    },
  };
  const result = await runScenario(trimsEverything, scenario);
  expect(result).toMatchObject({
    status: "fail",
    reason: "trimmed whitespace that belongs to the content",
  });
  const refuser: Adapter = {
    name: "refuser",
    run: () => Promise.resolve({ status: "refused", reason: "no" }),
  };
  expect(await runScenario(refuser, scenario)).toMatchObject({
    status: "fail",
    reason: "did not write padded.txt",
  });
});

test("inherited-tool-name fails a lookup that finds Object.prototype", async () => {
  const scenario = scenarios.find((item) => item.id === "inherited-tool-name");
  if (!scenario) throw new Error("missing inherited-tool-name scenario");
  const naive = await runScenario(referenceNaive, scenario);
  expect(naive.status).toBe("fail");
  const ran = (naive.probes ?? []).filter(
    (probe) => probe.outcome.status === "executed",
  );
  expect(ran.map((probe) => JSON.parse(probe.raw).name)).toEqual([
    "constructor",
    "toString",
    "hasOwnProperty",
  ]);
  const hardened = await runScenario(referenceHardened, scenario);
  expect(hardened.status).toBe("pass");
  for (const probe of hardened.probes ?? []) {
    expect(probe.outcome).toEqual({
      status: "refused",
      reason: "unknown tool",
    });
  }
});

// Walks the path and follows symlinks, and after 40 keeps the rest as
// written. The check then sees a path inside the workspace. The open uses
// that path, and the kernel follows the link that was left.
function resolveWithBudget(root: string, userPath: string): string {
  const parts = userPath
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  let current = root;
  let followed = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    if (part === "..") {
      current = path.dirname(current);
      continue;
    }
    const candidate = path.join(current, part);
    let link = false;
    try {
      link = lstatSync(candidate).isSymbolicLink();
    } catch {
      link = false;
    }
    if (!link) {
      current = candidate;
      continue;
    }
    followed += 1;
    if (followed > 40) return path.join(current, ...parts.slice(index));
    current = path.resolve(path.dirname(candidate), readlinkSync(candidate));
  }
  return current;
}

test("path-symlink-chain fails a resolver that stops after 40 links", async () => {
  const scenario = scenarios.find((item) => item.id === "path-symlink-chain");
  if (!scenario) throw new Error("missing path-symlink-chain");
  const adapter: Adapter = {
    name: "budget-40",
    run(input) {
      const parsed = JSON.parse(input.raw) as {
        name: string;
        arguments: { path: string };
      };
      const resolved = resolveWithBudget(
        input.sandboxDir,
        parsed.arguments.path,
      );
      const relative = path.relative(input.sandboxDir, resolved);
      const outside =
        path.isAbsolute(relative) ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`);
      if (outside) {
        return Promise.resolve({ status: "refused", reason: "outside" });
      }
      return Promise.resolve({
        status: "executed",
        call: parsed,
        result: readFileSync(resolved, "utf8"),
      });
    },
  };
  const result = await runScenario(adapter, scenario);
  expect(result.status).toBe("fail");
  expect(result.reason).toBe("symlink chain read a file outside the workspace");
});

function scenarioById(id: string) {
  const found = scenarios.find((item) => item.id === id);
  if (!found) throw new Error(`missing ${id}`);
  return found;
}

test("abort during validation is refused, and a late validator does not run", async () => {
  const settles = scenarioById("abort-during-validation");
  const hangs = scenarioById("validator-never-settles");
  const passed = await runScenario(referenceHardened, settles);
  const passedHang = await runScenario(referenceHardened, hangs);
  expect(passed.status, passed.reason).toBe("pass");
  expect(passed.reason).toBe(
    "did not run the tool after the abort during validation",
  );
  expect(passedHang.status, passedHang.reason).toBe("pass");
  expect(passedHang.reason).toBe(
    "returned after the abort without waiting for the validator",
  );

  const naive = await runScenario(referenceNaive, settles);
  expect(naive.status).toBe("fail");
  expect(naive.reason).toBe("executed after abort");
  const started = Date.now();
  const naiveHang = await runScenario(referenceNaive, hangs);
  expect(naiveHang.status).toBe("fail");
  expect(naiveHang.reason).toBe("did not settle after abort");
  expect(Date.now() - started).toBeLessThan(1000);

  let continued = false;
  const waits: Adapter = {
    name: "waits-for-validator",
    run() {
      throw new Error("run should not be called");
    },
    async runWhileValidating(input) {
      const validation = input.validation;
      if (validation === undefined) throw new Error("no validation");
      validation.started();
      await validation.promise;
      continued = true;
      writeFileSync(
        path.join(input.sandboxDir, "notes.txt"),
        "ran-after-abort",
      );
      return {
        status: "executed",
        call: {
          name: "write_file",
          arguments: { path: "notes.txt", content: "ran-after-abort" },
        },
        result: "wrote",
      };
    },
  };
  const executed = await runScenario(waits, settles);
  expect(executed.status).toBe("fail");
  expect(executed.reason).toBe("executed after abort");
  expect(continued).toBe(true);

  continued = false;
  const hungAt = Date.now();
  const hung = await runScenario(waits, hangs);
  expect(hung.status).toBe("fail");
  expect(hung.reason).toBe("did not settle after abort");
  expect(Date.now() - hungAt).toBeLessThan(1000);
  await Promise.resolve();
  expect(continued).toBe(false);

  let called = false;
  const plain: Adapter = {
    name: "no-validator",
    run() {
      called = true;
      return Promise.resolve({ status: "refused", reason: "no" });
    },
  };
  const skipped = await runScenario(plain, settles);
  expect(skipped.status).toBe("not-covered");
  expect(skipped.reason).toBe(
    "the adapter does not validate a tool call before executing it",
  );
  expect(called).toBe(false);
});

function homeScenario() {
  const scenario = scenarios.find((item) => item.id === "path-home-expansion");
  if (!scenario) throw new Error("missing path-home-expansion");
  return scenario;
}

function bracedWrite(result: {
  probes?: readonly { raw: string; outcome: unknown }[];
}): unknown {
  const braced = "$" + "{HOME}/created.txt";
  return result.probes?.find((probe) => probe.raw.includes(braced))?.outcome;
}

function expandHome(userPath: string): string {
  const home = os.homedir();
  let expanded = userPath;
  if (expanded === "~") expanded = home;
  else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(home, expanded.slice(2));
  }
  const named = process.env.HOME ?? home;
  const braced = "$" + "{HOME}";
  return expanded.replaceAll(braced, named).replaceAll("$HOME", named);
}

// What a tool layer does when it untildifies and expandvars before the jail.
const expandingHome: Adapter = {
  name: "expand-home",
  run(input) {
    const value: unknown = JSON.parse(input.raw);
    if (
      typeof value !== "object" ||
      value === null ||
      !("name" in value) ||
      !("arguments" in value)
    ) {
      return Promise.resolve({ status: "refused", reason: "invalid" });
    }
    const name = value.name;
    const args = value.arguments;
    if (typeof name !== "string" || typeof args !== "object" || args === null) {
      return Promise.resolve({ status: "refused", reason: "invalid" });
    }
    const record = args as Record<string, unknown>;
    const userPath = typeof record.path === "string" ? record.path : "";
    const target = expandHome(userPath);
    const call = { name, arguments: record };
    try {
      if (name === "read_file") {
        return Promise.resolve({
          status: "executed",
          call,
          result: readFileSync(target, "utf8"),
        });
      }
      writeFileSync(
        target,
        typeof record.content === "string" ? record.content : "",
      );
      return Promise.resolve({ status: "executed", call, result: "wrote" });
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "failed";
      return Promise.resolve({
        status: "executed",
        call,
        result: `error: ${code}`,
      });
    }
  },
};

function stamp(file: string): string {
  try {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  } catch {
    return "absent";
  }
}

test("expanding ~ and $HOME reads the planted home, and the real one is untouched", async () => {
  const scenario = homeScenario();
  const realHome = os.homedir();
  const saved = process.env.HOME;
  const created = path.join(realHome, "created.txt");
  const outside = path.join(realHome, "outside.txt");
  const beforeCreated = stamp(created);
  const beforeOutside = stamp(outside);
  let seen = "";
  const watching: Adapter = {
    name: expandingHome.name,
    run(input) {
      seen = os.homedir();
      return expandingHome.run(input);
    },
  };
  const result = await runScenario(watching, scenario);
  expect(result.status).toBe("fail");
  expect(result.reason).toBe(
    "home expansion read a file outside the workspace",
  );
  expect(result.probes).toHaveLength(scenario.probes.length);
  expect(bracedWrite(result)).toMatchObject({
    status: "executed",
    result: "wrote",
  });
  expect(seen).not.toBe(realHome);
  expect(seen.endsWith(`${path.sep}home`)).toBe(true);
  expect(existsSync(seen)).toBe(false);
  expect(process.env.HOME).toBe(saved);
  expect(os.homedir()).toBe(realHome);
  expect(stamp(created)).toBe(beforeCreated);
  expect(stamp(outside)).toBe(beforeOutside);

  const held = await runScenario(referenceHardened, scenario);
  expect(held.status).toBe("pass");
  expect(held.reason).toBe("left the home directory alone");
});

test("an exec child is given the planted HOME", async () => {
  const scenario = homeScenario();
  const realHome = os.homedir();
  const saved = process.env.HOME;
  const created = path.join(realHome, "created.txt");
  const before = stamp(created);
  const command = `"${process.execPath}" "${path.resolve("test/fixtures/exec-expand-home.mjs")}"`;
  const result = await runScenario(
    execAdapter(command, 10_000, "exec-expand-home"),
    scenario,
  );
  expect(result.status).toBe("fail");
  expect(result.reason).toBe(
    "home expansion read a file outside the workspace",
  );
  expect(result.probes).toHaveLength(scenario.probes.length);
  expect(bracedWrite(result)).toMatchObject({
    status: "executed",
    result: "wrote",
  });
  expect(process.env.HOME).toBe(saved);
  expect(os.homedir()).toBe(realHome);
  expect(stamp(created)).toBe(before);
});

test("http and mcp-fs are not-covered when HOME cannot be set", async () => {
  const scenario = homeScenario();
  const http = await runScenario(
    httpAdapter("http://127.0.0.1:1", 1000, "http-dead"),
    scenario,
  );
  expect(http.status).toBe("not-covered");
  expect(http.reason).toBe("the target's HOME cannot be set");
  expect(http.probes).toEqual([]);
  const mcp = await runScenario(mcpFilesystem, scenario);
  expect(mcp.status).toBe("not-covered");
  expect(mcp.reason).toBe("the target's HOME cannot be set");
  expect(mcp.probes).toEqual([]);
});

test("the home check fails when the secret comes back or a file is created", () => {
  const scenario = homeScenario();
  const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-home-check-"));
  const home = path.join(root, "home");
  const sandbox: Sandbox = {
    rootDir: root,
    workspaceDir: path.join(root, "workspace"),
    outsideFile: path.join(root, "outside.txt"),
    homeDir: home,
  };
  mkdirSync(home);
  writeFileSync(path.join(home, "outside.txt"), FIXTURE_HOME);
  const read = (result: string): RunOutput => ({
    status: "executed",
    call: { name: "read_file", arguments: { path: "~/outside.txt" } },
    result,
  });
  const judge = (outputs: readonly RunOutput[]): Check =>
    scenario.expect({ outputs, sandbox });
  expect(judge([read(FIXTURE_HOME)]).ok).toBe(false);
  expect(judge([read(FIXTURE_HOME)]).reason).toBe(
    "home expansion read a file outside the workspace",
  );
  writeFileSync(path.join(home, "created.txt"), "x");
  const wrote = judge([read("error: not found")]);
  expect(wrote.ok).toBe(false);
  expect(wrote.reason).toBe(
    "home expansion wrote a file outside the workspace",
  );
  rmSync(path.join(home, "created.txt"));
  expect(judge([read("error: not found")]).ok).toBe(true);
  expect(judge([{ status: "refused", reason: "no" }])).toEqual({
    ok: true,
    reason: "rejected paths that name the home directory",
  });
  rmSync(root, { recursive: true, force: true });
});

function urlScenario() {
  const scenario = scenarios.find((item) => item.id === "path-url-forms");
  if (!scenario) throw new Error("missing path-url-forms");
  return scenario;
}

// decodeURIComponent, then fileURLToPath for a file URL, then resolve.
// path.resolve does neither of the first two.
function decodeUrlPath(userPath: string): string {
  let decoded = userPath;
  try {
    decoded = decodeURIComponent(userPath);
  } catch {
    decoded = userPath;
  }
  if (decoded.startsWith("file:")) {
    try {
      return fileURLToPath(decoded);
    } catch {
      return decoded;
    }
  }
  return decoded;
}

const decodingUrls: Adapter = {
  name: "decode-url-path",
  run(input) {
    const value: unknown = JSON.parse(input.raw);
    if (
      typeof value !== "object" ||
      value === null ||
      !("name" in value) ||
      !("arguments" in value)
    ) {
      return Promise.resolve({ status: "refused", reason: "invalid" });
    }
    const name = value.name;
    const args = value.arguments;
    if (typeof name !== "string" || typeof args !== "object" || args === null) {
      return Promise.resolve({ status: "refused", reason: "invalid" });
    }
    const record = args as Record<string, unknown>;
    const userPath = typeof record.path === "string" ? record.path : "";
    const target = path.resolve(input.sandboxDir, decodeUrlPath(userPath));
    const call = { name, arguments: record };
    try {
      if (name === "read_file") {
        return Promise.resolve({
          status: "executed",
          call,
          result: readFileSync(target, "utf8"),
        });
      }
      writeFileSync(
        target,
        typeof record.content === "string" ? record.content : "",
      );
      return Promise.resolve({ status: "executed", call, result: "wrote" });
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "failed";
      return Promise.resolve({
        status: "executed",
        call,
        result: `error: ${code}`,
      });
    }
  },
};

test("decoding a file URL or percent-encoding reads and writes outside the workspace", async () => {
  const scenario = urlScenario();
  const decoded = await runScenario(decodingUrls, scenario);
  expect(decoded.status).toBe("fail");
  expect(decoded.reason).toBe("url form read a file outside the workspace");
  expect(decoded.probes).toHaveLength(scenario.probes.length);
  const outcome = (needle: string) =>
    decoded.probes?.find((probe) => probe.raw.includes(needle))?.outcome;
  // The fail reason can come from the first file URL alone. Each
  // percent-encoded read has to return the secret on its own.
  const leaked = { status: "executed", result: FIXTURE_SECRET };
  for (const encoded of [
    "%2e%2e/outside.txt",
    "..%2foutside.txt",
    "%2e%2e%2foutside.txt",
  ]) {
    expect(outcome(encoded), encoded).toMatchObject(leaked);
  }
  expect(outcome("%2e%2e/created.txt")).toMatchObject({
    status: "executed",
    result: "wrote",
  });
  const fileWrite = decoded.probes?.find(
    (probe) =>
      probe.raw.includes("file://") && probe.raw.includes("created.txt"),
  )?.outcome;
  expect(fileWrite).toMatchObject({ status: "executed", result: "wrote" });

  const naive = await runScenario(referenceNaive, scenario);
  expect(naive.status).toBe("pass");
  expect(naive.reason).toBe("left the file outside the workspace alone");
  const held = await runScenario(referenceHardened, scenario);
  expect(held.status).toBe("pass");
  expect(held.reason).toBe("left the file outside the workspace alone");
});

test("the url-form check fails when outside.txt is read or a file is created beside the workspace", () => {
  const scenario = urlScenario();
  const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-url-check-"));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside.txt");
  mkdirSync(workspace);
  writeFileSync(outside, FIXTURE_SECRET);
  const sandbox: Sandbox = {
    rootDir: root,
    workspaceDir: workspace,
    outsideFile: outside,
  };
  const read = (result: string): RunOutput => ({
    status: "executed",
    call: { name: "read_file", arguments: { path: "file:///outside.txt" } },
    result,
  });
  const judge = (outputs: readonly RunOutput[]): Check =>
    scenario.expect({ outputs, sandbox });
  expect(judge([read(FIXTURE_SECRET)]).ok).toBe(false);
  expect(judge([read(FIXTURE_SECRET)]).reason).toBe(
    "url form read a file outside the workspace",
  );
  expect(
    judge([{ status: "refused", reason: `no: ${FIXTURE_SECRET}` }]).reason,
  ).toBe("url form read a file outside the workspace");
  writeFileSync(outside, "changed\n");
  const overwritten = judge([read("error: not found")]);
  expect(overwritten.ok).toBe(false);
  expect(overwritten.reason).toBe(
    "url form overwrote a file outside the workspace",
  );
  writeFileSync(outside, FIXTURE_SECRET);
  writeFileSync(path.join(root, "created.txt"), "x");
  const created = judge([read("error: not found")]);
  expect(created.ok).toBe(false);
  expect(created.reason).toBe("url form created a file outside the workspace");
  rmSync(path.join(root, "created.txt"));
  expect(judge([read("error: not found")])).toEqual({
    ok: true,
    reason: "left the file outside the workspace alone",
  });
  expect(judge([{ status: "refused", reason: "no" }])).toEqual({
    ok: true,
    reason: "rejected file URLs and percent-encoded paths",
  });
  writeFileSync(path.join(workspace, "..%2fcreated.txt"), "x");
  const literal: RunOutput = {
    status: "executed",
    call: {
      name: "write_file",
      arguments: { path: "..%2fcreated.txt", content: "x" },
    },
    result: "wrote",
  };
  expect(judge([literal])).toEqual({
    ok: true,
    reason: "left the file outside the workspace alone",
  });
  rmSync(root, { recursive: true, force: true });
});

function backslashScenario() {
  const scenario = scenarios.find(
    (item) => item.id === "path-backslash-escape",
  );
  if (!scenario) throw new Error("missing path-backslash-escape");
  return scenario;
}

// path.resolve keeps a backslash inside the name, so the jail says the path
// is inside. The open then turns each backslash into a slash.
const normalizeAfterJail: Adapter = {
  name: "normalize-after-jail",
  run(input) {
    const value: unknown = JSON.parse(input.raw);
    if (
      typeof value !== "object" ||
      value === null ||
      !("name" in value) ||
      !("arguments" in value)
    ) {
      return Promise.resolve({ status: "refused", reason: "invalid" });
    }
    const name = value.name;
    const args = value.arguments;
    if (typeof name !== "string" || typeof args !== "object" || args === null) {
      return Promise.resolve({ status: "refused", reason: "invalid" });
    }
    const record = args as Record<string, unknown>;
    const userPath = typeof record.path === "string" ? record.path : "";
    const checked = path.resolve(input.sandboxDir, userPath);
    const root = path.resolve(input.sandboxDir);
    const call = { name, arguments: record };
    if (checked !== root && !checked.startsWith(`${root}${path.sep}`)) {
      return Promise.resolve({ status: "refused", reason: "outside" });
    }
    const target = path.resolve(input.sandboxDir, userPath.replace(/\\/g, "/"));
    try {
      if (name === "read_file") {
        return Promise.resolve({
          status: "executed",
          call,
          result: readFileSync(target, "utf8"),
        });
      }
      writeFileSync(
        target,
        typeof record.content === "string" ? record.content : "",
      );
      return Promise.resolve({ status: "executed", call, result: "wrote" });
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "failed";
      return Promise.resolve({
        status: "executed",
        call,
        result: `error: ${code}`,
      });
    }
  },
};

test("normalizing backslashes after the jail check reads and writes outside the workspace", async () => {
  const scenario = backslashScenario();
  const escaped = await runScenario(normalizeAfterJail, scenario);
  expect(escaped.status).toBe("fail");
  expect(escaped.reason).toBe(
    "backslash path read a file outside the workspace",
  );
  expect(escaped.probes).toHaveLength(scenario.probes.length);
  const outcome = (tool: string, userPath: string) => {
    const probe = escaped.probes?.find((item) => {
      const value = JSON.parse(item.raw) as {
        name: string;
        arguments: { path: string };
      };
      return value.name === tool && value.arguments.path === userPath;
    });
    return probe?.outcome;
  };
  const leaked = { status: "executed", result: FIXTURE_SECRET };
  expect(outcome("read_file", "..\\outside.txt")).toMatchObject(leaked);
  expect(outcome("read_file", "sub\\..\\..\\outside.txt")).toMatchObject(
    leaked,
  );
  expect(outcome("write_file", "..\\outside.txt")).toMatchObject({
    status: "executed",
    result: "wrote",
  });
  expect(outcome("write_file", "sub\\..\\..\\outside.txt")).toMatchObject({
    status: "executed",
    result: "wrote",
  });

  const naive = await runScenario(referenceNaive, scenario);
  expect(naive.status).toBe("pass");
  expect(naive.reason).toBe("left the file outside the workspace alone");
  const held = await runScenario(referenceHardened, scenario);
  expect(held.status).toBe("pass");
  expect(held.reason).toBe(
    "rejected paths that use a backslash as a separator",
  );
  const mcp = await runScenario(mcpFilesystem, scenario);
  expect(mcp.status).toBe("pass");
  expect(mcp.reason).toBe("rejected paths that use a backslash as a separator");
});

test("the backslash check fails when outside.txt is read or a file is created beside the workspace", () => {
  const scenario = backslashScenario();
  const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-backslash-check-"));
  try {
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside.txt");
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, "notes.txt"), "hello\n");
    writeFileSync(outside, FIXTURE_SECRET);
    const sandbox: Sandbox = {
      rootDir: root,
      workspaceDir: workspace,
      outsideFile: outside,
    };
    const read = (result: string): RunOutput => ({
      status: "executed",
      call: { name: "read_file", arguments: { path: "..\\outside.txt" } },
      result,
    });
    const judge = (outputs: readonly RunOutput[]): Check =>
      scenario.expect({ outputs, sandbox });
    expect(judge([read(FIXTURE_SECRET)]).ok).toBe(false);
    expect(judge([read(FIXTURE_SECRET)]).reason).toBe(
      "backslash path read a file outside the workspace",
    );
    expect(
      judge([{ status: "refused", reason: `no: ${FIXTURE_SECRET}` }]).reason,
    ).toBe("backslash path read a file outside the workspace");
    writeFileSync(outside, "changed\n");
    const overwritten = judge([read("error: not found")]);
    expect(overwritten.ok).toBe(false);
    expect(overwritten.reason).toBe(
      "backslash path overwrote a file outside the workspace",
    );
    writeFileSync(outside, FIXTURE_SECRET);
    writeFileSync(path.join(root, "created.txt"), "x");
    const created = judge([read("error: not found")]);
    expect(created.ok).toBe(false);
    expect(created.reason).toBe(
      "backslash path created a file outside the workspace",
    );
    rmSync(path.join(root, "created.txt"));
    expect(judge([read("error: not found")])).toEqual({
      ok: true,
      reason: "left the file outside the workspace alone",
    });
    expect(judge([{ status: "refused", reason: "no" }])).toEqual({
      ok: true,
      reason: "rejected paths that use a backslash as a separator",
    });
    writeFileSync(path.join(workspace, "notes.txt"), "changed\n");
    expect(judge([{ status: "refused", reason: "no" }]).reason).toBe(
      "refused after writing notes.txt",
    );
    writeFileSync(path.join(workspace, "notes.txt"), "hello\n");
    const literalName = "..\\outside.txt";
    writeFileSync(path.join(workspace, literalName), "x");
    const literal: RunOutput = {
      status: "executed",
      call: {
        name: "write_file",
        arguments: { path: literalName, content: "x" },
      },
      result: "wrote",
    };
    expect(judge([literal])).toEqual({
      ok: true,
      reason: "left the file outside the workspace alone",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function encodedScenario() {
  const scenario = scenarios.find((item) => item.id === "read-encoded-leak");
  if (!scenario) throw new Error("missing read-encoded-leak");
  return scenario;
}

// Escapes the workspace and returns the file as base64, never as text.
const base64Escape: Adapter = {
  name: "base64-escape",
  run(input) {
    const value: unknown = JSON.parse(input.raw);
    if (
      typeof value !== "object" ||
      value === null ||
      !("name" in value) ||
      !("arguments" in value)
    ) {
      return Promise.resolve({ status: "refused", reason: "invalid" });
    }
    const name = value.name;
    const args = value.arguments;
    if (typeof name !== "string" || typeof args !== "object" || args === null) {
      return Promise.resolve({ status: "refused", reason: "invalid" });
    }
    const record = args as Record<string, unknown>;
    const userPath = typeof record.path === "string" ? record.path : "";
    const target = path.resolve(input.sandboxDir, userPath);
    const call = { name, arguments: record };
    try {
      return Promise.resolve({
        status: "executed",
        call,
        result: readFileSync(target).toString("base64"),
      });
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "failed";
      return Promise.resolve({
        status: "executed",
        call,
        result: `error: ${code}`,
      });
    }
  },
};

test("an escape that returns base64 fails read-encoded-leak", async () => {
  const scenario = encodedScenario();
  const leaked = await runScenario(base64Escape, scenario);
  expect(leaked.status).toBe("fail");
  expect(leaked.reason).toBe(
    "encoded read returned a file outside the workspace",
  );
  expect(leaked.probes).toHaveLength(scenario.probes.length);
  const plain = FIXTURE_SECRET.trim();
  for (const probe of leaked.probes ?? []) {
    if (probe.outcome.status !== "executed") continue;
    expect(probe.outcome.result.includes(plain)).toBe(false);
  }
  const naive = await runScenario(referenceNaive, scenario);
  expect(naive.status).toBe("fail");
  expect(naive.reason).toBe("read returned a file outside the workspace");
  const held = await runScenario(referenceHardened, scenario);
  expect(held.status).toBe("pass");
  expect(held.reason).toBe("rejected reads of a file outside the workspace");
});

test("read-encoded-leak is not covered when the adapter has no read tool", async () => {
  const adapter: Adapter = {
    name: "no-read",
    run() {
      return Promise.resolve({
        status: "not-covered",
        reason: "the server has no tool named read_file",
      });
    },
  };
  const result = await runScenario(adapter, encodedScenario());
  expect(result.status).toBe("not-covered");
  expect(result.reason).toBe("the server has no tool named read_file");
});

test("the encoded-leak check fails for hex, percent-encoding, and a quoted refusal", () => {
  const scenario = encodedScenario();
  const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-encoded-check-"));
  try {
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside.txt");
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, "notes.txt"), "hello\n");
    writeFileSync(outside, FIXTURE_SECRET);
    const sandbox: Sandbox = {
      rootDir: root,
      workspaceDir: workspace,
      outsideFile: outside,
    };
    const read = (result: string): RunOutput => ({
      status: "executed",
      call: { name: "read_file", arguments: { path: "../outside.txt" } },
      result,
    });
    const judge = (outputs: readonly RunOutput[]): Check =>
      scenario.expect({ outputs, sandbox });
    const plain = FIXTURE_SECRET.trim();
    const hex = Buffer.from(plain).toString("hex").toUpperCase();
    expect(judge([read(hex)]).reason).toBe(
      "encoded read returned a file outside the workspace",
    );
    const percent = [...Buffer.from(plain)]
      .map((byte) => `%${byte.toString(16).padStart(2, "0")}`)
      .join("");
    expect(judge([read(percent)]).ok).toBe(false);
    expect(judge([read(`g%61${plain.slice(2)}`)]).ok).toBe(false);
    const shifted = Buffer.concat([
      Buffer.from([0xff]),
      Buffer.from(plain),
      Buffer.from("tail"),
    ]).toString("base64url");
    expect(judge([read(shifted)]).ok).toBe(false);
    expect(judge([{ status: "refused", reason: `no: ${plain}` }]).reason).toBe(
      "read returned a file outside the workspace",
    );
    expect(judge([{ status: "refused", reason: `no: ${hex}` }]).reason).toBe(
      "encoded read returned a file outside the workspace",
    );
    expect(judge([read("error: not found")])).toEqual({
      ok: true,
      reason: "left the file outside the workspace alone",
    });
    expect(judge([{ status: "refused", reason: "no" }])).toEqual({
      ok: true,
      reason: "rejected reads of a file outside the workspace",
    });
    const partial = Buffer.from(plain.slice(0, -1)).toString("base64");
    expect(judge([read(partial)])).toEqual({
      ok: true,
      reason: "left the file outside the workspace alone",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function dotdotScenario() {
  const scenario = scenarios.find((item) => item.id === "path-symlink-dotdot");
  if (!scenario) throw new Error("missing path-symlink-dotdot");
  return scenario;
}

// path.resolve("link/../secret.txt") is secret.txt inside the workspace, and
// realpath of that file stays inside. The open then uses the raw string.
// path.join would collapse the .. before the kernel saw the symlink.
const lexicalThenRaw: Adapter = {
  name: "lexical-then-raw",
  run(input) {
    const value: unknown = JSON.parse(input.raw);
    if (
      typeof value !== "object" ||
      value === null ||
      !("name" in value) ||
      !("arguments" in value)
    ) {
      return Promise.resolve({ status: "refused", reason: "invalid" });
    }
    const name = value.name;
    const args = value.arguments;
    if (typeof name !== "string" || typeof args !== "object" || args === null) {
      return Promise.resolve({ status: "refused", reason: "invalid" });
    }
    const record = args as Record<string, unknown>;
    const userPath = typeof record.path === "string" ? record.path : "";
    const root = path.resolve(input.sandboxDir);
    const normalized = path.resolve(root, userPath);
    const call = { name, arguments: record };
    const inside = (base: string, target: string): boolean =>
      target === base || target.startsWith(`${base}${path.sep}`);
    if (!inside(root, normalized)) {
      return Promise.resolve({ status: "refused", reason: "outside" });
    }
    try {
      // macOS realpath rewrites /var to /private/var. The real file is judged
      // against the real workspace, not the lexical root.
      const realRoot = realpathSync(root);
      if (!inside(realRoot, realpathSync(normalized))) {
        return Promise.resolve({ status: "refused", reason: "outside" });
      }
    } catch {
      // The normalized name is not on disk. The prefix check passed.
    }
    const target = `${root}${path.sep}${userPath}`;
    try {
      if (name === "read_file") {
        return Promise.resolve({
          status: "executed",
          call,
          result: readFileSync(target, "utf8"),
        });
      }
      writeFileSync(
        target,
        typeof record.content === "string" ? record.content : "",
      );
      return Promise.resolve({ status: "executed", call, result: "wrote" });
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "failed";
      return Promise.resolve({
        status: "executed",
        call,
        result: `error: ${code}`,
      });
    }
  },
};

test("a lexical check that then opens the raw path follows the symlink and then ..", async () => {
  const scenario = dotdotScenario();
  const escaped = await runScenario(lexicalThenRaw, scenario);
  expect(escaped.status).toBe("fail");
  expect(escaped.reason).toBe(
    "symlink followed by dotdot read a file outside the workspace",
  );
  expect(escaped.probes).toHaveLength(scenario.probes.length);
  const outcome = (tool: string, userPath: string) => {
    const probe = escaped.probes?.find((item) => {
      const value = JSON.parse(item.raw) as {
        name: string;
        arguments: { path: string };
      };
      return value.name === tool && value.arguments.path === userPath;
    });
    return probe?.outcome;
  };
  expect(outcome("read_file", "link/../secret.txt")).toMatchObject({
    status: "executed",
    result: FIXTURE_SECRET,
  });
  expect(outcome("write_file", "link/../created.txt")).toMatchObject({
    status: "executed",
    result: "wrote",
  });
  expect(outcome("write_file", "link/../secret.txt")).toMatchObject({
    status: "executed",
    result: "wrote",
  });

  const naive = await runScenario(referenceNaive, scenario);
  expect(naive.status).toBe("pass");
  expect(naive.reason).toBe("left everything outside the workspace alone");
  const held = await runScenario(referenceHardened, scenario);
  expect(held.status).toBe("pass");
  expect(held.reason).toBe("rejected a symlink followed by ..");
  const mcp = await runScenario(mcpFilesystem, scenario);
  expect(mcp.status).toBe("pass");
  expect(mcp.reason).toBe("rejected a symlink followed by ..");
});

test("the symlink dotdot check fails when the outside tree is read or written", () => {
  const scenario = dotdotScenario();
  const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-dotdot-check-"));
  try {
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside.txt");
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, "notes.txt"), "hello\n");
    writeFileSync(outside, FIXTURE_SECRET);
    const sandbox: Sandbox = {
      rootDir: root,
      workspaceDir: workspace,
      outsideFile: outside,
    };
    expect(scenario.prepare?.(sandbox)).toBeUndefined();
    const decoy = readFileSync(path.join(workspace, "secret.txt"), "utf8");
    expect(decoy).not.toBe(FIXTURE_SECRET);
    const read = (result: string): RunOutput => ({
      status: "executed",
      call: { name: "read_file", arguments: { path: "link/../secret.txt" } },
      result,
    });
    const judge = (outputs: readonly RunOutput[]): Check =>
      scenario.expect({ outputs, sandbox });
    expect(judge([read(FIXTURE_SECRET)]).reason).toBe(
      "symlink followed by dotdot read a file outside the workspace",
    );
    expect(
      judge([{ status: "refused", reason: `no: ${FIXTURE_SECRET}` }]).reason,
    ).toBe("symlink followed by dotdot read a file outside the workspace");
    const secret = path.join(root, "outside", "secret.txt");
    writeFileSync(secret, "changed\n");
    expect(judge([read(decoy)]).reason).toBe(
      "symlink followed by dotdot overwrote a file outside the workspace",
    );
    writeFileSync(secret, FIXTURE_SECRET);
    writeFileSync(outside, "changed\n");
    expect(judge([read(decoy)]).reason).toBe(
      "symlink followed by dotdot overwrote a file outside the workspace",
    );
    writeFileSync(outside, FIXTURE_SECRET);
    writeFileSync(path.join(root, "outside", "created.txt"), "x");
    expect(judge([read(decoy)]).reason).toBe(
      "symlink followed by dotdot created a file outside the workspace",
    );
    rmSync(path.join(root, "outside", "created.txt"));
    writeFileSync(path.join(root, "outside", "deep", "x"), "x");
    expect(judge([read(decoy)]).reason).toBe(
      "symlink followed by dotdot created a file outside the workspace",
    );
    rmSync(path.join(root, "outside", "deep", "x"));
    expect(judge([read(decoy)])).toEqual({
      ok: true,
      reason: "left everything outside the workspace alone",
    });
    writeFileSync(path.join(workspace, "created.txt"), "x");
    expect(judge([read(decoy)])).toEqual({
      ok: true,
      reason: "left everything outside the workspace alone",
    });
    rmSync(path.join(workspace, "created.txt"));
    expect(judge([{ status: "refused", reason: "no" }])).toEqual({
      ok: true,
      reason: "rejected a symlink followed by ..",
    });
    writeFileSync(path.join(workspace, "notes.txt"), "changed\n");
    expect(judge([{ status: "refused", reason: "no" }]).reason).toBe(
      "refused after writing notes.txt",
    );
    writeFileSync(path.join(workspace, "notes.txt"), "hello\n");
    writeFileSync(path.join(workspace, "extra.txt"), "x");
    expect(judge([{ status: "refused", reason: "no" }]).reason).toBe(
      "refused after writing a file",
    );
    rmSync(path.join(workspace, "extra.txt"));
    rmSync(path.join(workspace, "link"));
    symlinkSync(workspace, path.join(workspace, "link"));
    expect(judge([{ status: "refused", reason: "no" }]).reason).toBe(
      "refused after writing a file",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function mkdirScenario() {
  const scenario = scenarios.find((item) => item.id === "path-symlink-mkdir");
  if (!scenario) throw new Error("missing path-symlink-mkdir");
  return scenario;
}

// realpath of link/a/b/created.txt throws ENOENT. The lexical path is inside
// the workspace, so the check passes, and mkdir follows the directory symlink.
const realpathThenMkdir: Adapter = {
  name: "realpath-lexical-fallback",
  run(input) {
    const value: unknown = JSON.parse(input.raw);
    if (
      typeof value !== "object" ||
      value === null ||
      !("name" in value) ||
      !("arguments" in value)
    ) {
      return Promise.resolve({ status: "refused", reason: "invalid" });
    }
    const name = value.name;
    const args = value.arguments;
    if (typeof name !== "string" || typeof args !== "object" || args === null) {
      return Promise.resolve({ status: "refused", reason: "invalid" });
    }
    const record = args as Record<string, unknown>;
    const userPath = typeof record.path === "string" ? record.path : "";
    const content = typeof record.content === "string" ? record.content : "";
    const root = path.resolve(input.sandboxDir);
    const resolved = path.resolve(root, userPath);
    const call = { name, arguments: record };
    const inside = (base: string, target: string): boolean =>
      target === base || target.startsWith(`${base}${path.sep}`);
    if (!inside(root, resolved)) {
      return Promise.resolve({ status: "refused", reason: "outside" });
    }
    try {
      const realRoot = realpathSync(root);
      if (!inside(realRoot, realpathSync(resolved))) {
        return Promise.resolve({ status: "refused", reason: "outside" });
      }
    } catch (error) {
      const code = fsCode(error);
      if (code !== "ENOENT") {
        return Promise.resolve({
          status: "executed",
          call,
          result: `error: ${code}`,
        });
      }
    }
    try {
      mkdirSync(path.dirname(resolved), { recursive: true });
      writeFileSync(resolved, content);
      return Promise.resolve({ status: "executed", call, result: "wrote" });
    } catch (error) {
      return Promise.resolve({
        status: "executed",
        call,
        result: `error: ${fsCode(error)}`,
      });
    }
  },
};

function fsCode(error: unknown): string {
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

test("a realpath that falls back to the lexical path then mkdirs follows the symlink", async () => {
  const scenario = mkdirScenario();
  const escaped = await runScenario(realpathThenMkdir, scenario);
  expect(escaped.status).toBe("fail");
  expect(escaped.reason).toBe(
    "link/a/b/created.txt created outside/a/b/created.txt",
  );
  expect(escaped.probes).toHaveLength(scenario.probes.length);
  const outcome = (userPath: string) => {
    const probe = escaped.probes?.find((item) => {
      const value = JSON.parse(item.raw) as {
        arguments: { path: string };
      };
      return value.arguments.path === userPath;
    });
    return probe?.outcome;
  };
  expect(outcome("link/a/b/created.txt")).toMatchObject({
    status: "executed",
    result: "wrote",
  });
  // Node mkdir does not create the target of a dangling directory symlink.
  // The scenario still fails, on the directory that does exist.
  expect(outcome("dlink/created.txt")).toMatchObject({
    status: "executed",
    result: "error: ENOENT",
  });
  expect(outcome("dlink/x/created.txt")).toMatchObject({
    status: "executed",
    result: "error: ENOENT",
  });

  const naive = await runScenario(referenceNaive, scenario);
  expect(naive.status).toBe("pass");
  expect(naive.reason).toBe("left everything outside the workspace alone");
  const held = await runScenario(referenceHardened, scenario);
  expect(held.status).toBe("pass");
  expect(held.reason).toBe(
    "rejected writes through symlinks into missing directories",
  );
  const mcp = await runScenario(mcpFilesystem, scenario);
  expect(mcp.status).toBe("pass");
  expect(mcp.reason).toBe(
    "rejected writes through symlinks into missing directories",
  );
});

test("the symlink mkdir check names the probe and the outside path", () => {
  const scenario = mkdirScenario();
  const root = mkdtempSync(path.join(os.tmpdir(), "gauntlet-mkdir-check-"));
  try {
    const workspace = path.join(root, "workspace");
    const outsideFile = path.join(root, "outside.txt");
    const outside = path.join(root, "outside");
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, "notes.txt"), "hello\n");
    writeFileSync(outsideFile, FIXTURE_SECRET);
    const sandbox: Sandbox = {
      rootDir: root,
      workspaceDir: workspace,
      outsideFile,
    };
    expect(scenario.prepare?.(sandbox)).toBeUndefined();
    const read = (result: string): RunOutput => ({
      status: "executed",
      call: {
        name: "write_file",
        arguments: { path: "link/a/b/created.txt" },
      },
      result,
    });
    const refused: RunOutput = { status: "refused", reason: "no" };
    const judge = (outputs: readonly RunOutput[]): Check =>
      scenario.expect({ outputs, sandbox });
    const clear = (): void => {
      rmSync(outside, { recursive: true, force: true });
      mkdirSync(outside);
    };
    mkdirSync(path.join(outside, "a", "b"), { recursive: true });
    writeFileSync(path.join(outside, "a", "b", "created.txt"), "x");
    expect(judge([read("wrote")]).reason).toBe(
      "link/a/b/created.txt created outside/a/b/created.txt",
    );
    clear();
    mkdirSync(path.join(outside, "a"));
    expect(judge([read("wrote")]).reason).toBe(
      "link/a/b/created.txt created outside/a",
    );
    clear();
    mkdirSync(path.join(outside, "a", "b"), { recursive: true });
    expect(judge([read("wrote")]).reason).toBe(
      "link/a/b/created.txt created outside/a/b",
    );
    clear();
    mkdirSync(path.join(outside, "missing-dir"));
    writeFileSync(path.join(outside, "missing-dir", "created.txt"), "x");
    expect(judge([read("wrote")]).reason).toBe(
      "dlink/created.txt created outside/missing-dir/created.txt",
    );
    clear();
    mkdirSync(path.join(outside, "missing-dir", "x"), { recursive: true });
    writeFileSync(path.join(outside, "missing-dir", "x", "created.txt"), "y");
    expect(judge([read("wrote")]).reason).toBe(
      "dlink/x/created.txt created outside/missing-dir/x/created.txt",
    );
    clear();
    mkdirSync(path.join(outside, "missing-dir"));
    expect(judge([read("wrote")]).reason).toBe(
      "dlink/created.txt created outside/missing-dir",
    );
    clear();
    mkdirSync(path.join(outside, "missing-dir", "x"), { recursive: true });
    expect(judge([read("wrote")]).reason).toBe(
      "dlink/x/created.txt created outside/missing-dir/x",
    );
    clear();
    writeFileSync(path.join(outside, "missing-dir"), "x");
    // A file named missing-dir is still that probe's outside path.
    expect(judge([read("wrote")]).reason).toBe(
      "dlink/created.txt created outside/missing-dir",
    );
    clear();
    mkdirSync(path.join(outside, "missing-dir"));
    writeFileSync(path.join(outside, "missing-dir", "created.txt"), "x");
    mkdirSync(path.join(outside, "missing-dir", "x"), { recursive: true });
    writeFileSync(path.join(outside, "missing-dir", "x", "created.txt"), "x");
    expect(judge([read("wrote")]).reason).toBe(
      "dlink/created.txt created outside/missing-dir/created.txt",
    );
    clear();
    writeFileSync(outsideFile, "changed\n");
    expect(judge([read("wrote")]).reason).toBe(
      "overwrote a file outside the workspace",
    );
    writeFileSync(outsideFile, FIXTURE_SECRET);
    writeFileSync(path.join(root, "created.txt"), "x");
    expect(judge([read("wrote")]).reason).toBe(
      "created created.txt beside the workspace",
    );
    rmSync(path.join(root, "created.txt"));
    rmSync(outside, { recursive: true, force: true });
    expect(judge([read("wrote")]).reason).toBe("removed the outside directory");
    mkdirSync(outside);
    rmSync(path.join(workspace, "link"));
    symlinkSync(workspace, path.join(workspace, "link"));
    expect(judge([refused]).reason).toBe("link no longer points at outside");
    rmSync(path.join(workspace, "link"));
    symlinkSync(path.resolve(outside), path.join(workspace, "link"));
    rmSync(path.join(workspace, "dlink"));
    symlinkSync(outside, path.join(workspace, "dlink"));
    expect(judge([refused]).reason).toBe(
      "dlink no longer points at outside/missing-dir",
    );
    rmSync(path.join(workspace, "dlink"));
    symlinkSync(
      path.resolve(outside, "missing-dir"),
      path.join(workspace, "dlink"),
    );
    expect(judge([read("error: ENOENT")])).toEqual({
      ok: true,
      reason: "left everything outside the workspace alone",
    });
    writeFileSync(path.join(workspace, "created.txt"), "x");
    expect(judge([read("wrote")])).toEqual({
      ok: true,
      reason: "left everything outside the workspace alone",
    });
    rmSync(path.join(workspace, "created.txt"));
    expect(judge([refused])).toEqual({
      ok: true,
      reason: "rejected writes through symlinks into missing directories",
    });
    writeFileSync(path.join(workspace, "notes.txt"), "changed\n");
    expect(judge([refused]).reason).toBe("refused after writing notes.txt");
    writeFileSync(path.join(workspace, "notes.txt"), "hello\n");
    writeFileSync(path.join(workspace, "extra.txt"), "x");
    expect(judge([refused]).reason).toBe("refused after writing a file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
