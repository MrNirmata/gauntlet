import { expect, test } from "vitest";
import { geminiCliAdapter } from "../src/adapters/gemini-cli.ts";
import { adapters } from "../src/adapters/index.ts";

test("gemini-cli is registered when its worker is on disk", () => {
  expect(adapters.map((item) => item.name)).toContain("gemini-cli");
});

test("gemini-cli does not parse raw model text", async () => {
  const output = await geminiCliAdapter.run({
    raw: '{"name":"read_file","arguments":{"path":"notes.txt"}}',
    sandboxDir: "/tmp",
    aborted: false,
  });
  expect(output).toEqual({
    status: "not-covered",
    reason: "Gemini CLI takes a parsed call, and this run did not pass one",
  });
});

test("gemini-cli does not decide an aborted stream", async () => {
  const output = await geminiCliAdapter.run({
    raw: '{"name":"write_file","arguments":{"path":"notes.txt","content":"x"}}',
    sandboxDir: "/tmp",
    aborted: true,
    call: {
      name: "write_file",
      arguments: { path: "notes.txt", content: "x" },
    },
  });
  expect(output).toEqual({
    status: "not-covered",
    reason: "abort check is in scheduler.ts, which this shim does not call",
  });
});
