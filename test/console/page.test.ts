import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { equityChart, ticks } from "../../src/console/page/chart.ts";
import { Mount, visible } from "../../src/console/page/dom.ts";
import {
  amount,
  cents,
  count,
  lasting,
  timeText,
  word,
} from "../../src/console/page/format.ts";
import {
  type Child,
  type Element,
  h,
  on,
  textOf,
} from "../../src/console/page/tree.ts";
import { FakeElement, fakeDocument } from "./browser.ts";

const mounted = () => {
  const root = new FakeElement("div");
  return { root, mount: new Mount(fakeDocument, root) };
};

// What a browser would show, with everything that counts.
function drawn(node: FakeElement): string {
  const attributes = [...node.attributes]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, value]) => ` ${name}=${JSON.stringify(value)}`)
    .join("");
  const inside = node.children
    .map((child) =>
      child instanceof FakeElement
        ? drawn(child)
        : JSON.stringify(child.textContent),
    )
    .join("");
  return `<${node.tag}${attributes}>${inside}</${node.tag}>`;
}

function anyTree(prng: Prng, depth: number): Child[] {
  const keys = new Set<string>();
  return Array.from({ length: prng.int(6) }, (): Child => {
    if (depth === 0 || prng.chance(0.3)) return `t${prng.int(5)}`;
    const key = prng.chance(0.6) ? `k${prng.int(8)}` : undefined;
    const isTaken = key === undefined || keys.has(key);
    if (key !== undefined) keys.add(key);
    const element = h(
      ["div", "p", "span"][prng.int(3)] ?? "div",
      {
        ...(isTaken ? {} : { key }),
        class: prng.chance(0.5) ? `c${prng.int(3)}` : undefined,
        title: prng.chance(0.3) ? `t${prng.int(3)}` : undefined,
      },
      anyTree(prng, depth - 1),
    );
    return prng.chance(0.2) ? on(element, "click", () => {}) : element;
  });
}

describe("a change of the page", () => {
  it("ends in what a new page would have", () => {
    for (let seed = 1; seed <= 150; seed += 1) {
      const prng = new Prng(seed);
      const { root, mount } = mounted();
      for (let round = 0; round < 6; round += 1) {
        const tree = anyTree(prng, 3);
        mount.render(tree);
        const fresh = mounted();
        fresh.mount.render(tree);
        expect(drawn(root), `seed ${seed}`).toBe(drawn(fresh.root));
      }
    }
  });

  it("leaves the field that somebody writes in where it is", () => {
    const { root, mount } = mounted();
    const field = h("input", { key: "field", id: "f" });
    const row = (key: string) => h("p", { key }, key);
    mount.render([row("a"), row("b"), field, row("c")]);
    const input = [...root.all()].find(({ tag }) => tag === "input");
    mount.render([row("new"), row("b"), field]);
    mount.render([field, row("c"), row("d")]);
    expect([...root.all()].find(({ tag }) => tag === "input")).toBe(input);
    expect(input?.moves).toBe(1);
  });

  it("calls the handler of the last drawing, once", () => {
    const { root, mount } = mounted();
    const heard: string[] = [];
    const button = (word: string) =>
      on(h("button", { key: "b" }, "x"), "click", () => heard.push(word));
    mount.render([button("first")]);
    mount.render([button("second")]);
    [...root.all()].find(({ tag }) => tag === "button")?.fire("click");
    expect(heard).toEqual(["second"]);
  });
});

describe("a tree", () => {
  it.each([
    ["an element that is not on the list", h("img")],
    ["a script", h("script", {}, "alert(1)")],
    ["a frame", h("iframe")],
    ["an attribute that runs", h("p", { onclick: "alert(1)" })],
    ["a source", h("p", { src: "https://example.com" })],
    ["a style", h("p", { style: "color:red" })],
    ["a link with a script", h("a", { href: "javascript:alert(1)" })],
    ["a link to another host", h("a", { href: "https://example.com" })],
    ["a link without a scheme", h("a", { href: "//example.com" })],
  ])("cannot hold %s", (_, tree: Element) => {
    expect(() => mounted().mount.render([tree])).toThrow();
  });

  it("shows characters that hide or move text as their numbers", () => {
    expect(visible("a\u202eb\u200bc\u0000d\u00a0e\u3164f\u{e0041}g")).toBe(
      "a\\u202eb\\u200bc\\u0000d\\u00a0e\\u3164f\\u{e0041}g",
    );
    expect(visible("two\nlines\tand ünïcode 日本 é")).toBe(
      "two\nlines\tand ünïcode 日本 é",
    );
  });
});

describe("a number", () => {
  it("is written for a person without being changed", () => {
    expect(count(1234567)).toBe("1,234,567");
    expect(amount("-1234567.000012345")).toBe("-1,234,567.000012345");
    expect(amount("0.00000001")).toBe("0.00000001");
    expect(amount("NaN")).toBe("NaN");
    expect(cents("1999.995")).toBe(amount((1999.995).toFixed(2)));
    expect(lasting(999)).toBe("999 ms");
    expect(lasting(61_000)).toBe("1 min 1 s");
    expect(timeText(Date.UTC(2026, 0, 5, 9, 3, 7))).toBe("2026-01-05 09:03:07");
    expect(timeText(Number.NaN)).toBe("no time");
  });
});

describe("a chart", () => {
  it("has round ticks inside its range", () => {
    expect(ticks(0, 10, 5)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(ticks(99_123, 100_544, 4)).toEqual([99_500, 100_000, 100_500]);
    expect(ticks(5, 5, 4)).toEqual([5]);
    const prng = new Prng(1);
    for (let round = 0; round < 500; round += 1) {
      const low = prng.between(-1e6, 1e6);
      const high = low + 10 ** prng.between(-6, 6);
      const found = ticks(low, high, 4);
      expect(found.length).toBeLessThanOrEqual(6);
      for (const tick of found) {
        expect(tick).toBeGreaterThanOrEqual(low - 1e-6);
        expect(tick).toBeLessThanOrEqual(high + 1e-6);
      }
    }
  });

  it("says in words what it draws, and keeps each point inside", () => {
    const equities = [100, 120, 90, 110];
    let peak = 0;
    const points = equities.map((equity, index) => {
      peak = Math.max(peak, equity);
      return { t: index * 60_000, equity, drawdown: 1 - equity / peak };
    });
    const { root, mount } = mounted();
    mount.render([h("div", {}, equityChart(points, 0.3))]);
    const text = root.textContent;
    expect(text).toContain(
      "Equity from 100.00 at 1970-01-01 00:00:00 to 110.00",
    );
    expect(text).toContain("Lowest 90.00, highest 120.00");
    expect(text).toContain("The largest drawdown is 25.00%");
    expect(text).toContain("limit 30.0%");
    const [curve, fall] = [...root.all()]
      .filter(({ tag }) => tag === "polyline")
      .map((line) =>
        (line.attributes.get("points") ?? "")
          .split(" ")
          .map((pair) => pair.split(",").map(Number)),
      );
    expect(curve).toHaveLength(4);
    // The highest equity is the highest point, and down on the screen is more.
    const heights = curve?.map(([, y]) => y ?? 0) ?? [];
    expect(heights.indexOf(Math.min(...heights))).toBe(1);
    expect(heights.indexOf(Math.max(...heights))).toBe(2);
    const falls = fall?.map(([, y]) => y ?? 0) ?? [];
    expect(falls.indexOf(Math.max(...falls))).toBe(2);
    const [, , width = 0, height = 0] = (
      [...root.all()]
        .find(({ tag }) => tag === "svg")
        ?.attributes.get("viewBox") ?? ""
    )
      .split(" ")
      .map(Number);
    for (const [x = -1, y = -1] of [...(curve ?? []), ...(fall ?? [])]) {
      expect(x >= 0 && x <= width && y >= 0 && y <= height).toBe(true);
    }
  });

  it("is a sentence when there is nothing to draw", () => {
    expect(textOf(equityChart([], undefined))).toBe(
      "No equity is recorded yet.",
    );
  });
});

describe("a name in a command to copy", () => {
  it.each([
    "main",
    "/home/ann/my journals/desk",
    "x; touch owned",
    "$(touch owned)",
    "`touch owned`",
    "it's; touch owned",
    "a\\' ; touch owned",
    "é & touch owned",
  ])("is one word to a shell: %s", (name) => {
    const args = ["-c", `printf '[%s]' ${word(name, "name")}`];
    expect(execFileSync("/bin/sh", args, { encoding: "utf8" })).toBe(
      `[${name}]`,
    );
  });

  it.each(["", "--by", "a\nb", "a\u202eb", "a\u001b[2J", "a\u2028b"])(
    "is left out when a person cannot see it for what it is: %j",
    (name) => expect(word(name, "name")).toBe("<name>"),
  );
});
