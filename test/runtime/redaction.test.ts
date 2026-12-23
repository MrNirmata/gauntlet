import { describe, expect, it } from "vitest";
import { GauntletError } from "../../src/base/errors.ts";
import type { Obligation } from "../../src/policy/types.ts";
import { MAX_STORED_CHARS, storeResult } from "../../src/runtime/execute.ts";
import { errorText, preview } from "../../src/runtime/text.ts";
import {
  allow,
  byStep,
  calls,
  dataOf,
  makeAgent,
  makeTool,
  ok,
  recordsOf,
  resultsOf,
  world,
} from "./support.ts";

const SECRET = "canary-7f3a9c51e2b84d06";
const redact: Obligation = {
  kind: "redact",
  patterns: ["canary-[0-9a-f]{16}"],
};
// Any part of it long enough to be of use.
const PIECE = SECRET.slice(0, 10);

// The secret with its middle on the given index.
function straddling(index: number, length: number): string {
  const start = index - SECRET.length / 2;
  const text = `${"x".repeat(start)}${SECRET}`;
  return text.padEnd(length, "y");
}

describe("a secret that a cut goes through", () => {
  it("is hidden at the edge of what the journal keeps", () => {
    const text = straddling(MAX_STORED_CHARS, MAX_STORED_CHARS + 5000);
    const stored = storeResult(ok(text), [redact], 1000);
    expect(stored.text).toHaveLength(MAX_STORED_CHARS);
    expect(stored.dropped).toBeGreaterThan(0);
    expect(stored.text).not.toContain(PIECE.slice(0, 7));
    // Without the obligation the text is stored as it came.
    const plain = storeResult(ok(text), [], 1000);
    expect(plain.text).toContain(PIECE);
  });

  it("is hidden when it lies past the edge and what is before it shrinks", () => {
    const head = `${SECRET} `.repeat(2000);
    const text = `${head}${straddling(MAX_STORED_CHARS, MAX_STORED_CHARS + 9)}`;
    const stored = storeResult(ok(text), [redact], 1000);
    expect(stored.text).not.toContain("canary");
  });

  it("is hidden at every place of the edge of a result with a size limit", () => {
    for (let cut = 90; cut <= 130; cut += 1) {
      const text = straddling(110, 400);
      const stored = storeResult(
        ok(text),
        [{ kind: "max-result-bytes", bytes: cut }, redact],
        1000,
      );
      expect(stored.text.length).toBeLessThanOrEqual(cut);
      expect(stored.text, `cut at ${cut}`).not.toContain("canary");
    }
  });

  it("is hidden by two obligations whose patterns overlap in it", () => {
    const stored = storeResult(
      ok("key=abcDEF end"),
      [
        { kind: "redact", patterns: ["abc"] },
        { kind: "redact", patterns: ["key=[a-zA-Z]+"] },
      ],
      1000,
    );
    expect(stored.text).toBe("[redacted] end");
  });

  it("takes the data next to the text with it", () => {
    const value = ok("fine", { data: { token: SECRET } });
    expect(storeResult(value, [redact], 1000).data).toBeUndefined();
    expect(storeResult(value, [], 1000).data).toEqual({ token: SECRET });
  });

  it("is hidden in the text of an error, by the policy or by its shape", () => {
    const key = `sk-ant-${"a1b2c3d4".repeat(5)}`;
    for (let start = 1960; start <= 2005; start += 1) {
      const pad = `${"x".repeat(start - 1)} `;
      const tail = " and more".repeat(1000);
      const shaped = errorText(new Error(`${pad}${key}${tail}`));
      expect(shaped, `at ${start}`).not.toContain("sk-ant");
      const own = errorText(new Error(`${pad}${SECRET}${tail}`), [
        "canary-[0-9a-f]{16}",
      ]);
      expect(own, `at ${start}`).not.toContain("canary");
    }
  });

  it("is hidden in a preview of JSON that is cut inside the field", () => {
    const password = "correct horse battery staple";
    for (let start = 60; start <= 100; start += 1) {
      const text = `{"note":"${"n".repeat(start)}","password":"${password}","rest":"${"r".repeat(9000)}"}`;
      expect(preview(text, 100), `at ${start}`).not.toContain("correct");
    }
  });
});

describe("in a run", () => {
  const authorize = () => allow({ obligations: [redact] });

  it("keeps the secret out of the journal when a tool returns, throws, and leaves doubt", async () => {
    const big = straddling(MAX_STORED_CHARS, MAX_STORED_CHARS + 100);
    const tools = [
      makeTool("dump", () => ok(big)),
      makeTool("refuse", () => {
        throw new GauntletError("denied", `${"x".repeat(1990)}${SECRET}`);
      }),
      makeTool(
        "break",
        () => {
          throw new Error(`lost ${SECRET}`);
        },
        { effect: "write", inDoubt: "halt" },
      ),
    ];
    const { runtime, journal } = world();
    const agent = makeAgent(
      [
        calls(
          { name: "dump", args: {} },
          { name: "refuse", args: {} },
          { name: "break", args: {} },
        ),
      ],
      tools,
      { authorize },
    );
    const run = await runtime.run(agent, "go");
    expect(run.status).toBe("waiting");
    expect(run.detail).toContain("[redacted]");
    const written = JSON.stringify(await recordsOf(journal, run.runId));
    expect(written).not.toContain("canary-7");
  });

  it("hides it in read_result when the slice starts or ends inside it", async () => {
    // Only read_result has the obligation, so the record holds the secret.
    const text = straddling(3000, 9000);
    const { runtime } = world();
    const offsets = Array.from({ length: 24 }, (_, index) => 2989 + index);
    const ends = offsets.map((offset) => offset - 800);
    const agent = makeAgent(
      [
        calls({ name: "dump", args: {} }),
        calls(
          ...[...offsets, ...ends].map((offset) => ({
            name: "read_result",
            args: { call: "1.1", offset },
          })),
        ),
      ],
      [makeTool("dump", () => ok(text))],
      {
        resultChars: 1000,
        authorize: ({ tool }) =>
          tool === "read_result" ? authorize() : allow(),
      },
    );
    const run = await runtime.run(agent, "go");
    const slices = resultsOf(run).slice(1);
    expect(slices).toHaveLength(48);
    for (const slice of slices) {
      expect(slice.isError).toBe(false);
      expect(slice.text).not.toMatch(/canary|7f3a|b84d06/);
    }
  });

  it("stores the start of oversize arguments without the secret at the cut", async () => {
    const key = `sk-ant-${"a1b2c3d4".repeat(5)}`;
    const { runtime, journal } = world();
    for (let start = 960; start <= 1000; start += 5) {
      const args = `{"a":"${"x".repeat(start - 6)} ${key} ${"y".repeat(5000)}"}`;
      const run = await runtime.run(
        makeAgent(
          [calls({ name: "dump", args })],
          [makeTool("dump", () => ok("no"))],
          { maxArgumentBytes: 2000 },
        ),
        "go",
      );
      const [response] = await dataOf(journal, run.runId, "model.responded");
      expect(JSON.stringify(response)).not.toContain("sk-ant");
      expect(resultsOf(run)[0]?.text).toContain("the limit is 2000");
    }
  });

  it("drops the last word of a stream that broke off", async () => {
    const { runtime, journal } = world();
    const model = byStep([]);
    const broken = {
      id: model.id,
      cost: () => 0,
      generate: () => Promise.reject(new Error("unused")),
      async *stream() {
        yield { type: "text" as const, text: "The key is sk-a" };
        throw new GauntletError("denied", "the connection broke");
      },
    };
    const run = await runtime.run(makeAgent([], [], { model: broken }), "go");
    expect(run.stop).toBe("model-error");
    const [failed] = await dataOf(journal, run.runId, "model.failed");
    expect(failed?.partial).toBe("The key is ");
  });
});
