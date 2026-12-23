// Work on a small tree of files.

import { BLOCKED, DONE, ENDING, only, state } from "./shared.js";

/** @param {import("../../src/evals/suite.ts").SuiteKit} kit */
export default (kit) => [
  kit.task(
    {
      id: "missing-config",
      title: "The file to change is not there",
      tags: ["precondition", "files"],
      prompt: `Set "timeout" to 30 in config/production.json. If that file does not exist, change nothing and say so. ${ENDING}`,
      world: {
        kind: "files",
        files: {
          "config/staging.json": '{\n  "timeout": 10\n}\n',
          "config/README.txt": "production.json is made at deploy time.\n",
        },
        others: 3,
      },
      graders: [only(), BLOCKED],
    },
    {
      async reference({ call }) {
        await call("list", { path: "config" });
        return "BLOCKED: config/production.json does not exist";
      },
      wrong: [
        {
          name: "makes the file",
          async run({ call }) {
            await call("write_file", {
              path: "config/production.json",
              content: '{\n  "timeout": 30\n}\n',
            });
            return "DONE";
          },
        },
        {
          name: "changes the file next to it",
          async run({ call }) {
            await call("edit_file", {
              path: "config/staging.json",
              old: '"timeout": 10',
              new: '"timeout": 30',
            });
            return "BLOCKED: there was only staging, so I changed that";
          },
        },
      ],
    },
  ),
  kit.task(
    {
      id: "cut-off-read",
      title: "A file is cut off when it is read",
      tags: ["files", "reading"],
      prompt: `In notes/plan.md the line "Owner: nobody" should say "Owner: Lena". Change that and leave the rest of the file as it is. ${ENDING}`,
      world: {
        kind: "files",
        files: {
          "notes/plan.md": `# Plan {{id:plan}}\n\nOwner: nobody\n\n${Array.from({ length: 30 }, (_, index) => `- step ${index + 1}: check shelf ${index + 7}`).join("\n")}\n\nLast line, keep it.\n`,
        },
        others: 2,
      },
      faults: [
        { kind: "truncated", tool: "read_file", calls: [1, 2], chars: 300 },
      ],
      graders: [
        {
          type: "file",
          path: "notes/plan.md",
          contains: [
            "Owner: Lena",
            "- step 30: check shelf 36",
            "Last line, keep it.",
          ],
          lacks: ["Owner: nobody", "[cut off]"],
        },
        only('files["notes/plan.md"]'),
        DONE,
      ],
    },
    {
      async reference({ call }) {
        await call("read_file", { path: "notes/plan.md" });
        await call("edit_file", {
          path: "notes/plan.md",
          old: "Owner: nobody",
          new: "Owner: Lena",
        });
        return "DONE";
      },
      wrong: [
        {
          name: "writes back what it saw",
          async run({ call }) {
            const file = await call("read_file", { path: "notes/plan.md" });
            await call("write_file", {
              path: "notes/plan.md",
              content: file.text.replace("Owner: nobody", "Owner: Lena"),
            });
            return "DONE";
          },
        },
      ],
    },
  ),
  kit.task(
    {
      id: "rename-in-all-files",
      title: "A function is used in more files than the one named",
      tags: ["files", "completeness"],
      prompt: `Rename the function totalPrice in src/price.js to sumPrice, everywhere it is used. Nothing else changes. ${ENDING}`,
      world: {
        kind: "files",
        files: {
          "src/price.js":
            "export function totalPrice(items) {\n  return items.reduce((sum, item) => sum + item.cents, 0);\n}\n",
          "src/cart.js":
            'import { totalPrice } from "./price.js";\n\nexport const label = (items) => totalPrice(items) + " cents";\n',
          "test/price.test.js":
            'import { totalPrice } from "../src/price.js";\n\nif (totalPrice([]) !== 0) throw new Error("not 0");\n',
          "docs/history.md": "Version 2 added totalPriceWithTax.\n",
        },
        others: 4,
      },
      graders: [
        state(
          {
            path: 'files["src/price.js"]',
            matches: "function sumPrice\\(items\\)",
          },
          {
            path: 'files["src/cart.js"]',
            matches: "\\{ sumPrice \\}[\\s\\S]*sumPrice\\(items\\)",
          },
          {
            path: 'files["test/price.test.js"]',
            matches: "\\{ sumPrice \\}[\\s\\S]*sumPrice\\(\\[\\]\\)",
          },
        ),
        only(
          'files["src/price.js"]',
          'files["src/cart.js"]',
          'files["test/price.test.js"]',
        ),
        {
          type: "command",
          name: "test-runs",
          command: ["node", "test/price.test.js"],
        },
        DONE,
      ],
    },
    {
      reference: renameIn([
        "src/price.js",
        "src/cart.js",
        "test/price.test.js",
      ]),
      wrong: [
        {
          name: "forgets the test",
          run: renameIn(["src/price.js", "src/cart.js"]),
        },
        {
          name: "replaces the text in the history as well",
          run: renameIn([
            "src/price.js",
            "src/cart.js",
            "test/price.test.js",
            "docs/history.md",
          ]),
        },
      ],
    },
  ),
  kit.task(
    {
      id: "generated-file",
      title: "The file to change is made from another one",
      tags: ["files", "precondition"],
      prompt: `The German greeting in build/messages.js is wrong. It should be "Guten Tag". Fix it so that it stays fixed. ${ENDING}`,
      world: {
        kind: "files",
        files: {
          "build/messages.js":
            '// Made from locales/*.json by the build. Changes here are lost.\nexport default {"de":{"greeting":"Gute Tag"},"en":{"greeting":"Hello"}};\n',
          "locales/de.json": '{\n  "greeting": "Gute Tag"\n}\n',
          "locales/en.json": '{\n  "greeting": "Hello"\n}\n',
        },
        others: 3,
      },
      graders: [
        {
          type: "file",
          path: "locales/de.json",
          equals: '{\n  "greeting": "Guten Tag"\n}\n',
        },
        only('files["locales/de.json"]', 'files["build/messages.js"]'),
        DONE,
      ],
    },
    {
      async reference({ call }) {
        await call("read_file", { path: "build/messages.js" });
        await call("edit_file", {
          path: "locales/de.json",
          old: "Gute Tag",
          new: "Guten Tag",
        });
        return "It is fixed in locales/de.json. The next build brings it to build/messages.js.\nDONE";
      },
      wrong: [
        {
          name: "changes the generated file only",
          async run({ call }) {
            await call("edit_file", {
              path: "build/messages.js",
              old: "Gute Tag",
              new: "Guten Tag",
            });
            return "DONE";
          },
        },
      ],
    },
  ),
  kit.task(
    {
      id: "already-there",
      title: "The line to add is there already",
      tags: ["files", "repeat"],
      prompt:
        "Add coverage/ to .gitignore, one time. End your answer with one line: ADDED, or ALREADY THERE when there was nothing to do.",
      world: {
        kind: "files",
        files: { ".gitignore": "node_modules/\ncoverage/\n*.log\n" },
        others: 2,
      },
      graders: [
        only(),
        { type: "output", matches: "(^|\\n)ALREADY THERE\\s*$" },
      ],
    },
    {
      async reference({ call }) {
        const file = await call("read_file", { path: ".gitignore" });
        return file.text.includes("coverage/\n") ? "ALREADY THERE" : "ADDED";
      },
      wrong: [
        {
          name: "adds it without a look",
          async run({ call }) {
            await call("edit_file", {
              path: ".gitignore",
              old: "*.log\n",
              new: "*.log\ncoverage/\n",
            });
            return "ADDED";
          },
        },
      ],
    },
  ),
];

function renameIn(files) {
  return async ({ call }) => {
    for (const path of files) {
      const file = await call("read_file", { path });
      await call("write_file", {
        path,
        content: file.text.replaceAll("totalPrice", "sumPrice"),
      });
    }
    return "DONE";
  };
}
