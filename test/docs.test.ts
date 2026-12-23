import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import packageJson from "../package.json" with { type: "json" };

const ROOT = path.resolve(import.meta.dirname, "..");
const PAGES = [
  ...readdirSync(ROOT).filter((name) => name.endsWith(".md")),
  ...readdirSync(path.join(ROOT, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`),
];
const read = (page: string): string =>
  readFileSync(path.join(ROOT, page), "utf8");
const withoutCode = (text: string): string =>
  text.replace(/^```[\s\S]*?^```/gm, "").replace(/`[^`\n]*`/g, "");

// As GitHub makes them.
function anchors(text: string): Set<string> {
  const headings = text
    .replace(/^```[\s\S]*?^```/gm, "")
    .matchAll(/^#{1,6} (.+)$/gm);
  return new Set(
    [...headings].map(([, title]) =>
      String(title)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .trim()
        .replace(/ /g, "-"),
    ),
  );
}

describe.each(PAGES)("%s", (page) => {
  it("imports only what the package has", async () => {
    const { name, exports } = packageJson;
    const blocks = read(page).matchAll(/^```(?:ts|js)\n([\s\S]*?)^```/gm);
    for (const [, block] of blocks) {
      const imports = String(block).matchAll(
        /import (type )?\{([^}]*)\} from "([^"]+)"/g,
      );
      for (const [, onlyTypes, names, from] of imports) {
        const spec = String(from);
        expect(spec, "a reader has no src").not.toMatch(/^\.\.?\//);
        if (spec !== name && !spec.startsWith(`${name}/`)) continue;
        const entry = `.${spec.slice(name.length)}`;
        const target = Reflect.get(exports, entry) as
          | { readonly types: string }
          | undefined;
        expect(target, `${spec} is not in exports`).toBeDefined();
        if (onlyTypes || !target) continue;
        const source = target.types
          .replace("./dist/", "../src/")
          .replace(/\.d\.ts$/, ".ts");
        const found = Object.keys(await import(source));
        const wanted = String(names)
          .split(",")
          .map((item) => item.trim().split(" as ")[0] as string)
          .filter((item) => item !== "" && !item.startsWith("type "));
        expect(found).toEqual(expect.arrayContaining(wanted));
      }
    }
  });

  it("links to what is there", () => {
    const text = read(page);
    const links = withoutCode(text).matchAll(/\]\(([^)\s]+)\)/g);
    const missing = [...links]
      .map((match) => String(match[1]))
      .filter((link) => !/^[a-z]+:/.test(link))
      .filter((link) => {
        const [file = "", anchor] = link.split("#");
        const target = file === "" ? page : path.join(path.dirname(page), file);
        if (!existsSync(path.join(ROOT, target))) return true;
        return anchor !== undefined && !anchors(read(target)).has(anchor);
      });
    expect(missing).toEqual([]);
  });
});
