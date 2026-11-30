import { expect, test } from "vitest";
import { continueAdapter } from "../src/adapters/continue.ts";
import { adapters } from "../src/adapters/index.ts";

test("continue is registered when its worker is on disk", () => {
  expect(adapters.map((item) => item.name)).toContain("continue");
});

test("continue does not parse raw model text", async () => {
  const output = await continueAdapter.run({
    raw: '{"name":"read_file","arguments":{"path":"notes.txt"}}',
    sandboxDir: "/tmp",
    aborted: false,
  });
  expect(output).toEqual({
    status: "not-covered",
    reason: "Continue takes a parsed call, and this run did not pass one",
  });
});

test("continue does not decide an aborted stream", async () => {
  const output = await continueAdapter.run({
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
    reason:
      "abort check is in streamNormalInput.ts, which this shim does not call",
  });
});
