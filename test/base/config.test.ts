import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  decoders,
  GauntletError,
  loadConfig,
  messageOf,
} from "../../src/base/index.ts";

const { array, number, object, optional, record, string } = decoders;
// Written out, it looks like a template string that lost its quotes.
const ref = (name: string): string => `$\{env:${name}}`;
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "gauntlet-config-"));
});
afterAll(() => rm(directory, { recursive: true, force: true }));

async function write(content: string | Uint8Array): Promise<string> {
  const file = path.join(directory, "c.json");
  await writeFile(file, content);
  return file;
}

async function failure(
  content: string | Uint8Array,
  env = {},
): Promise<string> {
  const file = await write(content);
  const error: unknown = await loadConfig(file, record(string()), { env }).then(
    () => new Error("it loaded"),
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(GauntletError);
  // The details go to the log with the message.
  expect(JSON.stringify(error)).not.toContain("hunter2");
  return messageOf(error).replace(file, "c.json");
}

describe("loadConfig", () => {
  it("reads comments, trailing commas, and variables", async () => {
    const file = await write(`\ufeff// one
      { /* two { " */ "url": "https://x/\${env:NAME}?a=//b", // three "
        "list": ["\${env:A}\${env:B}", "/* no comment */",],
        "n": 5, /**/
      } // end`);
    const shape = object({
      url: string(),
      list: array(string()),
      n: number(),
      x: optional(string()),
    });
    const env = { NAME: "n", A: "1", B: "" };
    expect(await loadConfig(file, shape, { env })).toEqual({
      url: "https://x/n?a=//b",
      list: ["1", "/* no comment */"],
      n: 5,
    });
  });

  it.each([
    ['{\n  "a": tru\n}', "c.json:2:8: invalid JSON"],
    ['{\r\n  "é😀": "x" "b"}', "c.json:2:13: invalid JSON"],
    ['{"a":"1",\n "a":"2"}', "c.json:2:2: duplicate key"],
    ['{"a": 9007199254740993}', "c.json:1:7: number does not fit a double"],
    ['{"a": "x" /* open', "c.json:1:11: comment is not closed"],
    ['{"a": "x"} x', "c.json:1:12: invalid JSON"],
    ["", "c.json:1:1: invalid JSON"],
    ["{,}", "c.json:1:2: invalid JSON"],
    [`${"[".repeat(65)}`, "c.json:1:65: nesting too deep"],
  ])("says where %j goes wrong", async (text, message) => {
    expect(await failure(text)).toBe(message);
  });

  it("names every variable that is not set, and only looks in env", async () => {
    // PATH is set in this process.
    const text = `{"a":"\${env:PATH}","b":"\${env:constructor}","c":"\${env:X"}`;
    expect(await failure(text)).toBe(
      [
        "c.json:",
        "  a: environment variable PATH is not set",
        "  b: environment variable constructor is not set",
        "  c: has a broken environment reference",
      ].join("\n"),
    );
  });

  it("does not show a variable's value when the value is refused", async () => {
    const file = await write(`{"a":"${ref("KEY")}"}`);
    for (const shape of [
      object({ a: number() }),
      object({ a: decoders.enumeration(["x"]) }),
      object({ a: decoders.duration }),
      object({ b: optional(string()) }),
    ]) {
      const loading = loadConfig<unknown>(file, shape, {
        env: { KEY: "hunter2" },
      });
      const error: unknown = await loading.catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "invalid-config" });
      expect(`${messageOf(error)}${JSON.stringify(error)}`).not.toContain(
        "hunter2",
      );
    }
  });

  it("expands a variable once, and never a key", async () => {
    const file = await write(`{"${ref("A")}":"${ref("A")}"}`);
    const env = { A: ref("B"), B: "hunter2" };
    expect(await loadConfig(file, record(string()), { env })).toEqual({
      [ref("A")]: ref("B"),
    });
  });

  it("tells a missing file from one it cannot use", async () => {
    const load = (file: string) => loadConfig(file, number(), { env: {} });
    await expect(load(path.join(directory, "none"))).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(load(directory)).rejects.toMatchObject({
      code: "invalid-config",
    });
    expect(await failure(Uint8Array.of(0x22, 0xff, 0x22))).toMatch(/not UTF-8/);
    expect(await failure(" ".repeat(4 * 1024 * 1024 + 1))).toMatch(/larger/);
  });
});
