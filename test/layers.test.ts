import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GROUPS } from "../src/commands.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "src");

// A module imports from the layers under it, and never from its own layer or
// one above. So risk cannot come to depend on the strategy it has to stop,
// and the journal does not know who writes to it.
const LAYERS: readonly (readonly string[])[] = [
  ["base"],
  ["stats", "journal", "market", "policy", "models", "adapters", "scenarios"],
  ["venue", "scan"],
  ["runtime"],
  // It can hand its tools to an agent, in the form the runtime takes them.
  ["guard"],
  ["risk", "evals", "research"],
  ["desk"],
  ["console"],
];
// Files next to the modules that any of them may use. They import nothing
// from a module but base.
const SHARED = [
  "text.ts",
  "cleanup.ts",
  "descendants.ts",
  "output.ts",
  "sandbox.ts",
  "structured.ts",
  "types.ts",
];

const layerOf = (module: string): number =>
  LAYERS.findIndex((layer) => layer.includes(module));

function sources(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => path.join(dir, name));
}

// Relative imports, static, dynamic, and for types only.
function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g)].map(
    (match) => path.resolve(path.dirname(file), match[1] as string),
  );
}

const moduleOf = (file: string): string =>
  path.relative(SRC, file).split(path.sep)[0] as string;

const modules = readdirSync(SRC, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

describe("the layers", () => {
  it("have a place for every module", () => {
    expect(modules.filter((name) => layerOf(name) === -1)).toEqual([]);
  });

  it.each(modules)("%s imports only from below", (module) => {
    const wrong: string[] = [];
    for (const file of sources(path.join(SRC, module))) {
      for (const target of importsOf(file)) {
        const to = moduleOf(target);
        if (to === module) continue;
        const allowed = to.endsWith(".ts")
          ? SHARED.includes(to)
          : layerOf(to) !== -1 && layerOf(to) < layerOf(module);
        if (!allowed) {
          wrong.push(
            `${path.relative(ROOT, file)} -> ${path.relative(ROOT, target)}`,
          );
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("keep the shared files at the bottom", () => {
    const wrong = SHARED.flatMap((name) =>
      importsOf(path.join(SRC, name))
        .map(moduleOf)
        .filter((to) => to !== "base" && !SHARED.includes(to))
        .map((to) => `${name} -> ${to}`),
    );
    expect(wrong).toEqual([]);
  });
});

// What waits for a real process, whatever a test says the time is. The harness
// (adapters, scan, and the files next to the modules) is all of that kind.
const REAL_TIME = [
  // Runs in a browser, and is the one place that hands the real clock to the
  // rest of the page.
  "src/console/page/app.ts",
  "src/runtime/tools/command.ts",
];
const HARNESS = ["adapters", "scan", "scenarios"];
// A socket has a setTimeout of its own, so one that is called on something is
// not the timer, unless it is called on the global object.
const REAL =
  /\b(?:Date\.now|Math\.random)\(|(?:(?<!\.)\b|\b(?:globalThis|window)\.)(?:setTimeout|setInterval)\(|new Date\(\)/;

describe("time and chance", () => {
  it("are passed in", () => {
    const wrong = modules
      .filter((name) => name !== "base" && !HARNESS.includes(name))
      .flatMap((name) => sources(path.join(SRC, name)))
      .filter((file) => REAL.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(ROOT, file));
    expect(wrong).toEqual(REAL_TIME);
  });
});

describe("the package", () => {
  const manifest = JSON.parse(
    readFileSync(path.join(ROOT, "package.json"), "utf8"),
  );

  it("needs nothing at run time", () => {
    expect(manifest.dependencies ?? {}).toEqual({});
    const outside = sources(SRC).flatMap((file) =>
      [
        ...readFileSync(file, "utf8").matchAll(
          /^(?:import|export)\s[^"]*?from\s+"([^".][^"]*)"/gm,
        ),
      ]
        .map((match) => match[1] as string)
        .filter((name) => !name.startsWith("node:"))
        .map((name) => `${path.relative(ROOT, file)} -> ${name}`),
    );
    expect(outside).toEqual([]);
  });

  it("exports every module that has commands, and only files that exist", () => {
    for (const [name, target] of Object.entries<{ import: string }>(
      manifest.exports,
    )) {
      const source = target.import
        .replace("./dist/", "src/")
        .replace(/\.js$/, ".ts");
      expect(existsSync(path.join(ROOT, source)), name).toBe(true);
    }
    for (const { module } of Object.values(GROUPS)) {
      expect(Object.keys(manifest.exports)).toContain(`./${module}`);
    }
  });
});
