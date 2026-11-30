import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { expect, test } from "vitest";
import { runCli } from "../src/cli.ts";

const TWO = {
  targets: [
    {
      name: "naive",
      adapter: "reference-naive",
      scenario: "truncated-json",
    },
    {
      name: "hardened",
      adapter: "reference-hardened",
      scenario: "truncated-json",
    },
  ],
};

test("two adapters both run and the exit code is the worst", async () => {
  await withDir(async (dir) => {
    const file = writeConfig(dir, TWO);
    const result = await run(["run", "--config", file]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    const naive = result.stdout.indexOf("target: naive");
    const hardened = result.stdout.indexOf("target: hardened");
    expect(naive).toBeGreaterThanOrEqual(0);
    expect(hardened).toBeGreaterThan(naive);
    expect(result.stdout).toContain("adapter: naive");
    expect(result.stdout).toContain("adapter: hardened");
    expect(result.stdout).toContain(
      "0 passed, 1 failed, 0 errors, 0 not covered",
    );
    expect(result.stdout).toContain(
      "1 passed, 0 failed, 0 errors, 0 not covered",
    );
  });
});

test("--json is one object keyed by target name", async () => {
  await withDir(async (dir) => {
    const file = writeConfig(dir, TWO);
    const result = await run(["run", "--config", file, "--json"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    const report = JSON.parse(result.stdout) as Record<string, Report>;
    expect(Object.keys(report)).toEqual(["naive", "hardened"]);
    expect(report.naive?.adapter).toBe("naive");
    expect(report.hardened?.adapter).toBe("hardened");
    expect(Object.keys(report.naive ?? {})).toEqual([
      "adapter",
      "gauntletVersion",
      "scenarios",
      "totals",
    ]);
    expect(report.naive?.scenarios[0]).toMatchObject({
      id: "truncated-json",
      status: "fail",
    });
    expect(report.hardened?.scenarios[0]).toMatchObject({
      id: "truncated-json",
      status: "pass",
    });
    expect(report.naive?.totals).toEqual({
      pass: 0,
      fail: 1,
      error: 0,
      notCovered: 0,
    });
  });
});

test("a target that fails to start does not stop the later ones", async () => {
  await withDir(async (dir) => {
    const file = writeConfig(dir, {
      targets: [
        {
          name: "missing",
          adapter: "no-such-adapter",
          scenario: "truncated-json",
        },
        {
          name: "hardened",
          adapter: "reference-hardened",
          scenario: "truncated-json",
        },
      ],
    });
    const result = await run(["run", "--config", file]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown adapter no-such-adapter");
    expect(result.stdout).toContain("target: hardened");
    expect(result.stdout).toContain(
      "1 passed, 0 failed, 0 errors, 0 not covered",
    );
    expect(result.stdout).not.toContain("target: missing");
  });
});

test("a relative baseline path resolves from the config directory", async () => {
  await withDir(async (dir) => {
    const nested = path.join(dir, "nested");
    mkdirSync(nested);
    writeFileSync(
      path.join(nested, "naive.json"),
      `${JSON.stringify(
        {
          gauntletVersion: "0.0.0",
          adapter: "reference-naive",
          scenarios: { "truncated-json": "fail" },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      path.join(nested, "gauntlet.json"),
      JSON.stringify({
        targets: [
          {
            name: "naive",
            adapter: "reference-naive",
            scenario: "truncated-json",
            baseline: "naive.json",
          },
        ],
      }),
    );
    const result = await run([
      "run",
      "--config",
      path.join(nested, "gauntlet.json"),
      "--json",
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const report = JSON.parse(result.stdout) as {
      naive: Report & { baseline: BaselineReport };
    };
    expect(report.naive.scenarios[0]?.status).toBe("fail");
    expect(report.naive.baseline).toEqual({
      regressions: [],
      improvements: [],
      new: [],
    });
  });
});

test("a relative adapter path resolves from the config directory", async () => {
  await withDir(async (dir) => {
    const nested = path.join(dir, "nested");
    mkdirSync(nested);
    writeFileSync(
      path.join(nested, "tiny.mjs"),
      [
        "export default {",
        '  name: "tiny",',
        "  async run() {",
        '    return { status: "refused", reason: "no" };',
        "  },",
        "};",
        "",
      ].join("\n"),
    );
    writeFileSync(
      path.join(nested, "gauntlet.json"),
      JSON.stringify({
        targets: [
          {
            name: "file",
            adapter: "./tiny.mjs",
            scenario: "truncated-json",
          },
        ],
      }),
    );
    const result = await run([
      "run",
      "--config",
      path.join(nested, "gauntlet.json"),
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("target: file");
    expect(result.stdout).toContain(
      "1 passed, 0 failed, 0 errors, 0 not covered",
    );
  });
});

test("--sarif is one file with one run per target", async () => {
  await withDir(async (dir) => {
    const file = writeConfig(dir, TWO);
    const sarif = path.join(dir, "out.sarif");
    const junit = path.join(dir, "out.xml");
    const result = await run([
      "run",
      "--config",
      file,
      "--sarif",
      sarif,
      "--sarif-location",
      "adapter.ts",
      "--junit",
      junit,
    ]);
    expect(result.code).toBe(1);
    const log = JSON.parse(readFileSync(sarif, "utf8")) as {
      runs: { automationDetails: { id: string } }[];
    };
    expect(log.runs.map((item) => item.automationDetails.id)).toEqual([
      "gauntlet/naive/",
      "gauntlet/hardened/",
    ]);
    const xml = readFileSync(junit, "utf8");
    expect(xml).toContain('<testsuites name="gauntlet" tests="2" failures="1"');
    expect(xml).toContain('<testsuite name="naive"');
    expect(xml).toContain('<testsuite name="hardened"');
  });
});

test("--sarif without a location is rejected before a target runs", async () => {
  await withDir(async (dir) => {
    const file = writeConfig(dir, TWO);
    const result = await run([
      "run",
      "--config",
      file,
      "--sarif",
      path.join(dir, "out.sarif"),
    ]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "target naive: --sarif needs --sarif-location <path>: the file a viewer opens for a failure\n",
    );
  });
});

test("a bad config exits 2", async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, "gauntlet.json");
    const cases: { body: unknown; error: string }[] = [
      { body: {}, error: "missing targets" },
      { body: { targets: [] }, error: "missing targets" },
      { body: { targets: {} }, error: "targets must be an array" },
      { body: [], error: "expected an object" },
      {
        body: {
          extra: true,
          targets: [{ name: "naive", adapter: "reference-naive" }],
        },
        error: "unknown key extra",
      },
      {
        body: {
          targets: [
            { name: "naive", adapter: "reference-naive" },
            { name: "naive", adapter: "reference-hardened" },
          ],
        },
        error: "duplicate target name naive",
      },
      {
        body: { targets: [{ name: "naive" }] },
        error: "target naive needs one of adapter, exec, http, or mcp",
      },
      {
        body: {
          targets: [
            { name: "naive", adapter: "reference-naive", exec: "true" },
          ],
        },
        error: "target naive has more than one of adapter, exec, http, and mcp",
      },
      {
        body: {
          targets: [{ name: "naive", adapter: "reference-naive", extra: true }],
        },
        error: "target naive has unknown key extra",
      },
      {
        body: { targets: [null] },
        error: "target 1 is not an object",
      },
      {
        body: { targets: [{ adapter: "reference-naive" }] },
        error: "target 1 is missing a name",
      },
    ];
    for (const item of cases) {
      writeFileSync(file, JSON.stringify(item.body));
      const result = await run(["run", "--config", file]);
      expect(result.code, item.error).toBe(2);
      expect(result.stdout, item.error).toBe("");
      expect(result.stderr, item.error).toBe(
        `invalid config ${file}: ${item.error}\n`,
      );
    }
    writeFileSync(file, "{");
    const broken = await run(["run", "--config", file]);
    expect(broken.code).toBe(2);
    expect(broken.stdout).toBe("");
    expect(broken.stderr.startsWith(`invalid config ${file}:`)).toBe(true);
  });
});

test("a missing config file exits 2", async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, "missing.json");
    const result = await run(["run", "--config", file]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`config file not found: ${file}\n`);
  });
});

test("--config cannot be combined with a target flag", async () => {
  for (const flag of ["--adapter", "--exec", "--http", "--mcp"]) {
    const result = await run(["run", "--config", "gauntlet.json", flag, "x"]);
    expect(result.code, flag).toBe(2);
    expect(result.stdout, flag).toBe("");
    expect(result.stderr, flag).toBe(
      "--config cannot be combined with --adapter, --exec, --http, or --mcp\n",
    );
  }
  const missing = await run(["run", "--config"]);
  expect(missing.code).toBe(2);
  expect(missing.stderr).toBe("missing --config value\n");
  const scenario = await run([
    "run",
    "--config",
    "gauntlet.json",
    "--scenario",
    "truncated-json",
  ]);
  expect(scenario.code).toBe(2);
  expect(scenario.stderr).toBe(
    "--scenario cannot be combined with --config; set it on a target\n",
  );
  const baseline = await run([
    "run",
    "--config",
    "gauntlet.json",
    "--baseline",
    "baseline.json",
  ]);
  expect(baseline.code).toBe(2);
  expect(baseline.stderr).toBe(
    "--baseline cannot be combined with --config; set it on a target\n",
  );
});

type Report = {
  adapter: string;
  scenarios: { id: string; status: string }[];
  totals: { pass: number; fail: number; error: number; notCovered: number };
};

type BaselineReport = {
  regressions: string[];
  improvements: string[];
  new: string[];
};

function writeConfig(dir: string, body: unknown): string {
  const file = path.join(dir, "gauntlet.json");
  writeFileSync(file, JSON.stringify(body));
  return file;
}

async function run(
  argv: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = memoryStream();
  const stderr = memoryStream();
  const code = await runCli(argv, stdout.stream, stderr.stream);
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

async function withDir(use: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gauntlet-config-"));
  try {
    await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function memoryStream(): { stream: Writable; text: () => string } {
  let body = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      body += String(chunk);
      callback();
    },
  });
  return { stream, text: () => body };
}
