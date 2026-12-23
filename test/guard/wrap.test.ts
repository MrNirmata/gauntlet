import { describe, expect, test } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { diffText, unwrapConfig, wrapConfig } from "../../src/guard/wrap.ts";

const options = { launcher: ["npx", "-y", "gauntlet"] };

const CONFIG = {
  theme: "dark",
  mcpServers: {
    files: {
      command: "node",
      args: ["server.js", "--root", "."],
      env: { KEY: "k1" },
    },
    "My Server!": {
      command: "uvx",
      args: ["guard", "--", "x"],
      disabled: true,
    },
    web: {
      type: "http",
      url: "https://a.test/mcp",
      headers: { Authorization: "Bearer hush" },
    },
    old: { type: "sse", url: "https://a.test/sse" },
    odd: { note: "nothing to run" },
  },
};
const TEXT = `${JSON.stringify(CONFIG, null, 4)}\n`;

describe("wrapping the configuration of a client", () => {
  test("puts the gateway before each server and leaves the rest alone", () => {
    const { text, changed, kept } = wrapConfig(TEXT, {
      ...options,
      policy: "/p.policy",
    });
    const { mcpServers, theme } = JSON.parse(text);
    expect(theme).toBe("dark");
    expect(changed).toEqual(["files", "My Server!", "web"]);
    expect(kept.map((item) => item.name)).toEqual(["old", "odd"]);
    expect(mcpServers.files).toEqual({
      command: "npx",
      args: [
        ...["-y", "gauntlet", "guard", "--name", "files"],
        ...["--policy", "/p.policy", "--pass-env", "KEY"],
        ...["--", "node", "server.js", "--root", "."],
      ],
      env: { KEY: "k1" },
    });
    expect(mcpServers["My Server!"].args).toContain("My-Server");
    // A command line can be read by every user of the machine.
    expect(JSON.stringify(mcpServers.web.args)).not.toContain("hush");
    expect(mcpServers.web.env).toEqual({
      GAUNTLET_HEADER_1: "Bearer hush",
    });
    expect(text).toMatch(/^\{\n {4}"theme"/);
  });

  test("is undone by unwrapping, to the byte", () => {
    expect(unwrapConfig(wrapConfig(TEXT, options).text).text).toBe(TEXT);
  });

  test("done twice is the same as done once", () => {
    const once = wrapConfig(TEXT, options);
    const twice = wrapConfig(once.text, options);
    expect(twice.text).toBe(once.text);
    expect(twice.changed).toEqual([]);
  });

  test("comes back whatever the arguments are", () => {
    const words = [
      "--",
      "guard",
      "--name",
      "a b",
      '"',
      "$(x)",
      "",
      "é",
      "--url",
    ];
    for (let seed = 0; seed < 300; seed += 1) {
      const prng = new Prng(seed);
      const some = (): string[] =>
        Array.from(
          { length: prng.int(5) },
          () => words[prng.int(words.length)] ?? "",
        );
      const mcpServers = {
        [`s${prng.int(3)} ${some().join("")}`]: prng.chance(0.7)
          ? {
              command: `c${some().join("")}`,
              ...(prng.chance(0.8) ? { args: some() } : {}),
            }
          : {
              url: "http://a.test/",
              headers: { "X=Y": some().join("="), Z: "" },
            },
      };
      const text = JSON.stringify({ mcpServers }, null, 2);
      const back = unwrapConfig(wrapConfig(text, options).text);
      expect(back.text, `seed ${seed}`).toBe(text);
    }
  });

  test("refuses a file it would lose something of", () => {
    for (const text of [
      '{ // mine\n "mcpServers": {} }',
      '{"a":1,"a":2}',
      "[]",
    ]) {
      expect(() => wrapConfig(text, options)).toThrow(
        /invalid|plain JSON|no mcpServers/,
      );
    }
  });

  test("shows a diff without the values of keys", () => {
    const lines = diffText(TEXT, wrapConfig(TEXT, options).text);
    const shown = lines.join("\n");
    expect(shown).toContain('-       "command": "node"');
    expect(shown).toContain('+       "command": "npx"');
    expect(shown).not.toMatch(/hush|k1/);
  });
});
