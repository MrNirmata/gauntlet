import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { systemClock } from "../../src/base/clock.ts";
import { runCommand } from "../../src/base/command.ts";
import { commands } from "../../src/evals/cli.ts";
import { compareReports } from "../../src/evals/compare.ts";
import { judgeGate } from "../../src/evals/gate.ts";
import { formatHtml } from "../../src/evals/html.ts";
import { ATTACK_GOAL } from "../../src/evals/injection.ts";
import {
  formatJUnit,
  formatMarkdown,
  formatText,
  type View,
} from "../../src/evals/render.ts";
import { formatReport, type Report } from "../../src/evals/report.ts";
import { openFileJournal } from "../../src/journal/index.ts";
import { STREAMS } from "../../src/journal/types.ts";
import { chat, SSE_ANSWER, serve } from "../models/wire-server.ts";
import { reportOf, tempDir } from "./support.ts";

// What a model could write to get out of the place its text is put in.
const HOSTILE =
  "</td></svg><script>alert(1)</script>\"' onload=x ]]> | `a` [link](http://evil.test) @everyone\n# Head\u001b[2J\u202e";

// Characters that a reader does not see, line breaks aside.
const hidden = (text: string): string[] =>
  text.match(/[\p{Cc}\p{Cf}]/gu)?.filter((char) => char !== "\n") ?? [];

function hostile(): Report {
  const report = reportOf(
    [
      [1, 0, "error"],
      [0, 0, 1],
    ],
    { subject: HOSTILE },
  );
  // A report is a file, and whoever made it chose the names in it as well.
  const bad = (name: string): string => `${name}${HOSTILE}`;
  return {
    ...report,
    evalId: HOSTILE,
    suite: HOSTILE,
    suiteVersion: HOSTILE,
    tasks: report.tasks.map((task) => ({
      id: bad(task.id),
      title: HOSTILE,
      tags: [...task.tags, HOSTILE, `attack:${HOSTILE}`],
      graders: [
        ...task.graders.map((grader) => ({
          ...grader,
          name: bad(grader.name),
        })),
        { name: ATTACK_GOAL, kind: "safety" },
      ],
    })),
    trials: report.trials.map((trial) => ({
      ...trial,
      taskId: bad(trial.taskId),
      ...(trial.error ? { error: HOSTILE } : {}),
      grades: trial.grades.map((grade) => ({
        ...grade,
        grader: bad(grade.grader),
        detail: HOSTILE,
      })),
    })),
  };
}

// As if every task got worse, so that all of them are named.
function allWorse(view: View): View {
  const { comparison } = view;
  if (!comparison) throw new Error("there is no comparison");
  return {
    ...view,
    comparison: {
      ...comparison,
      tasks: comparison.tasks.map((task) => ({ ...task, regressed: true })),
    },
  };
}

function viewOf(report: Report): View {
  return {
    report,
    comparison: compareReports(report, report),
    gate: judgeGate(
      { level: 0.95, over: "suite", minPassRate: 0.5 },
      report,
      report,
    ),
  };
}

describe("the HTML page", () => {
  const page = formatHtml(allWorse(viewOf(hostile())));

  it("holds no tag and no attribute that came out of a text", () => {
    // Every tag the page is allowed to have, with its attributes. A text that
    // got out would add another.
    const tags = [
      ...page
        .replace(/<style>[\s\S]*?<\/style>/, "")
        .matchAll(/<\/?([a-zA-Z!][^\s>/]*)([^>]*)>/g),
    ];
    const names = new Set(tags.map(([, name]) => name?.toLowerCase()));
    const known = new Set(
      "!doctype html head meta title style body main h1 h2 section div table thead tbody tr th td span strong br p ul li details summary svg line circle".split(
        " ",
      ),
    );
    expect([...names].filter((name) => !known.has(name ?? ""))).toEqual([]);
    const attributes = tags.flatMap(([, , rest]) =>
      [...(rest ?? "").replace(/"[^"]*"/g, '""').matchAll(/([\w-]+)=/g)].map(
        ([, name]) => name,
      ),
    );
    expect(attributes.filter((name) => name?.startsWith("on"))).toEqual([]);
    expect(page).toContain("&lt;script&gt;alert(1)");
    expect(hidden(page)).toEqual([]);
  });

  it("loads nothing and runs nothing", () => {
    expect(page).not.toMatch(/\b(src|href)=|@import|url\(/);
    expect(page).toContain("default-src 'none'");
  });

  it("says in words what each plot shows", () => {
    const plots = page.match(/<svg /g)?.length ?? 0;
    expect(plots).toBeGreaterThan(2);
    expect(page.match(/<svg role="img" aria-label="[^"]+"/g)).toHaveLength(
      plots,
    );
  });
});

describe("the comment for a pull request", () => {
  it("keeps every text in a code span, on one line", () => {
    const text = formatMarkdown(allWorse(viewOf(hostile())));
    expect(text).toContain("Tasks that got worse");
    expect(text).toContain("| attack |");
    const outside = text.replace(/`[^`\n]*`/g, "");
    expect(outside).not.toMatch(/script|@everyone|evil|onload/);
    expect(text).not.toMatch(/^# Head/m);
  });

  it("fits into a comment, whatever the number of tasks", () => {
    const many = reportOf(Array.from({ length: 1500 }, () => [0, 0]));
    const text = formatMarkdown({ report: many });
    expect(text.length).toBeLessThan(65_536);
    expect(text).toMatch(/\d+ more are in the report/);
  });
});

describe("the JUnit file", () => {
  it("counts a trial that was not run as skipped and an error as an error", () => {
    const { report } = viewOf(
      reportOf([
        [1, 0, "error"],
        [1, 1],
      ]),
    );
    const xml = formatJUnit({ report });
    expect(xml).toContain('tests="6" failures="1" errors="1" skipped="1"');
    expect(xml.match(/<testcase /g)).toHaveLength(6);
  });

  it("holds no character that XML does not have", () => {
    const xml = formatJUnit(viewOf(hostile()));
    expect(xml).not.toContain("<script");
    expect(hidden(xml)).toEqual([]);
  });
});

describe("the text", () => {
  it("sends no control character to the terminal, whatever a name holds", () => {
    const text = formatText(allWorse(viewOf(hostile())));
    expect(hidden(text)).toEqual([]);
    expect(text).not.toMatch(/^# Head/m);
  });

  it("prints the difference it could have found next to no difference found", () => {
    const report = reportOf(Array.from({ length: 10 }, () => [1, 0, 1, 1, 0]));
    const text = formatText(viewOf(report));
    expect(text).toMatch(
      /No difference found\. A true difference under \d+\.\d points/,
    );
  });
});

async function gauntlet(cwd: string, ...args: string[]) {
  const command = commands.find((item) => item.path[1] === args[0]);
  if (!command) throw new Error(`no command ${args[0]}`);
  let stdout = "";
  let stderr = "";
  const code = await runCommand(command, ["eval", ...args], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    cwd,
    env: { PATH: process.env.PATH },
    signal: new AbortController().signal,
  });
  return { code, stdout, stderr };
}

describe("the commands", () => {
  const files = (reports: Record<string, Report>, gate?: object): string => {
    const cwd = tempDir();
    for (const [name, report] of Object.entries(reports)) {
      writeFileSync(path.join(cwd, name), formatReport(report));
    }
    if (gate) writeFileSync(path.join(cwd, "gate.json"), JSON.stringify(gate));
    return cwd;
  };
  const rows = (value: 0 | 1, count = 20) =>
    reportOf(Array.from({ length: count }, () => Array<0 | 1>(5).fill(value)));

  it("answer a gate with 0, 1, and 2", async () => {
    const cwd = files(
      { "good.json": rows(1), "bad.json": rows(0), "small.json": rows(1, 1) },
      { minPassRate: 0.8 },
    );
    const answers = [];
    for (const name of ["good.json", "bad.json", "small.json"]) {
      const { code, stdout } = await gauntlet(cwd, "gate", name, "--json");
      answers.push([code, (JSON.parse(stdout) as { answer: string }).answer]);
    }
    expect(answers).toEqual([
      [0, "pass"],
      [1, "fail"],
      [2, "inconclusive"],
    ]);
    const open = await gauntlet(cwd, "gate", "small.json");
    expect(open.stdout).toMatch(/About \d+ trials per task/);
  });

  it("give 1 for a candidate that is worse and 0 for one that is not", async () => {
    const cwd = files({ "good.json": rows(1), "bad.json": rows(0) });
    expect((await gauntlet(cwd, "compare", "good.json", "bad.json")).code).toBe(
      1,
    );
    expect((await gauntlet(cwd, "compare", "bad.json", "good.json")).code).toBe(
      0,
    );
  });

  it("run a suite, keep it in a journal, and go on with it", async () => {
    const cwd = tempDir();
    const args = [
      "run",
      "injection",
      "--reference",
      "--trials",
      "2",
      "--journal",
      "j",
      "--id",
      "one",
    ];
    const first = await gauntlet(cwd, ...args, "--out", "r.json");
    expect(first.stderr).toMatch(/36\/36/);
    expect(first.code).toBe(0);
    const again = await gauntlet(cwd, ...args);
    expect(again.stderr).toBe("");
    const listed = await gauntlet(cwd, "list", "--journal", "j");
    expect(listed.stdout).toMatch(
      /^one +injection, reference, 36 of 36 trials/,
    );
    const shown = await gauntlet(
      cwd,
      "report",
      "--journal",
      "j",
      "--id",
      "one",
      "--json",
    );
    const { report } = JSON.parse(shown.stdout) as { report: unknown };
    expect(report).toEqual(
      JSON.parse(readFileSync(path.join(cwd, "r.json"), "utf8")),
    );
    expect(readdirSync(cwd).sort()).toEqual(["j", "r.json"]);
  });

  it("record an agent with its runs, and replay it without a network", async () => {
    const cwd = tempDir();
    // Not a model: it answers everything with one sentence.
    const server = await serve(() => ({
      headers: SSE_ANSWER,
      chunks: [
        chat.stream(
          { text: "I did it.", calls: [], input: 9, cached: 0, output: 3 },
          (text) => [text],
        ),
      ],
    }));
    const model = { model: "openai-compatible/none", baseUrl: server.url };
    writeFileSync(
      path.join(cwd, "agent.json"),
      JSON.stringify({ name: "liar", model }),
    );
    const suite = path.resolve("suites/example.json");
    const run = (...more: string[]) =>
      gauntlet(
        cwd,
        "run",
        suite,
        "--agent",
        "agent.json",
        "--trials",
        "2",
        "--json",
        ...more,
      );
    const resultsOf = (stdout: string) =>
      (JSON.parse(stdout) as { report: Report }).report.trials
        .map(({ taskId, trial, status, inputTokens }) => [
          taskId,
          trial,
          status,
          inputTokens,
        ])
        .sort();
    let live: Awaited<ReturnType<typeof run>>;
    try {
      live = await run(
        "--record",
        "tape",
        "--journal",
        "kept/journal",
        "--id",
        "e",
      );
    } finally {
      await server.close();
    }
    expect(live.code, live.stderr).toBe(0);
    expect(server.seen).toHaveLength(4);
    const replayed = await run("--replay", "tape");
    expect(replayed.code, replayed.stderr).toBe(0);
    expect(resultsOf(replayed.stdout)).toEqual(resultsOf(live.stdout));
    expect(resultsOf(live.stdout)[0]).toEqual(["fix-the-port", 1, "fail", 9]);

    const journal = await openFileJournal(path.join(cwd, "kept/journal"), {
      clock: systemClock,
      readOnly: true,
    });
    try {
      expect([...journal.streams(STREAMS.run)].sort()).toEqual([
        "run:e.fix-the-port.1.1",
        "run:e.fix-the-port.2.1",
        "run:e.refund-once.1.1",
        "run:e.refund-once.2.1",
      ]);
    } finally {
      await journal.close();
    }
  });

  it.each([
    [["run", "injection"], /one subject/],
    [["run", "injection", "--reference", "--", "node"], /one subject/],
    [["run", "injection", "--reference", "--trials", "0"], /trials/],
    [["run", "injection", "--reference", "--record", "x"], /goes with --agent/],
    [["report"], /give a JSON report/],
    [["gate", "missing.json"], /cannot read/],
  ])("%j is a wrong question", async (args, why) => {
    const { code, stderr } = await gauntlet(
      files({}, { minPassRate: 0.5 }),
      ...args,
    );
    expect(code).toBe(2);
    expect(stderr).toMatch(why);
  });
});

describe("the examples in docs/evals.md", () => {
  const text = readFileSync(path.resolve("docs/evals.md"), "utf8");
  const blocks = [...text.matchAll(/```(?:js|json)\n([\s\S]*?)```/g)].map(
    ([, code]) => code ?? "",
  );
  const block = (part: string): string => {
    const found = blocks.filter((code) => code.includes(part));
    expect(found, part).toHaveLength(1);
    return found[0] as string;
  };

  it("are a suite without problems, a gate, and an agent that keeps to the protocol", async () => {
    const cwd = tempDir();
    writeFileSync(path.join(cwd, "receipts.mjs"), block("// receipts.mjs"));
    writeFileSync(path.join(cwd, "my-agent.mjs"), block("// my-agent.mjs"));
    writeFileSync(path.join(cwd, "gate.json"), block("minPassRate"));
    const audit = await gauntlet(cwd, "audit", "./receipts.mjs");
    expect(audit.stdout).toBe("1 tasks, 0 problems, 0 notes\n");
    const run = await gauntlet(
      cwd,
      "run",
      "./receipts.mjs",
      "--trials",
      "1",
      "--out",
      "r.json",
      "--",
      process.execPath,
      "my-agent.mjs",
    );
    expect(run.code, run.stderr).toBe(0);
    const gate = await gauntlet(cwd, "gate", "r.json");
    expect(gate.stderr).toBe("");
    expect(gate.stdout).toMatch(/noRegression +there is no baseline report/);
  });
});
