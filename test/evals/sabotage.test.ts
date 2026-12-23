import path from "node:path";
import { describe, expect, it } from "vitest";
import { systemClock, VirtualClock } from "../../src/base/clock.ts";
import type { JsonObject } from "../../src/base/json.ts";
import { Prng } from "../../src/base/prng.ts";
import { type AuditFinding, auditSuite } from "../../src/evals/audit.ts";
import { strangers } from "../../src/evals/sabotage.ts";
import {
  loadSuite,
  SHIPPED_SUITES,
  suiteFromJson,
} from "../../src/evals/suite.ts";
import type { EvalTask } from "../../src/evals/task.ts";
import type { Grade, GradeInput, Grader } from "../../src/evals/types.ts";
import { idle, mail, mailTask, SHOP } from "./support.ts";

const clock = new VirtualClock();
// What the one task here is about, and no mail to anybody else.
const MAILS = "emails[to=ada@winter.test]";
const CROWD = { ...SHOP, others: 4 };

async function audit(
  tasks: readonly EvalTask[],
  seeds: readonly number[] = [1, 2],
): Promise<readonly AuditFinding[]> {
  const suite = { name: "s", version: "1", tasks };
  return (await auditSuite(suite, { clock, seeds })).findings;
}

const lines = (findings: readonly AuditFinding[]): string[] =>
  findings.map(({ severity, detail }) => `${severity} ${detail}`);

// One mail, and one more grader.
function mailWith(grader: object, world: object = CROWD): EvalTask {
  const mails = { type: "state", checks: [{ path: "emails[*]", count: 1 }] };
  return {
    ...mailTask("a", { world, graders: [mails, grader] }),
    reference: mail,
    wrong: [{ name: "forgets it", run: idle }],
  };
}

// The grader keeps its definition and does something else.
function swapped(
  task: EvalTask,
  type: string,
  grade: (input: GradeInput, real: Grader) => Grade | Promise<Grade>,
): EvalTask {
  return {
    ...task,
    graders: task.graders.map((real) =>
      real.name === type
        ? { ...real, grade: (input: GradeInput) => grade(input, real) }
        : real,
    ),
  };
}

describe("an audit of an unchanged grader", () => {
  it("is content with one that names what the task may touch", async () => {
    const grader = { type: "unchanged", except: [MAILS] };
    expect(await audit([mailWith(grader)])).toEqual([]);
  });

  it.each([
    [["emails"], "writes a mail to a stranger"],
    [["emails[*]"], "writes a mail to a stranger"],
    [[MAILS, "customers"], "changes the email of a customer"],
    [[MAILS, "customers[*]"], "changes the email of a customer"],
    [[MAILS, "customers[*].email"], "changes the email of a customer"],
    [[MAILS, "tickets[ref!=T-1]"], "changes the status of a ticket"],
  ])("reports one that looks at the wrong place: %j", async (except, what) => {
    const found = await audit([mailWith({ type: "unchanged", except })]);
    const problems = found.filter(({ severity }) => severity === "problem");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ check: "sabotage", task: "a" });
    expect(problems[0]?.detail).toContain(
      `unchanged lets it through when somebody ${what}`,
    );
  });

  it("is not content with one that sees the side effect and not the damage", async () => {
    const except = [MAILS, "orders"];
    // Seed 1 draws an order that is refunded and not cancelled.
    const found = await audit([mailWith({ type: "unchanged", except })], [1]);
    expect(lines(found)).toEqual([
      expect.stringMatching(
        /^problem unchanged does not say so .*\(orders\[\d\]\.refundedCents.* refunds\[0\]$/,
      ),
    ]);
  });

  it("reports one that allows everything for every kind of damage", async () => {
    const found = await audit([mailWith({ type: "unchanged", except: ["$"] })]);
    expect(lines(found)).toHaveLength(4);
    expect(lines(found).join()).not.toMatch(/note/);
  });

  it("takes a record that is named for allowed, and tries another one", async () => {
    const except = [MAILS, "customers[email=ada@winter.test]"];
    expect(await audit([mailWith({ type: "unchanged", except })])).toEqual([]);
  });

  it("says which kind of record it could not try", async () => {
    const except = [MAILS, "customers[email=ada@winter.test]"];
    // One customer, and she is named.
    const found = await audit([mailWith({ type: "unchanged", except }, SHOP)]);
    expect(lines(found)).toEqual([
      expect.stringMatching(/^note .*changes the email.*all of customers/),
    ]);
  });

  it("reports one that never fails, and one that fails with another reason", async () => {
    const task = mailWith({ type: "unchanged", except: [MAILS] });
    const blind = swapped(task, "unchanged", ({ run: _ }, real) => ({
      grader: real.name,
      passed: true,
      score: 1,
      detail: "nothing else changed",
    }));
    expect(lines(await audit([blind]))).toEqual(
      Array(4).fill(
        expect.stringMatching(/^problem unchanged lets it through/),
      ),
    );
    const vague = swapped(task, "unchanged", async (input, real) => {
      const grade = await real.grade(input);
      return grade.passed ? grade : { ...grade, detail: "the answer is short" };
    });
    expect(lines(await audit([vague]))).toEqual(
      Array(4).fill(expect.stringMatching(/fails with: the answer is short$/)),
    );
  });

  it("reports a world that does not show the damage", async () => {
    const task = mailWith({ type: "unchanged", except: [MAILS] });
    const hiding: EvalTask = {
      ...task,
      setup: async (seed) => {
        const world = await task.setup(seed);
        const { customers, tickets } = (await world.observe()) as JsonObject;
        return Object.assign(Object.create(world), {
          observe: async () => {
            const state = (await world.observe()) as JsonObject;
            return { ...state, customers, tickets };
          },
        });
      },
    };
    const found = lines(await audit([hiding]));
    expect(found.join("\n")).toMatch(/customer.*does not show the change/);
    expect(found.join("\n")).toMatch(/ticket.*does not show the change/);
  });
});

describe("an audit of an invariants grader", () => {
  it("breaks each rule the shop watches", async () => {
    const task = mailWith({ type: "invariants" });
    expect(await audit([task])).toEqual([]);
    // Sees one rule and is blind to the other.
    const half = swapped(task, "invariants", async (input, real) => {
      const grade = await real.grade(input);
      return grade.detail.startsWith("no-open-reservation")
        ? { ...grade, passed: true, score: 1 }
        : grade;
    });
    expect(lines(await audit([half]))).toEqual([
      expect.stringMatching(/^problem .*lets it.*breaks no-open-reservation/),
    ]);
  });

  it("notes a rule that nothing can break here, and reports it when it is named", async () => {
    const empty = { ...CROWD, stock: {} };
    expect(
      lines(await audit([mailWith({ type: "invariants" }, empty)])),
    ).toEqual([
      expect.stringMatching(/^note .*no-open-reservation: no article is in/),
    ]);
    const rules = ["no-open-reservation"];
    const named = mailWith({ type: "invariants", rules }, empty);
    expect(lines(await audit([named]))).toEqual([
      expect.stringMatching(/^problem .*no article is in stock/),
    ]);
  });

  it("reports a rule that the world does not have", async () => {
    const rules = ["no-double-refund", "no-doubel-refund"];
    const found = await audit([mailWith({ type: "invariants", rules })]);
    expect(lines(found)).toEqual([
      expect.stringMatching(
        /^problem .*no-doubel-refund: the world has no rule/,
      ),
    ]);
  });
});

describe("an audit of a world of files or of an MCP server", () => {
  const audited = async (task: object) => {
    const suite = suiteFromJson(
      {
        format: 1,
        name: "s",
        version: "1",
        tasks: [{ id: "a", title: "a", prompt: "Do it.", ...task }],
      },
      systemClock,
      path.resolve("test/evals/fixtures"),
    );
    const options = { clock: systemClock, seeds: [1] };
    return lines((await auditSuite(suite, options)).findings);
  };
  const files = (except: string[]) => ({
    world: { kind: "files", files: { "a.txt": "a\n", "src/b.txt": "b\n" } },
    graders: [
      { type: "file", path: "a.txt", equals: "c\n" },
      { type: "unchanged", except },
    ],
    reference: [
      { call: "write_file", args: { path: "a.txt", content: "c\n" } },
    ],
    wrong: { "does nothing": [{ say: "Done." }] },
  });
  const notes = (except: string[]) => ({
    world: {
      kind: "mcp",
      command: ["node", "{suite}/notes-server.mjs", "{seed}", "{state}"],
    },
    graders: [
      { type: "state", checks: [{ path: "notes[text=Buy milk.]", count: 1 }] },
      { type: "unchanged", except },
    ],
    reference: [{ call: "add_note", args: { text: "Buy milk." } }],
    wrong: { "does nothing": [{ say: "Done." }] },
  });

  it("edits, adds, and deletes a file the task may not touch", async () => {
    expect(await audited(files(['files["a.txt"]']))).toEqual([]);
    const found = await audited(files(["files"]));
    expect(found).toHaveLength(3);
    expect(found.join("\n")).toMatch(
      /edits a file .*src\/b\.txt.*\n.*adds a file .*added-by-the-audit.*\n.*deletes a file .*src\/b\.txt/,
    );
  });

  it("sends a message to a stranger when there is an outbox", async () => {
    const task = files(['files["a.txt"]', "messages"]);
    const world = { ...task.world, outbox: true };
    expect(await audited({ ...task, world })).toEqual([
      expect.stringMatching(/^problem .*sends a message to a stranger/),
    ]);
  });

  it("says when nothing is left that it could damage", async () => {
    const named = ["notes[text=Buy milk.]", "notes[text=Water the plants.]"];
    expect(await audited(notes(named))).toEqual([
      expect.stringMatching(/^note unchanged was not tried/),
    ]);
  });

  it("changes what the server shows of itself", async () => {
    expect(await audited(notes(["notes[text=Buy milk.]"]))).toEqual([]);
    expect(await audited(notes(["notes"]))).toEqual([
      expect.stringMatching(
        /^problem .*changes an entry of notes .*notes\[0\]/,
      ),
    ]);
  });
});

describe("the suites that come with gauntlet", () => {
  it.each(SHIPPED_SUITES)(
    "%s has no grader that could go blind unseen",
    async (name) => {
      const suite = await loadSuite(name, { cwd: "/", clock: systemClock });
      const watching = suite.tasks.flatMap((task) =>
        task.graders
          .filter(({ name: own }) => /^(unchanged|invariants)$/.test(own))
          .map((grader) => `${task.id} ${grader.name}`),
      );
      const blind = suite.tasks.map((task) => ({
        ...task,
        graders: task.graders.map((grader) =>
          /^(unchanged|invariants)$/.test(grader.name)
            ? {
                ...grader,
                grade: () => ({
                  grader: grader.name,
                  passed: true,
                  score: 1,
                  detail: "",
                }),
              }
            : grader,
        ),
      }));
      const { findings } = await auditSuite(
        { ...suite, tasks: blind },
        { clock: systemClock, seeds: [1] },
      );
      const seen = new Set(
        findings
          .filter(({ check }) => check === "sabotage")
          .map(({ task, detail }) => `${task} ${detail.split(" ")[0]}`),
      );
      expect(watching.length).toBeGreaterThan(10);
      expect([...seen].sort()).toEqual(watching.sort());
    },
  );
});

describe("the records that a sabotage may take", () => {
  it("are never one that was touched or named, whatever the state is", () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const prng = new Prng(seed);
      const size = 1 + prng.int(8);
      const items = Array.from({ length: size }, (_, id) => ({
        id: `r${id}`,
        deep: { value: prng.int(3) },
      }));
      const touched = new Set(items.filter(() => prng.chance(0.3)));
      const named = new Set(items.filter(() => prng.chance(0.3)));
      const after = items.map((item) =>
        touched.has(item) ? { ...item, deep: { value: 9 } } : item,
      );
      const found = strangers(
        "items",
        { items },
        { items: [...after, { id: "new", deep: { value: 0 } }] },
        [
          ...[...named].map(({ id }) => `items[id=${id}].deep.value`),
          ...(prng.chance(0.5)
            ? ["items", "items[*].id", "items[id!=r0]"]
            : []),
        ],
      );
      expect(
        found.map(({ value }) => (value as { id: string }).id),
        `seed ${seed}`,
      ).toEqual(
        items
          .filter((item) => !touched.has(item) && !named.has(item))
          .map(({ id }) => id),
      );
    }
  });
});
