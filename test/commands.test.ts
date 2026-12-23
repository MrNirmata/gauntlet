import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.ts";
import { GROUPS } from "../src/commands.ts";

function sink(): { stream: Writable; text: () => string } {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, done) {
      text += String(chunk);
      done();
    },
  });
  return { stream, text: () => text };
}

async function cli(...argv: string[]) {
  const stdout = sink();
  const stderr = sink();
  const code = await runCli(argv, stdout.stream, stderr.stream);
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

describe("command groups", () => {
  it("are all in the help", async () => {
    const { stdout } = await cli("help");
    for (const name of Object.keys(GROUPS)) {
      expect(stdout).toContain(`gauntlet ${name}`);
    }
  });

  it.each(Object.keys(GROUPS))(
    "%s has only commands of its own",
    async (name) => {
      const { commands } = await (
        GROUPS[name] as (typeof GROUPS)[string]
      ).load();
      const paths = commands.map((command) => command.path.join(" "));
      expect(paths.length).toBeGreaterThan(0);
      expect(new Set(paths).size).toBe(paths.length);
      for (const command of commands) expect(command.path[0]).toBe(name);

      const help = await cli(name, "--help");
      expect(help.code).toBe(0);
      for (const path of paths) expect(help.stdout).toContain(path);
      for (const command of commands) {
        const own = await cli(...command.path, "--help");
        expect(own.code, command.path.join(" ")).toBe(0);
        expect(own.stdout).toContain("usage: gauntlet");
      }
    },
  );

  it("call an unknown command a usage error, on stderr", async () => {
    for (const argv of [["policy"], ["policy", "nope"], ["constructor"]]) {
      const { code, stdout, stderr } = await cli(...argv);
      expect(code, argv.join(" ")).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).not.toBe("");
    }
    expect((await cli("policy", "\u001b[2J")).stderr).not.toContain("\u001b");
  });
});
