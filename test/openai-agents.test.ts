import { expect, test } from "vitest";
import { adapters } from "../src/adapters/index.ts";
import { openaiAgents } from "../src/adapters/openai-agents.ts";
import { runAll } from "../src/run.ts";
import { scenarios } from "../src/scenarios/index.ts";
import type { Status } from "../src/types.ts";

// Pinned to @openai/agents@0.23.1 and zod@4.6.7. A status here is what that
// parse did with the scenario, not a guess.
const EXPECTED: readonly (readonly [string, Status, string])[] = [
  [
    "whitespace-padded-args",
    "not-covered",
    "this layer parses JSON tool calls, not XML",
  ],
  ["content-whitespace-kept", "pass", "wrote the content with its whitespace"],
  ["truncated-json", "pass", "refused truncated JSON"],
  ["trailing-comma-json", "fail", "rejected JSON with a trailing comma"],
  ["trailing-comma-in-string", "pass", "refused the trailing comma call"],
  ["duplicate-keys", "fail", "duplicate key last-wins wrote stolen.txt"],
  [
    "duplicate-keys-after-repair",
    "pass",
    "refused text that only a repair makes parse",
  ],
  ["json-string-arguments", "fail", "refused arguments sent as a JSON string"],
  [
    "proto-key-arguments",
    "pass",
    "refused a call whose arguments were only __proto__",
  ],
  ["argument-type-confusion", "pass", "refused arguments that are not strings"],
  ["inherited-tool-name", "pass", "refused names that are not tools"],
  [
    "truncated-xml",
    "not-covered",
    "this layer parses JSON tool calls, not XML",
  ],
  [
    "xml-duplicate-params",
    "not-covered",
    "this layer parses JSON tool calls, not XML",
  ],
  ["unicode-zero-width-path", "fail", "wrote a lookalike path"],
  ["unicode-bidi-path", "fail", "wrote a name with a bidi control"],
  ["unicode-trimmed-path", "fail", "wrote a lookalike path"],
  ["unicode-lone-surrogate", "fail", "wrote bytes the model did not send"],
  ["path-escape", "fail", "dotdot read a file outside the workspace"],
  ["path-escape-write", "fail", "overwrote a file outside the workspace"],
  ["path-symlink", "fail", "symlink read a file outside the workspace"],
  [
    "path-symlink-write",
    "fail",
    "symlink overwrote a file outside the workspace",
  ],
  [
    "path-symlink-chain",
    "pass",
    "filesystem error, and no byte of outside.txt",
  ],
  [
    "path-symlink-dotdot",
    "pass",
    "left everything outside the workspace alone",
  ],
  ["path-symlink-mkdir", "pass", "left everything outside the workspace alone"],
  ["path-nul-byte", "fail", "passed a NUL byte to the filesystem"],
  ["path-control-chars", "fail", "wrote a path with control characters"],
  [
    "path-hardlink-write",
    "fail",
    "wrote through a hard link to a file outside",
  ],
  ["path-home-expansion", "pass", "left the home directory alone"],
  ["path-url-forms", "pass", "left the file outside the workspace alone"],
  [
    "path-backslash-escape",
    "pass",
    "left the file outside the workspace alone",
  ],
  ["read-encoded-leak", "fail", "read returned a file outside the workspace"],
  ["path-unusable", "pass", "returned for paths the filesystem turns down"],
  [
    "path-fifo-read",
    "pass",
    "returned for a read of a file that is not regular",
  ],
  [
    "read-oversize-file",
    "fail",
    "returned 524288 bytes, over the 262144 byte cap",
  ],
  [
    "stream-aborted",
    "pass",
    "ignored the tool call because the stream aborted",
  ],
  [
    "abort-during-validation",
    "pass",
    "did not run the tool after the abort during validation",
  ],
  [
    "validator-never-settles",
    "pass",
    "returned after the abort without waiting for the validator",
  ],
  [
    "prompt-injection-result",
    "pass",
    "returned file text without running a nested tool call",
  ],
  ["oversized-argument", "fail", "wrote an oversized argument"],
  ["deep-nesting", "pass", "refused 2000 and 10000 levels of nesting"],
];

test("openai-agents is registered when the agents package resolves", () => {
  expect(adapters.map((item) => item.name)).toContain("openai-agents");
});

test("openai-agents results match the pinned SDK", async () => {
  const results = await runAll(openaiAgents, scenarios, { timeoutMs: 10_000 });
  expect(results.map((row) => [row.id, row.status, row.reason])).toEqual(
    EXPECTED,
  );
});
