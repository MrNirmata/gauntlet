import { describe, expect, it } from "vitest";
import {
  type Command,
  type CommandContext,
  findCommand,
  GauntletError,
  parseArgs,
  runCommand,
} from "../../src/base/index.ts";

const command: Command = {
  path: ["risk", "size"],
  summary: "Sizes an order.",
  flags: [
    { name: "name", type: "string", describe: "" },
    { name: "mode", type: "string", describe: "", choices: ["fast", "slow"] },
    { name: "at", type: "number", describe: "" },
    { name: "tag", type: "list", describe: "" },
    { name: "dry", type: "boolean", describe: "" },
  ],
  positionals: [{ name: "file", describe: "", rest: true }],
  run: async () => 0,
};
const parse = (...args: string[]) => {
  const { flags, positionals, rest } = parseArgs(command, args);
  return { flags: Object.fromEntries(flags), positionals, rest };
};
const USAGE = expect.objectContaining({ code: "invalid-argument" });

describe("parseArgs", () => {
  it("takes a negative number as a value and as a positional", () => {
    expect(parse("--at", "-5").flags).toEqual({ at: -5 });
    expect(parse("--at=-.5e1").flags).toEqual({ at: -5 });
    expect(parse("-5", "-1.5", "-").positionals).toEqual(["-5", "-1.5", "-"]);
    expect(parse("--name", "-x").flags).toEqual({ name: "-x" });
  });

  it("refuses a single-dash option instead of reading it as a file", () => {
    expect(() => parse("-v")).toThrowError(/unknown option -v/);
  });

  it("splits at the first equals sign and keeps an explicit empty string", () => {
    expect(parse("--name=a=b").flags).toEqual({ name: "a=b" });
    expect(parse("--name=--dry").flags).toEqual({ name: "--dry" });
    expect(parse("--name=").flags).toEqual({ name: "" });
  });

  it.each([
    ["--name"],
    ["--name", "--dry"],
    ["--name", "--"],
    ["--at="],
    ["--at", " "],
    ["--at", "1x"],
    ["--at", "Infinity"],
    ["--mode="],
    ["--mode", "medium"],
    ["--tag="],
    ["--tag", "a,,b"],
    ["--dry=false"],
    ["--="],
    ["--nope"],
    ["--constructor", "x"],
  ])("refuses %s %s", (...args) => {
    expect(() =>
      parse(...args.filter((item) => item !== undefined)),
    ).toThrowError(USAGE);
  });

  it("gathers a repeated list and refuses any other repeated value", () => {
    expect(parse("--tag", "a,b", "--tag=c").flags).toEqual({
      tag: ["a", "b", "c"],
    });
    expect(parse("--dry", "--dry").flags).toEqual({ dry: true });
    expect(() => parse("--name", "a", "--name", "b")).toThrowError(/twice/);
    expect(() => parse("--at", "1", "--at", "2")).toThrowError(/twice/);
  });

  it("leaves everything after -- untouched", () => {
    expect(parse("a", "--", "--dry", "--", "-x")).toEqual({
      flags: {},
      positionals: ["a"],
      rest: ["--dry", "--", "-x"],
    });
  });

  it("asks for what is required and refuses what is extra", () => {
    const strict: Command = {
      ...command,
      flags: [{ name: "out", type: "string", describe: "", required: true }],
      positionals: [
        { name: "from", describe: "", required: true },
        { name: "to", describe: "" },
      ],
    };
    expect(() => parseArgs(strict, ["a"])).toThrowError("--out is required");
    expect(() => parseArgs(strict, ["--out=x"])).toThrowError("missing from");
    expect(() => parseArgs(strict, ["--out=x", "a", "b", "c"])).toThrowError(
      "unexpected argument c",
    );
  });
});

describe("runCommand", () => {
  const run = async (
    task: (context: CommandContext) => Promise<number>,
    ...args: string[]
  ) => {
    let out = "";
    let err = "";
    const code = await runCommand(
      { ...command, run: task },
      ["risk", "size", ...args],
      {
        stdout: (text) => {
          out += text;
        },
        stderr: (text) => {
          err += text;
        },
        cwd: "/",
        env: {},
        signal: new AbortController().signal,
      },
    );
    return { code, out, err };
  };

  it("prints help for --help before a -- and passes it on after one", async () => {
    const help = await run(async () => 1, "--help");
    expect(help).toMatchObject({ code: 0, err: "" });
    expect(help.out).toMatch(/^usage: gauntlet risk size \[file\.\.\.\]/);
    let rest: readonly string[] = [];
    const passed = await run(
      async (context) => {
        rest = context.rest;
        return 1;
      },
      "--",
      "--help",
    );
    expect(passed.code).toBe(1);
    expect(rest).toEqual(["--help"]);
  });

  it("exits 2 on wrong usage and on an error that has a code", async () => {
    expect(await run(async () => 0, "--nope")).toMatchObject({ code: 2 });
    const failed = await run(async () => {
      throw new GauntletError("not-found", "two\nlines \u001b[2J");
    });
    expect(failed).toEqual({
      code: 2,
      out: "",
      err: "two\nlines \\u001b[2J\n",
    });
    await expect(
      run(async () => {
        throw new TypeError("a bug");
      }),
    ).rejects.toThrowError("a bug");
  });

  it("picks the command with the longest matching path", () => {
    const at = (...path: string[]): Command => ({ ...command, path });
    const all = [at("a"), at("a", "b"), at("a", "b", "c"), at("b")];
    expect(findCommand(all, ["a", "b", "x"])?.path).toEqual(["a", "b"]);
    expect(findCommand(all, ["x"])).toBeUndefined();
  });
});
