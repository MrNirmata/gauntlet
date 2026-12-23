import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Command, type CommandContext, EXIT } from "../base/command.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import { isRecord, type Json, parseJson } from "../base/json.ts";
import { printable, printableJson } from "../text.ts";
import type { CheckedTest } from "./check.ts";
import { readCallContext, readTestField, readToolEffect } from "./context.ts";
import { diffPolicies } from "./diff.ts";
import { loadPolicy, loadTests, type Policy } from "./engine.ts";
import { formatSource } from "./format.ts";
import { type InventoryTool, lint } from "./lint.ts";
import { fileLoader, realPath } from "./load.ts";
import { formatDiagnostic, type PolicyDiagnostic, Report } from "./source.ts";
import { runTests, type TestReport } from "./testing.ts";
import type { CallContext, Decision, Obligation } from "./types.ts";
import { EFFECTS_OF_TOOLS } from "./values.ts";

const MAX_INPUT_BYTES = 64 * 1024 * 1024;

const JSON_FLAG = {
  name: "json",
  type: "boolean",
  describe: "print one JSON object",
} as const;

function printJson(context: CommandContext, value: unknown): void {
  context.stdout(`${printableJson(JSON.stringify(value, null, 2))}\n`);
}

function fileId(context: CommandContext, name: string): string {
  return realPath(path.resolve(context.cwd, name), name);
}

function shown(context: CommandContext, id: string): string {
  // Ids are real paths, and the working directory may be behind a link.
  const relative = path.relative(realPath(context.cwd, context.cwd), id);
  return relative.startsWith("..") ? id : relative;
}

function placed(
  context: CommandContext,
  found: readonly PolicyDiagnostic[],
): PolicyDiagnostic[] {
  return found.map((item) => ({ ...item, file: shown(context, item.file) }));
}

function readInput(context: CommandContext, name: string): string {
  const id = fileId(context, name);
  if (statSync(id).size > MAX_INPUT_BYTES) {
    throw new GauntletError("limit-exceeded", `${name} is over 64 MiB`);
  }
  return readFileSync(id, "utf8");
}

function readJson(text: string, where: string): Json {
  try {
    return parseJson(text);
  } catch (error) {
    if (!isGauntletError(error)) throw error;
    throw new GauntletError(
      "invalid-argument",
      `${where}: ${messageOf(error)}`,
    );
  }
}

// For the commands that need a policy that works. One that does not is a
// question that could not be asked.
function needPolicy(context: CommandContext, name: string): Policy {
  const result = loadPolicy(fileId(context, name), fileLoader());
  if (result.ok) return result.policy;
  const text = placed(context, result.diagnostics).map(formatDiagnostic);
  throw new GauntletError(
    "invalid-config",
    `${text.join("")}${name} does not compile`,
  );
}

function readInventory(text: string, where: string): InventoryTool[] {
  const value = readJson(text, where);
  const list = isRecord(value) ? value.tools : value;
  if (!Array.isArray(list)) {
    throw new GauntletError(
      "invalid-argument",
      `${where}: an inventory is a list of tools, or an object with one under tools`,
    );
  }
  return list.map((item: unknown, index): InventoryTool => {
    const fail = (what: string): never => {
      throw new GauntletError(
        "invalid-argument",
        `${where}: tool ${index}: ${what}`,
      );
    };
    if (!isRecord(item) || typeof item.name !== "string") {
      return fail("a tool is an object with a name");
    }
    const { name, server } = item;
    const effect = readToolEffect(item.effect);
    if (item.effect !== undefined && effect === undefined) {
      fail(`effect is one of ${EFFECTS_OF_TOOLS.join(", ")}`);
    }
    if (server !== undefined && typeof server !== "string") {
      return fail("server is a string");
    }
    return {
      name,
      ...(server === undefined ? {} : { server }),
      ...(effect === undefined ? {} : { effect }),
    };
  });
}

function count(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

const checkCommand: Command = {
  path: ["policy", "check"],
  summary: "Compile a policy and look for rules that cannot do what they say.",
  detail:
    "Exits 1 when the policy does not compile, and with --strict also when there is a warning.",
  positionals: [{ name: "file", describe: "the policy file", required: true }],
  flags: [
    {
      name: "tools",
      type: "string",
      value: "<file>",
      describe:
        "JSON list of tools with name, server, and effect, to check tool names and limits against",
    },
    {
      name: "strict",
      type: "boolean",
      describe: "exit 1 when there is a warning",
    },
    JSON_FLAG,
  ],
  examples: ["gauntlet policy check workspace.policy --tools tools.json"],
  async run(context) {
    const [name = ""] = context.positionals;
    const inventory = context.string("tools");
    const tools =
      inventory === undefined
        ? undefined
        : readInventory(readInput(context, inventory), inventory);
    const result = loadPolicy(fileId(context, name), fileLoader());
    const found = placed(context, [
      ...result.diagnostics,
      ...(result.ok ? lint(result.policy, tools) : []),
    ]);
    const warned = context.boolean("strict") && found.length > 0;
    if (context.boolean("json")) {
      printJson(context, {
        ok: result.ok,
        ...(result.ok
          ? { name: result.policy.name, digest: result.policy.digest }
          : {}),
        diagnostics: found,
      });
    } else {
      for (const item of found) context.stdout(formatDiagnostic(item));
      const errors = found.filter((item) => item.severity === "error").length;
      const warnings = found.length - errors;
      if (result.ok) {
        const { compiled, digest } = result.policy;
        context.stdout(
          `${printable(result.policy.name)}: ${count(compiled.rules.length, "rule")}, ${count(warnings, "warning")}, digest ${digest}\n`,
        );
      } else context.stdout(`${count(errors, "error")}\n`);
    }
    return result.ok && !warned ? EXIT.ok : EXIT.failed;
  },
};

function besideOf(id: string): string | undefined {
  if (!id.endsWith(".policy") || id.endsWith(".test.policy")) return undefined;
  const beside = id.replace(/\.policy$/, ".test.policy");
  return existsSync(beside) ? beside : undefined;
}

function decisionText(decision: Decision): string {
  return `${decision.effect} by ${decision.rule ?? "default"}`;
}

function printTests(
  context: CommandContext,
  report: TestReport,
  rules: number,
): void {
  for (const result of report.results) {
    const { name, ok, expected, decision, file, position } = result;
    context.stdout(`${ok ? "ok  " : "FAIL"}  ${printable(name)}\n`);
    if (ok) continue;
    const by = expected.by === undefined ? "" : ` by ${expected.by}`;
    context.stdout(
      `      ${printable(shown(context, file))}:${position.line}: expected ${expected.effect}${by}, got ${decisionText(decision)}\n      ${printable(decision.reason)}\n`,
    );
  }
  const lines = [
    `${count(report.results.length, "test")}, ${report.failed} failed`,
    `${count(rules, "rule")}, ${report.uncovered.length} never matched${report.uncovered.length > 0 ? `: ${report.uncovered.join(", ")}` : ""}`,
  ];
  const { mutation } = report;
  if (mutation) {
    const alive = mutation.survivors;
    lines.push(
      `${count(mutation.total, "mutant")}, ${alive.length} that no test notices`,
      ...alive.map((item) => `  ${item.rule}: ${item.change}`),
    );
  }
  context.stdout(`${lines.join("\n")}\n`);
}

const testCommand: Command = {
  path: ["policy", "test"],
  summary: "Run a policy's tests, and find the rules they do not guard.",
  detail:
    "Runs the test blocks in the file, those in a file of the same name ending in .test.policy, and those in any file given after it. Then drops and flips each rule and lists the changes that every test still passes.",
  positionals: [
    { name: "file", describe: "the policy file", required: true },
    { name: "tests", describe: "more files of test blocks", rest: true },
  ],
  flags: [
    {
      name: "strict",
      type: "boolean",
      describe: "exit 1 when a rule never matches or a mutant survives",
    },
    JSON_FLAG,
  ],
  examples: ["gauntlet policy test workspace.policy --strict"],
  async run(context) {
    const [name = "", ...more] = context.positionals;
    const policy = needPolicy(context, name);
    const beside = besideOf(fileId(context, name));
    const files = new Set(more.map((file) => fileId(context, file)));
    if (beside) files.add(beside);
    const tests: CheckedTest[] = [...policy.compiled.program.tests];
    const wrong: PolicyDiagnostic[] = [];
    for (const file of files) {
      const loaded = loadTests(file, fileLoader(), policy);
      tests.push(...loaded.tests);
      wrong.push(...loaded.diagnostics);
    }
    if (wrong.length > 0) {
      const text = placed(context, wrong).map(formatDiagnostic).join("");
      throw new GauntletError("invalid-config", `${text}the tests do not load`);
    }
    const report = runTests(policy, tests);
    const holes =
      report.uncovered.length + (report.mutation?.survivors.length ?? 0);
    const ok =
      tests.length > 0 &&
      report.failed === 0 &&
      !(context.boolean("strict") && holes > 0);
    if (context.boolean("json")) {
      printJson(context, {
        ok,
        ...report,
        results: report.results.map((result) => ({
          ...result,
          file: shown(context, result.file),
        })),
      });
    } else printTests(context, report, policy.compiled.rules.length);
    return ok ? EXIT.ok : EXIT.failed;
  },
};

const fmtCommand: Command = {
  path: ["policy", "fmt"],
  summary: "Print policy files the way they are meant to be laid out.",
  detail:
    "Prints the result. With --write, changes the files. With --check, changes nothing and exits 1 when a file would change.",
  positionals: [
    { name: "file", describe: "policy files", required: true, rest: true },
  ],
  flags: [
    { name: "write", type: "boolean", describe: "write the files back" },
    { name: "check", type: "boolean", describe: "only say which would change" },
    JSON_FLAG,
  ],
  async run(context) {
    const write = context.boolean("write");
    const check = context.boolean("check");
    if (write && check) {
      throw new GauntletError(
        "invalid-argument",
        "--write and --check do not go together",
      );
    }
    const loader = fileLoader();
    const done = context.positionals.map((name) => {
      const id = fileId(context, name);
      const own = new Report();
      const before = loader.read(id);
      const text = formatSource({ id, text: before }, own);
      return { name, id, own, text, changed: text !== before };
    });
    const broken = done.flatMap((item) =>
      placed(context, item.own.diagnostics),
    );
    if (broken.length > 0) {
      // Nothing is written when one of the files does not parse.
      context.stderr(broken.map(formatDiagnostic).join(""));
      return EXIT.usage;
    }
    const changed = done.filter((item) => item.changed);
    if (write) {
      for (const item of changed) writeFileSync(item.id, item.text ?? "");
    }
    if (context.boolean("json")) {
      printJson(context, {
        ok: !check || changed.length === 0,
        files: done.map(({ name, changed, text }) => ({
          file: name,
          changed,
          ...(write || check ? {} : { text }),
        })),
      });
    } else if (write || check) {
      for (const item of changed) context.stdout(`${printable(item.name)}\n`);
    } else for (const item of done) context.stdout(item.text ?? "");
    return check && changed.length > 0 ? EXIT.failed : EXIT.ok;
  },
};

function callFromFlags(context: CommandContext): CallContext {
  const file = context.string("call");
  const tool = context.string("tool");
  if (file !== undefined) {
    return readCallContext(readJson(readInput(context, file), file), file);
  }
  if (tool === undefined) {
    throw new GauntletError(
      "invalid-argument",
      "give the call with --call <file>, or with --tool <name>",
    );
  }
  const at = context.string("at");
  const labels = context.list("label").map((pair) => {
    const split = pair.indexOf("=");
    if (split < 1) {
      throw new GauntletError("invalid-argument", `${pair} is not key=value`);
    }
    return [pair.slice(0, split), pair.slice(split + 1)] as const;
  });
  return readCallContext(
    {
      tool,
      toolEffect: context.string("effect") ?? "unknown",
      args: readJson(context.string("args") ?? "{}", "--args"),
      taint: context.boolean("tainted") ? "untrusted" : "trusted",
      labels: Object.fromEntries(labels),
      ...(at === undefined ? {} : { now: readTestField("at", at) }),
    },
    "the call",
  );
}

function obligationText(item: Obligation): string {
  switch (item.kind) {
    case "limit":
      return `limit ${item.limit.count} per ${item.limit.windowMs}ms by ${item.limit.per} (rule ${item.rule})`;
    case "budget":
      return `budget ${item.name}: ${item.amount} of ${item.max} (rule ${item.rule})`;
    case "redact":
      return `redact ${item.patterns.join(", ")}`;
    case "max-result-bytes":
      return `max-result ${item.bytes}B`;
    case "timeout":
      return `timeout ${item.ms}ms`;
    case "log":
      return `log ${item.level}`;
  }
}

const OUTCOME_TEXT = {
  held: "yes",
  not: "no",
  undecided: "undecided",
} as const;

const explainCommand: Command = {
  path: ["policy", "explain"],
  summary: "Show what a policy decides about one call, rule by rule.",
  detail:
    "Exits 0 when the call is allowed and 1 when it is denied or has to be asked about.",
  positionals: [{ name: "file", describe: "the policy file", required: true }],
  flags: [
    {
      name: "call",
      type: "string",
      value: "<file>",
      describe: "JSON file with the call context",
    },
    { name: "tool", type: "string", describe: "the tool, without --call" },
    {
      name: "effect",
      type: "string",
      describe: "what the tool does; unknown when left out",
      choices: EFFECTS_OF_TOOLS,
    },
    {
      name: "args",
      type: "string",
      value: "<json>",
      describe: "the arguments, as JSON",
    },
    {
      name: "tainted",
      type: "boolean",
      describe: "the session has read untrusted content",
    },
    {
      name: "label",
      type: "list",
      value: "<key=value>",
      describe: "a label; repeat for more",
    },
    {
      name: "at",
      type: "string",
      value: "<time>",
      describe: "when, such as 2024-01-31T09:30Z",
    },
    JSON_FLAG,
  ],
  examples: [
    `gauntlet policy explain workspace.policy --tool read_file --effect read --args '{"path":"/srv/work/a"}'`,
  ],
  async run(context) {
    const [name = ""] = context.positionals;
    const policy = needPolicy(context, name);
    const { decision, rules } = policy.explain(callFromFlags(context));
    if (context.boolean("json")) printJson(context, { decision, rules });
    else {
      const width = Math.max(0, ...rules.map((item) => item.rule.length));
      const lines = [
        `${decisionText(decision)}: ${decision.reason}`,
        ...decision.obligations.map((item) => `  ${obligationText(item)}`),
        "",
      ];
      for (const item of rules) {
        lines.push(
          `${item.rule.padEnd(width)}  ${item.effect.padEnd(5)}  ${OUTCOME_TEXT[item.outcome]}`,
        );
        for (const part of item.parts) {
          const why = part.because === undefined ? "" : `  (${part.because})`;
          lines.push(
            `  ${OUTCOME_TEXT[part.outcome].padEnd(9)}  ${part.text}${why}`,
          );
        }
      }
      context.stdout(`${lines.map(printable).join("\n")}\n`);
    }
    return decision.effect === "allow" ? EXIT.ok : EXIT.failed;
  },
};

function* readCalls(text: string, where: string): Generator<CallContext> {
  let line = 0;
  for (const item of text.split("\n")) {
    line += 1;
    if (item.trim() === "") continue;
    const at = `${where}:${line}`;
    yield readCallContext(readJson(item, at), at);
  }
}

const diffCommand: Command = {
  path: ["policy", "diff"],
  summary: "Replay recorded calls against two policies and show what changes.",
  detail:
    "The calls are JSON lines, one call context each. Exits 1 when a decision changes.",
  positionals: [
    { name: "before", describe: "the policy in use", required: true },
    { name: "after", describe: "the policy to replace it", required: true },
  ],
  flags: [
    {
      name: "calls",
      type: "string",
      value: "<file>",
      describe: "recorded calls, one JSON object per line",
      required: true,
    },
    JSON_FLAG,
  ],
  examples: ["gauntlet policy diff old.policy new.policy --calls calls.jsonl"],
  async run(context) {
    const [before = "", after = ""] = context.positionals;
    const calls = context.string("calls") ?? "";
    const diff = diffPolicies(
      needPolicy(context, before),
      needPolicy(context, after),
      readCalls(readInput(context, calls), calls),
    );
    if (context.boolean("json")) printJson(context, diff);
    else {
      const lines = diff.changes.flatMap((change) => [
        `call ${change.index} ${change.call.tool}: ${decisionText(change.before)} -> ${decisionText(change.after)} (${change.direction === "same" ? change.changed.join(", ") : change.direction})`,
        `  ${change.after.reason}`,
      ]);
      if (diff.omitted > 0) lines.push(`${diff.omitted} more not shown`);
      lines.push(
        `${count(diff.calls, "call")}: ${diff.looser} looser, ${diff.stricter} stricter, ${diff.other} changed otherwise`,
      );
      context.stdout(`${lines.map(printable).join("\n")}\n`);
    }
    const changed = diff.looser + diff.stricter + diff.other;
    return changed > 0 ? EXIT.failed : EXIT.ok;
  },
};

export const commands: readonly Command[] = [
  checkCommand,
  testCommand,
  fmtCommand,
  explainCommand,
  diffCommand,
];
