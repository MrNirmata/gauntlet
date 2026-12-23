import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { JsonObject } from "../../src/base/json.ts";
import {
  fileTools,
  type Protected,
  type ToolResult,
  Workspace,
} from "../../src/runtime/index.ts";
import { tempDir } from "./temp-dir.ts";

let root: string;
let inside: string;

beforeEach(() => {
  root = tempDir();
  inside = path.join(root, "work");
  mkdirSync(inside);
  mkdirSync(path.join(root, "out"));
  writeFileSync(path.join(root, "out", "secret.txt"), "outside");
});

const at = (...parts: string[]): string => path.join(inside, ...parts);
const put = (name: string, content: string | Uint8Array): void => {
  mkdirSync(path.dirname(at(name)), { recursive: true });
  writeFileSync(at(name), content);
};
const context = {
  runId: "run",
  session: "run",
  untrusted: false,
  callId: "1.1",
  idempotencyKey: "run:1.1",
  signal: new AbortController().signal,
};

async function tools(guarded: readonly Protected[] = []) {
  const workspace = await Workspace.open(inside, guarded);
  const all = fileTools(workspace, { write: true });
  const find = (name: string) => {
    const tool = all.find((item) => item.spec.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool;
  };
  return {
    workspace,
    use: (name: string, args: JsonObject): Promise<ToolResult> =>
      find(name).execute(args, context),
    ask: async (name: string, args: JsonObject) =>
      find(name).reconcile?.(args, context),
  };
}

describe("reading", () => {
  it("gives the text as it is, the byte order mark and line ends included", async () => {
    put("a.txt", "\ufeffone\r\ntwo\n");
    const { use } = await tools();
    expect(await use("read_file", { path: "a.txt" })).toEqual({
      text: "\ufeffone\r\ntwo\n",
      isError: false,
      untrusted: true,
    });
    const part = await use("read_file", { path: "a.txt", line: 2, lines: 1 });
    expect(part.text).toBe("two");
  });

  it("refuses what is not UTF-8 text, not a file, or too long", async () => {
    put("nul.bin", "ab\0cd");
    put("latin.txt", Uint8Array.from([0x63, 0x61, 0x66, 0xe9]));
    put("big.txt", "x\n".repeat(200_000));
    mkdirSync(at("dir"));
    execFileSync("mkfifo", [at("pipe")]);
    const { use } = await tools();
    for (const [name, why] of [
      ["nul.bin", "not UTF-8"],
      ["latin.txt", "not UTF-8"],
      ["big.txt", "Read fewer lines"],
      ["dir", "is a directory"],
      ["pipe", "not a regular file"],
      ["none.txt", "is not there"],
    ] as const) {
      const result = await use("read_file", { path: name });
      expect(result.isError, name).toBe(true);
      expect(result.text, name).toContain(why);
    }
    const part = await use("read_file", { path: "big.txt", lines: 3 });
    expect(part.text).toBe("x\nx\nx");
  });
});

describe("writing", () => {
  it("replaces a file whole, keeps its mode, and leaves nothing else behind", async () => {
    put("run.sh", "old");
    chmodSync(at("run.sh"), 0o755);
    const { use } = await tools();
    const result = await use("write_file", { path: "run.sh", content: "né" });
    expect(result.text).toBe("Wrote 3 bytes to run.sh.");
    expect(readFileSync(at("run.sh"), "utf8")).toBe("né");
    expect(statSync(at("run.sh")).mode & 0o777).toBe(0o755);
    await use("write_file", { path: "a/b/c.txt", content: "deep" });
    expect(readFileSync(at("a/b/c.txt"), "utf8")).toBe("deep");
    expect(readdirSync(inside).sort()).toEqual(["a", "run.sh"]);
    expect(readdirSync(at("a/b"))).toEqual(["c.txt"]);
  });

  it("leaves the other name of a hard link as it was", async () => {
    const outside = path.join(root, "out", "secret.txt");
    linkSync(outside, at("twin.txt"));
    const { use } = await tools();
    await use("write_file", { path: "twin.txt", content: "mine" });
    expect(readFileSync(outside, "utf8")).toBe("outside");
    expect(readFileSync(at("twin.txt"), "utf8")).toBe("mine");
  });

  it("refuses a read-only file, a directory, and text with half a character", async () => {
    put("fixed.txt", "keep");
    chmodSync(at("fixed.txt"), 0o444);
    mkdirSync(at("dir"));
    const { use } = await tools();
    for (const args of [
      { path: "fixed.txt", content: "x" },
      { path: "dir", content: "x" },
      { path: ".", content: "x" },
      { path: "new.txt", content: "\ud800" },
    ]) {
      expect((await use("write_file", args)).isError, args.path).toBe(true);
    }
    expect(readFileSync(at("fixed.txt"), "utf8")).toBe("keep");
    expect(existsSync(at("new.txt"))).toBe(false);
  });

  it("removes what an earlier attempt at the same call left behind", async () => {
    const { workspace } = await tools();
    put(".gauntlet-t.tmp", "half");
    await workspace.write("a.txt", Buffer.from("2"), { token: "t" });
    expect(readdirSync(inside)).toEqual(["a.txt"]);
    expect(readFileSync(at("a.txt"), "utf8")).toBe("2");
  });
});

describe("editing", () => {
  it("replaces the one place and takes a dollar sign for what it is", async () => {
    put("a.txt", "price: X\nend");
    const { use } = await tools();
    const args = { path: "a.txt", old: "X", new: "$&$1" };
    expect((await use("edit_file", args)).isError).toBe(false);
    expect(readFileSync(at("a.txt"), "utf8")).toBe("price: $&$1\nend");
  });

  it("refuses when the old text is missing or there twice, overlaps included", async () => {
    put("a.txt", "aaa");
    const { use } = await tools();
    for (const old of ["b", "aa"]) {
      const result = await use("edit_file", { path: "a.txt", old, new: "c" });
      expect(result.isError, old).toBe(true);
    }
    expect(readFileSync(at("a.txt"), "utf8")).toBe("aaa");
  });

  it("does not overwrite a change made since the file was read", async () => {
    put("a.txt", "one");
    const { workspace } = await tools();
    const { stats } = await workspace.read("a.txt", 100);
    put("a.txt", "someone else");
    await expect(
      workspace.write("a.txt", Buffer.from("two"), {
        token: "t",
        unchangedSince: stats,
      }),
    ).rejects.toThrow("changed by someone else");
    expect(readFileSync(at("a.txt"), "utf8")).toBe("someone else");
    expect(readdirSync(inside)).toEqual(["a.txt"]);
  });
});

describe("after a crash", () => {
  it("a write is recognized by the bytes in the file", async () => {
    const { use, ask } = await tools();
    const args = { path: "a.txt", content: "new" };
    expect(await ask("write_file", args)).toBeUndefined();
    put("a.txt", "old");
    expect(await ask("write_file", args)).toBeUndefined();
    const result = await use("write_file", args);
    expect(await ask("write_file", args)).toEqual(result);
  });

  it("an edit is recognized when one story fits the file, and else left to a person", async () => {
    const { use, ask } = await tools();
    const args = { path: "a.txt", old: "cat", new: "dog" };
    put("a.txt", "a cat");
    expect(await ask("edit_file", args)).toBeUndefined();
    const result = await use("edit_file", args);
    expect(await ask("edit_file", args)).toEqual(result);
    put("a.txt", "a cat and a dog");
    await expect(ask("edit_file", args)).rejects.toThrow("both");
    put("a.txt", "a bird");
    await expect(ask("edit_file", args)).rejects.toThrow("neither");
    // The new text holds the old one: the file looks the same either way.
    put("a.txt", "cats");
    await expect(
      ask("edit_file", { path: "a.txt", old: "cat", new: "cats" }),
    ).rejects.toThrow("both");
  });
});

// A write that makes the directory it misses can get in between, and then the
// next round starts over.
const SWAPPER = `
  const fs = require("node:fs");
  const [dir, aside, out] = process.argv.slice(1);
  const quiet = (work) => { try { work(); } catch {} };
  console.log("go");
  for (;;) {
    quiet(() => fs.renameSync(dir, aside));
    quiet(() => fs.symlinkSync(out, dir));
    quiet(() => fs.unlinkSync(dir));
    quiet(() => fs.renameSync(aside, dir));
  }`;

describe("the edge of the workspace", () => {
  it("holds while a directory is swapped for a link to the outside", async () => {
    // The outside has a file of the same name, so a read that slips through
    // returns it and a write that slips through replaces it.
    put("dir/secret.txt", "inside");
    const { use } = await tools();
    // In a process of its own, so that it runs between any two system calls.
    const swapper = spawn(
      process.execPath,
      ["-e", SWAPPER, at("dir"), at("aside"), path.join(root, "out")],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const gone = once(swapper, "exit");
    const seen = { read: 0, wrote: 0, refused: 0 };
    try {
      await once(swapper.stdout, "data");
      // On a busy machine 400 rounds can go by without one write in time, and
      // then nothing was tried yet.
      const until = performance.now() + 60_000;
      const isEnough = () =>
        seen.read > 0 && seen.wrote > 0 && seen.refused > 0;
      for (
        let round = 0;
        round < 400 || (!isEnough() && performance.now() < until);
        round += 1
      ) {
        const read = await use("read_file", { path: "dir/secret.txt" });
        expect(read.text).not.toContain("outside");
        const args = { path: "dir/secret.txt", content: "inside" };
        const wrote = await use("write_file", args);
        seen.read += read.isError ? 0 : 1;
        seen.wrote += wrote.isError ? 0 : 1;
        seen.refused += Number(read.isError) + Number(wrote.isError);
      }
    } finally {
      swapper.kill("SIGKILL");
      await gone;
    }
    expect(readdirSync(path.join(root, "out"))).toEqual(["secret.txt"]);
    expect(readFileSync(path.join(root, "out", "secret.txt"), "utf8")).toBe(
      "outside",
    );
    // The race was on: some got through, and some hit the link.
    expect(seen.read).toBeGreaterThan(0);
    expect(seen.wrote).toBeGreaterThan(0);
    expect(seen.refused).toBeGreaterThan(0);
  });

  it("names links in a listing and does not search behind them", async () => {
    symlinkSync(path.join(root, "out"), at("link"));
    put("b.txt", "outside or not");
    put("sub/c.txt", "nothing");
    const { use } = await tools();
    expect((await use("list", {})).text).toBe("b.txt\nlink@\nsub/");
    const found = await use("search", { query: "outside" });
    expect(found.text).toBe("b.txt:1: outside or not");
    expect((await use("list", { path: "link" })).isError).toBe(true);
  });

  it("keeps protected files away under any spelling", async () => {
    put("state/journal.log", "private");
    put("policy.txt", "deny all");
    put(".git/config", "[core]");
    const { use } = await tools([
      { path: "state", mode: "hidden" },
      { path: "policy.txt", mode: "read-only" },
    ]);
    for (const name of ["state/journal.log", "STATE/journal.log", "state"]) {
      const result = await use("read_file", { path: name });
      expect(result.isError, name).toBe(true);
      expect(result.text, name).not.toContain("private");
    }
    expect((await use("list", {})).text).toBe(".git/\npolicy.txt");
    const found = await use("search", { query: "private" });
    expect(found.text).toBe("[No line matches.]");
    // Another name for the same file is the same file.
    symlinkSync("policy.txt", at("alias"));
    linkSync(at("policy.txt"), at("twin"));
    for (const name of [
      "policy.txt",
      "Policy.TXT",
      ".git/hooks/pre-commit",
      ".GIT/config",
      "sub/.git/config",
      "state/new",
      "alias",
      "twin",
    ]) {
      const result = await use("write_file", { path: name, content: "x" });
      expect(result.isError, name).toBe(true);
    }
    const policy = await use("read_file", { path: "policy.txt" });
    expect(policy.text).toBe("deny all");
  });
});

describe("searching", () => {
  it("finds plain text and patterns, and stops at its limits", async () => {
    put("a.txt", "x.y\nxzy\n");
    put("many.txt", "hit\n".repeat(500));
    const { use } = await tools();
    expect((await use("search", { query: "x.y" })).text).toBe("a.txt:1: x.y");
    const both = await use("search", { query: "^x.y$", regex: true });
    expect(both.text).toBe("a.txt:1: x.y\na.txt:2: xzy");
    const broken = await use("search", { query: "(", regex: true });
    expect(broken.isError).toBe(true);
    const many = (await use("search", { query: "hit" })).text.split("\n");
    expect(many).toHaveLength(201);
    expect(many.at(-1)).toContain("There may be more");
  });

  it("is not held up by a pattern that takes RegExp for ever", async () => {
    put("a.txt", `${"a".repeat(5000)}!`);
    const { use } = await tools();
    const result = await use("search", { query: "^(a+)+$", regex: true });
    expect(result.text).toBe("[No line matches.]");
  });
});
