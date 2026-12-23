import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { findCommand, runCommand } from "../../src/base/command.ts";
import { commands } from "../../src/journal/cli.ts";
import { flip, input, open, tempDir } from "./support.ts";

async function run(cwd: string, ...args: string[]) {
  const argv = ["journal", ...args];
  const command = findCommand(commands, argv);
  if (!command) throw new Error(`no command ${argv.join(" ")}`);
  let out = "";
  let err = "";
  const code = await runCommand(command, argv, {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    cwd,
    env: {},
    signal: new AbortController().signal,
    clock: new VirtualClock(1000),
  });
  return { code, out, err };
}

async function workspace(): Promise<string> {
  const cwd = tempDir();
  const journal = await open(path.join(cwd, "live"));
  await journal.append([
    input("run:1", { step: 1 }),
    input("run:2", "\u001b[2J"),
  ]);
  await journal.append([input("run:1", { step: 2 })]);
  await journal.close();
  return cwd;
}

test("verify answers with its exit code, and names the damage", async () => {
  const cwd = await workspace();
  expect((await run(cwd, "verify", "live")).code).toBe(0);
  const json = await run(cwd, "verify", "live", "--json");
  expect(JSON.parse(json.out)).toMatchObject({ ok: true, records: 3 });
  flip(path.join(cwd, "live", "segment-0000000000000001.log"), 400, 1);
  const bad = await run(cwd, "verify", "live");
  expect(bad.code).toBe(1);
  expect(bad.out).toContain("damaged");
  expect((await run(cwd, "verify", "nowhere")).code).toBe(2);
});

test("show, tail, and streams print records and no escape sequence", async () => {
  const cwd = await workspace();
  const shown = await run(cwd, "show", "live", "--stream", "run:2");
  expect(shown.code).toBe(0);
  expect(shown.out).toContain("\\u001b[2J");
  expect(shown.out).not.toContain("\u001b");
  const one = await run(cwd, "show", "live", "--seq", "2");
  expect(JSON.parse(one.out)).toMatchObject({ seq: 2, data: "\u001b[2J" });
  expect((await run(cwd, "show", "live", "--seq", "9")).code).toBe(1);
  const tail = await run(cwd, "tail", "live", "--lines", "1", "--json");
  expect(
    JSON.parse(tail.out).records.map((r: { seq: number }) => r.seq),
  ).toEqual([3]);
  expect((await run(cwd, "tail", "live", "--lines", "0")).out).toBe("");
  const streams = await run(cwd, "streams", "live", "--json");
  expect(JSON.parse(streams.out).streams).toEqual([
    { stream: "run:1", version: 2 },
    { stream: "run:2", version: 1 },
  ]);
  expect((await run(cwd, "tail", "live", "--json", "--follow")).code).toBe(2);
});

test("a key pair signs an export that verify-bundle takes and a changed one that it does not", async () => {
  const cwd = await workspace();
  expect((await run(cwd, "keygen", "--out", "k")).code).toBe(0);
  expect(statSync(path.join(cwd, "k.key")).mode & 0o777).toBe(0o600);
  const again = await run(cwd, "keygen", "--out", "k");
  expect(again.code).toBe(2);
  const args = ["--stream", "run:1", "--key", "k.key", "--out", "b.json"];
  expect((await run(cwd, "export", "live", ...args)).code).toBe(0);
  const check = ["verify-bundle", "b.json", "--public-key", "k.pub"];
  expect(await run(cwd, ...check)).toMatchObject({ code: 0 });
  const file = path.join(cwd, "b.json");
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace('"step":2', '"step":3'),
  );
  const changed = await run(cwd, ...check);
  expect(changed.code).toBe(1);
  expect(changed.out).toContain("NOT OK");
  writeFileSync(file, "{");
  expect((await run(cwd, ...check)).code).toBe(1);
});

test("archive moves sealed segments and both parts verify", async () => {
  const cwd = await workspace();
  await run(cwd, "keygen", "--out", "k");
  const idle = await run(cwd, "archive", "live", "--to", "old");
  expect(idle.out).toBe("no sealed segment to move\n");
  const args = ["--to", "old", "--seal", "--key", "k.key", "--json"];
  const moved = await run(cwd, "archive", "live", ...args);
  expect(JSON.parse(moved.out)).toMatchObject({ after: { seq: 3 } });
  for (const dir of ["live", "old"]) {
    const result = await run(cwd, "verify", dir, "--public-key", "k.pub");
    expect(result, dir).toMatchObject({ code: 0 });
  }
  expect((await run(cwd, "archive", "nowhere", "--to", "x")).code).toBe(2);
});
