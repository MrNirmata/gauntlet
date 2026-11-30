import { spawn } from "node:child_process";
import { expect, test } from "vitest";
import { launchLine } from "../src/adapters/mcp.ts";

test("a simple command replaces the shell, and Windows is left unchanged", () => {
  expect(launchLine("node server.js", "win32")).toBe("node server.js");
  expect(launchLine("sleep 0.6; node server.js")).toBe(
    "sleep 0.6; node server.js",
  );
  expect(launchLine("exit 3")).toBe("exit 3");
  const wrapped = launchLine('NODE_ENV=production node "server.js"');
  expect(wrapped).toContain("NODE_ENV=production exec node");
  expect(wrapped).not.toContain("exec NODE_ENV");
});

test("an assignment in front of the command is the environment, not the program", async () => {
  const line = `NODE_ENV=production "${process.execPath}" -e "process.exit(process.env.NODE_ENV==='production'?0:2)"`;
  const child = spawn(launchLine(line), { shell: true, stdio: "ignore" });
  const code = await new Promise<number | null>((resolve) => {
    child.on("exit", (status) => resolve(status));
  });
  expect(code).toBe(0);
});
