import { findCommand, runCommand } from "../../../src/base/command.ts";
import { commands } from "../../../src/guard/cli.ts";

// The guard commands on their own, as a process that a client starts.
const argv = process.argv.slice(2);
const command = findCommand(commands, argv);
if (!command) throw new Error(`no such command: ${argv.join(" ")}`);
const stop = new AbortController();
process.on("SIGTERM", () => stop.abort());
process.on("SIGINT", () => stop.abort());
process.exitCode = await runCommand(command, argv, {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  cwd: process.cwd(),
  env: process.env,
  signal: stop.signal,
});
// What still holds the loop open would hold the client up.
process.stdout.write("", () => process.exit());
