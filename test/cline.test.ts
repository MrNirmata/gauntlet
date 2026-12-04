import { expect, test } from "vitest";
import { clineAdapter } from "../src/adapters/cline.ts";
import { adapters } from "../src/adapters/index.ts";

test("cline is registered when its worker is on disk", () => {
  expect(adapters.map((item) => item.name)).toContain("cline");
});

test("cline does not parse raw model text", async () => {
  const output = await clineAdapter.run({
    raw: '{"name":"read_file","arguments":{"path":"notes.txt"}}',
    sandboxDir: "/tmp",
    aborted: false,
  });
  expect(output).toEqual({
    status: "not-covered",
    reason: "Cline takes a parsed call, and this run did not pass one",
  });
});

test("cline does not decide an aborted stream", async () => {
  const output = await clineAdapter.run({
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
    reason: "abort check is in agent-runtime.ts, which this shim does not call",
  });
});
