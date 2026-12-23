import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { lockHolder } from "../../src/journal/lock.ts";
import { all, codeOf, input, open, tempDir } from "./support.ts";

const MODULE = pathToFileURL(path.resolve("src/journal/file.ts")).href;

// Another process that opens the journal for writing, appends one record, and
// says how that went.
async function other(dir: string, then: "hold" | "exit") {
  const script = `
    const { openFileJournal } = await import(${JSON.stringify(MODULE)});
    try {
      const journal = await openFileJournal(${JSON.stringify(dir)});
      await journal.append([{ stream: "other", type: "note", data: process.pid }]);
      console.log("open");
      if (${JSON.stringify(then)} === "hold") setInterval(() => {}, 1000);
      else await journal.close();
    } catch (error) {
      console.log(error.code);
    }`;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "--eval", script],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const [chunk] = await once(child.stdout, "data");
  return { child, said: String(chunk).trim() };
}

test("a second process cannot write while the first one does, and can read", async () => {
  const dir = tempDir();
  const { child, said } = await other(dir, "hold");
  try {
    expect(said).toBe("open");
    await expect(open(dir)).rejects.toMatchObject({
      code: "conflict",
      details: { pid: child.pid },
    });
    const reader = await open(dir, { readOnly: true });
    expect((await all(reader))[0]?.data).toBe(child.pid);
    await reader.close();
  } finally {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  // Its lock file is still there. The process is not.
  expect(existsSync(path.join(dir, "lock"))).toBe(true);
  expect(lockHolder(dir)).toBeUndefined();
  const id = readJournalId(dir);
  const journal = await open(dir, { id });
  expect(journal.recovery.replacedLock?.pid).toBe(child.pid);
  expect(journal.head().seq).toBe(1);
  await journal.close();
  expect(readdirSync(dir).filter((name) => name.startsWith("lock"))).toEqual(
    [],
  );
});

function readJournalId(dir: string): string {
  const text = readFileSync(
    path.join(dir, "segment-0000000000000001.log"),
    "utf8",
  );
  return /"journal":"([^"]+)"/.exec(text)?.[1] ?? "";
}

test("of many processes that find a dead owner one gets the journal", async () => {
  const dir = tempDir();
  const first = await other(dir, "hold");
  first.child.kill("SIGKILL");
  await once(first.child, "exit");
  const others = await Promise.all(
    Array.from({ length: 6 }, () => other(dir, "hold")),
  );
  const said = others.map((item) => item.said).sort();
  for (const { child } of others) child.kill("SIGKILL");
  expect(said).toEqual([...Array(5).fill("conflict"), "open"]);
}, 30_000);

test("the same process cannot open a journal for writing twice", async () => {
  const dir = tempDir();
  const journal = await open(dir);
  expect(await codeOf(open(dir))).toBe("conflict");
  await journal.append([input("a", 1)]);
  await journal.close();
  await (await open(dir)).close();
});

test("a pid that was given to another process does not keep the lock", async () => {
  const dir = tempDir();
  const journal = await open(dir);
  const file = path.join(dir, "lock");
  const owner = JSON.parse(readFileSync(file, "utf8"));
  await journal.close();
  if (owner.started === "") return;
  writeFileSync(file, JSON.stringify({ ...owner, started: "long ago" }));
  const again = await open(dir);
  expect(again.recovery.replacedLock?.started).toBe("long ago");
  await again.close();
});

test("a lock from another host, or one that cannot be read, is kept", async () => {
  const dir = tempDir();
  const journal = await open(dir);
  const file = path.join(dir, "lock");
  const owner = JSON.parse(readFileSync(file, "utf8"));
  await journal.close();
  const foreign = JSON.stringify({ ...owner, host: "elsewhere", pid: 1 });
  for (const text of [foreign, "", "{}", "12"]) {
    writeFileSync(file, text);
    expect(await codeOf(open(dir)), text).toBe("conflict");
    expect(readFileSync(file, "utf8")).toBe(text);
  }
});

test("a dead owner's lock is left to the process that is already removing it", async () => {
  const dir = tempDir();
  const journal = await open(dir);
  const file = path.join(dir, "lock");
  const mine = JSON.parse(readFileSync(file, "utf8"));
  await journal.close();
  if (mine.started === "") return;
  const dead = JSON.stringify({ ...mine, started: "long ago" });
  writeFileSync(file, dead);
  const token = "0".repeat(32);
  writeFileSync(`${file}.${mine.token}`, JSON.stringify({ ...mine, token }));
  expect(await codeOf(open(dir))).toBe("conflict");
  expect(readFileSync(file, "utf8")).toBe(dead);
});
