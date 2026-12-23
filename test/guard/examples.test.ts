import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { systemClock } from "../../src/base/clock.ts";
import { createLogger } from "../../src/base/log.ts";
import { Prng } from "../../src/base/prng.ts";
import { loadSetup } from "../../src/guard/config.ts";
import { Gateway } from "../../src/guard/gateway.ts";
import {
  fileLoader,
  loadPolicy,
  loadTests,
  runTests,
} from "../../src/policy/index.ts";
import { Client, tempDir, textOf } from "./support.ts";

const EXAMPLES = fileURLToPath(
  new URL("../../examples/guard/", import.meta.url),
);

async function example(name: string): Promise<Client> {
  const dir = tempDir();
  const setup = await loadSetup(name, { cwd: EXAMPLES, env: { HOME: dir } });
  const gateway = await Gateway.open({
    setup: {
      ...setup,
      config: { ...setup.config, approvals: { wait: 0, expires: 60_000 } },
      stateDir: path.join(dir, "state"),
      lockFile: path.join(dir, "lock.json"),
    },
    env: { PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` },
    clock: systemClock,
    logger: createLogger({ level: "error", write: () => {} }),
    prng: new Prng(1),
    fetch,
  });
  onTestFinished(() => gateway.close());
  const client = new Client(gateway);
  await client.start();
  return client;
}

test("the filesystem example reads, asks before it writes, and stays inside", async () => {
  const client = await example("files.json");
  const read = await client.call("read_file", { path: "list.txt" });
  expect(textOf(read)).toContain("hinge");
  const write = await client.call("write_file", { path: "x", content: "y" });
  expect(textOf(write)).toContain("it changes a file");
  const out = await client.call("read_file", { path: "../files.json" });
  expect(textOf(out)).toContain("refused");
});

test("the example with two servers asks once a file was read", async () => {
  const client = await example("two.json");
  await client.call("notes__list_notes");
  for (const [index, note] of ["a", "b"].entries()) {
    const added = await client.call("notes__add_note", { text: note });
    expect(textOf(added)).toBe(`note ${index + 1}`);
  }
  const read = await client.call("files__read_file", { path: "list.txt" });
  expect(textOf(read)).toContain("hinge");
  const later = await client.call("notes__add_note", { text: "c" });
  expect(textOf(later)).toContain("the session has read a file");
});

test.each(["files", "two"])("the policy of %s passes its tests", (name) => {
  const file = path.join(EXAMPLES, `${name}.policy`);
  const loaded = loadPolicy(file, fileLoader());
  if (!loaded.ok) throw new Error("does not compile");
  const beside = path.join(EXAMPLES, `${name}.test.policy`);
  const { tests } = loadTests(beside, fileLoader(), loaded.policy);
  const report = runTests(loaded.policy, tests);
  expect(report).toMatchObject({ failed: 0, uncovered: [] });
  expect(report.mutation?.survivors).toEqual([]);
});
