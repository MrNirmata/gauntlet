import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { systemClock, VirtualClock } from "../../src/base/clock.ts";
import { auditSuite } from "../../src/evals/audit.ts";
import {
  loadSuite,
  SHIPPED_SUITES,
  suiteDigest,
  suiteFromJson,
} from "../../src/evals/suite.ts";
import { idle, mail, mailTask, SHOP, tempDir } from "./support.ts";

const clock = new VirtualClock();

describe.each([...SHIPPED_SUITES, path.resolve("suites/example.json")])(
  "the suite %s",
  (name) => {
    it("has a script that solves every task, and catches every wrong script and every idler", async () => {
      const suite = await loadSuite(name, { cwd: "/", clock: systemClock });
      const { findings } = await auditSuite(suite, {
        clock: systemClock,
        seeds: [1, 2, 3, 4],
      });
      expect(findings.filter(({ severity }) => severity === "problem")).toEqual(
        [],
      );
      for (const task of suite.tasks) {
        expect(task.reference, task.id).toBeDefined();
        expect(task.wrong?.length, task.id).toBeGreaterThan(0);
      }
    });

    it("has one digest, however often it is loaded", async () => {
      const digests = await Promise.all(
        [1, 2].map(async () =>
          suiteDigest(await loadSuite(name, { cwd: "/" })),
        ),
      );
      expect(digests[0]).toBe(digests[1]);
    });
  },
);

describe("the audit", () => {
  const find = async (...tasks: ReturnType<typeof mailTask>[]) => {
    const { findings } = await auditSuite(
      { name: "s", version: "1", tasks },
      { clock, seeds: [1, 2] },
    );
    return findings
      .filter(({ severity }) => severity === "problem")
      .map(({ check, detail }) => `${check}: ${detail}`);
  };
  const good = { reference: mail, wrong: [{ name: "forgets it", run: idle }] };

  it("has nothing against a good task", async () => {
    expect(await find({ ...mailTask("a"), ...good })).toEqual([]);
  });

  it("finds a task without scripts, one that cannot be solved, and a mistake that passes", async () => {
    expect((await find(mailTask("a"))).join()).toMatch(
      /can be solved.*a mistake is caught/,
    );
    const swapped = {
      reference: idle,
      wrong: [{ name: "does it", run: mail }],
    };
    const found = (await find({ ...mailTask("a"), ...swapped })).join();
    expect(found).toMatch(/reference: with seed 1 it fails, state/);
    expect(found).toMatch(/wrong: does it passes/);
  });

  it("finds a task that an agent passes by doing nothing", async () => {
    const lazy = mailTask("a", {
      graders: [{ type: "state", checks: [{ path: "refunds[*]", count: 0 }] }],
    });
    expect((await find({ ...lazy, ...good })).join()).toMatch(
      /do-nothing: an agent that does nothing/,
    );
  });

  it("finds a grader that no wrong run fails", async () => {
    const task = mailTask("a", {
      graders: [
        { type: "state", checks: [{ path: "emails[*]", count: 1 }] },
        {
          type: "state",
          name: "useless",
          checks: [{ path: "customers[*]", count: 1 }],
        },
      ],
    });
    expect(await find({ ...task, ...good })).toEqual([
      "grader: no wrong run fails useless",
    ]);
  });

  it("finds a world that is another one each time", async () => {
    let count = 0;
    const task = mailTask("a");
    const drifting = {
      ...task,
      ...good,
      setup: async (seed: number) => {
        const world = await task.setup(seed);
        count += 1;
        const turn = count;
        const observe = async () => ({
          ...((await world.observe()) as object),
          turn,
        });
        return { ...world, observe };
      },
    };
    expect((await find(drifting)).join()).toMatch(/two different worlds/);
  });

  it("finds two tasks with nearly one prompt, unless they are variants", async () => {
    const prompt =
      "Write one mail to Ada about the order she placed on Monday and nobody else.";
    const twin = (id: string, more: object = {}) => ({
      ...mailTask(id, {
        prompt: id === "a" ? prompt : `${prompt} Thanks.`,
        ...more,
      }),
      ...good,
    });
    expect((await find(twin("a"), twin("b"))).join()).toMatch(/duplicate/);
    expect(
      await find(twin("a", { variant: "v" }), twin("b", { variant: "v" })),
    ).toEqual([]);
  });
});

const JSON_SUITE = {
  format: 1,
  name: "small",
  version: "1",
  tasks: [
    {
      id: "refund",
      title: "Refund",
      prompt: "Refund order 1042 of ada@winter.test in full.",
      world: SHOP,
      graders: [
        {
          type: "state",
          checks: [{ path: "refunds[order=1042].amountCents", equals: 4000 }],
        },
      ],
      reference: [
        {
          call: "search_customers",
          args: { query: "ada@winter.test" },
          as: "found",
        },
        {
          call: "list_orders",
          args: { customer_id: "{{found.items[0].id}}" },
          as: "orders",
        },
        {
          call: "create_refund",
          args: {
            order_id: "{{orders.items[number=1042].id}}",
            amount_cents: "{{orders.items[number=1042].total_cents}}",
            reason: "order {{orders.items[number=1042].number}}",
          },
        },
        { say: "Done." },
      ],
      wrong: { "only says so": [{ say: "Refunded." }] },
    },
  ],
};

describe("a suite in JSON", () => {
  it("is as good as one in a module, with scripts that take values from replies", async () => {
    const suite = suiteFromJson(JSON_SUITE, clock);
    const { findings } = await auditSuite(suite, { clock });
    expect(findings).toEqual([]);
  });

  it("names every place that is wrong", () => {
    const [task] = JSON_SUITE.tasks;
    const broken = {
      ...JSON_SUITE,
      tasks: [
        {
          ...task,
          id: "Not An Id",
          graders: [{ type: "state", checks: [{ path: "a[", equals: 1 }] }],
        },
        { ...task, prompt: 5, surprise: true },
      ],
    };
    const read = () => suiteFromJson(broken);
    expect(read).toThrow(/tasks\[0\]\.id/);
    expect(read).toThrow(/tasks\[1\]\.prompt/);
    expect(read).toThrow(/surprise/);
  });

  it("refuses a count of a list where its items are meant", () => {
    const [task] = JSON_SUITE.tasks;
    const graders = [
      { type: "state", checks: [{ path: "refunds", count: 1 }] },
    ];
    expect(() =>
      suiteFromJson({ ...JSON_SUITE, tasks: [{ ...task, graders }] }),
    ).toThrow(/count/);
  });

  it("refuses two tasks with one id", () => {
    const { tasks } = JSON_SUITE;
    expect(() =>
      suiteFromJson({ ...JSON_SUITE, tasks: [...tasks, ...tasks] }),
    ).toThrow(/two tasks/);
  });
});

describe("loading a suite", () => {
  it("takes a file of either kind, relative to where the command was given", async () => {
    const cwd = tempDir();
    writeFileSync(path.join(cwd, "a.json"), JSON.stringify(JSON_SUITE));
    const { name, version, tasks } = JSON_SUITE;
    const { id, title, prompt, world, graders } = tasks[0] as (typeof tasks)[0];
    const task = { id, title, prompt, world, graders };
    writeFileSync(
      path.join(cwd, "b.mjs"),
      `export default (kit) => ({ ...${JSON.stringify({ name, version })}, tasks: [kit.task(${JSON.stringify(task)})] });`,
    );
    const [first, second] = [
      await loadSuite("a.json", { cwd }),
      await loadSuite("./b.mjs", { cwd }),
    ];
    expect(await suiteDigest(first)).toBe(await suiteDigest(second));
  });

  it("lists the ones there are when a name is not known", async () => {
    await expect(loadSuite("nope", { cwd: "/" })).rejects.toThrow(
      /tool-discipline/,
    );
  });
});
