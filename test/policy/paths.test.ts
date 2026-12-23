import path from "node:path";
import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { compilePolicy } from "../../src/policy/engine.ts";
import { pathWithin, readPath } from "../../src/policy/paths.ts";

function within(text: string, root: string, ignoreCase = false) {
  const place = readPath(text);
  const top = readPath(root);
  if (!top.ok) throw new Error(`bad root ${root}`);
  if (!place.ok) return "undecided";
  const answer = pathWithin(place, top, ignoreCase);
  return typeof answer === "boolean" ? answer : "undecided";
}

describe("within", () => {
  it.each([
    ["/srv/work", true],
    ["/srv/work/", true],
    ["/srv/work/a/b.txt", true],
    ["/srv//work/./a", true],
    ["/srv/work/a/../b", true],
    ["/srv/work/...", "undecided"],
    ["/srv/work/..b", true],
    ["/srv/work/100%", true],
    ["/srv/work/a b", true],
    ["/srv/work/notes~", true],
    ["/srv/work/日本", true],
    // Beside the root, not in it.
    ["/srv/workshop/a", false],
    ["/srv/wor", false],
    ["/srv", false],
    ["/", false],
    ["/etc/passwd", false],
    ["/SRV/work/a", false],
    // Lexically out, whatever the parts before the dots are.
    ["/srv/work/..", false],
    ["/srv/work/../work2/x", false],
    ["/srv/work/a/../../../etc/passwd", false],
    ["/srv/work/../work/a", true],
  ])("%s in /srv/work is %s", (text, want) => {
    expect(within(text, "/srv/work")).toBe(want);
  });

  // Each of these is one path for this reader and another for some tool.
  it.each([
    ["an empty path", ""],
    ["a relative path", "a/b"],
    ["a climb above the top", "/../etc/passwd"],
    ["a climb far above the top", "/srv/work/../../../../etc/passwd"],
    ["a NUL", "/srv/work/a\0.txt"],
    ["a line break", "/srv/work/a\nb"],
    ["an escape sequence", "/srv/work/\u001b[2J"],
    ["a backslash climb", "/srv/work/..\\..\\etc\\passwd"],
    ["a drive", "C:/srv/work/a"],
    ["a drive with backslashes", "C:\\srv\\work"],
    ["a network path", "//srv/work/a"],
    ["a long path prefix", "\\\\?\\C:\\srv"],
    ["encoded dots", "/srv/work/%2e%2e/%2e%2e/etc/passwd"],
    ["an encoded slash", "/srv/work/..%2f..%2fetc"],
    ["double encoding", "/srv/work/%252e%252e/etc"],
    ["an encoded NUL", "/srv/work/a%00.png"],
    ["a home directory", "~/a"],
    ["another home directory", "~root/.ssh/id_rsa"],
    ["a file URL", "file:///srv/work/a"],
    ["a space in front", " /srv/work/a"],
    ["a space behind", "/srv/work/a "],
    ["dots and a space", "/srv/work/.. /.. /etc"],
    ["a space and dots", "/srv/work/ ../etc"],
    ["full-width dots", "/srv/work/\uff0e\uff0e/etc"],
    ["a two dot leader", "/srv/work/\u2025/etc"],
    ["a full-width slash", "/srv/work/a\uff0fb"],
    ["a full-width backslash", "/srv/work/a\uff3cb"],
    ["a one dot leader", "/srv/work/\u2024\u2024/etc"],
    ["a zero width space", "/srv/work/.\u200b./etc"],
    ["a soft hyphen", "/srv/work/a\u00adb"],
    ["a right-to-left override", "/srv/work/\u202egnp.exe"],
    ["a byte order mark", "\ufeff/srv/work/a"],
    ["a variation selector", "/srv/work/a\ufe0f"],
    ["a Hangul filler", "/srv/work/\u3164"],
    ["a no-break space", "/srv/work/a\u00a0b"],
    ["half of a surrogate pair", "/srv/work/\ud800"],
  ])("does not decide about %s", (_, text) => {
    expect(within(text, "/srv/work")).toBe("undecided");
  });

  it("fails closed on those, whether the rule allows inside or denies outside", () => {
    const allow = compilePolicy(
      `rule r { when args.path within "/srv/work" allow }`,
    );
    const deny = compilePolicy(
      `rule r { when not args.path within "/srv/work" deny } default allow`,
    );
    const denyRoot = compilePolicy(
      `rule r { when args.path within "/etc" deny } default allow`,
    );
    const evaluate = (policy: typeof allow, text: string) =>
      policy.evaluate({
        server: "s",
        tool: "t",
        toolEffect: "read",
        args: { path: text },
        principal: "p",
        session: "s",
        taint: "trusted",
        now: 0,
        labels: {},
      }).effect;
    for (const text of ["/srv/work/%2e%2e/x", "/x\\..\\etc", "~/x", ""]) {
      expect(evaluate(allow, text)).toBe("deny");
      expect(evaluate(deny, text)).toBe("deny");
      expect(evaluate(denyRoot, text)).toBe("deny");
    }
    expect(evaluate(denyRoot, "/srv/../etc/passwd")).toBe("deny");
    expect(evaluate(denyRoot, "/srv/a")).toBe("allow");
  });

  it("folds case only when asked, past ASCII too", () => {
    expect(within("/Srv/WORK/a", "/srv/work", true)).toBe(true);
    expect(within("/srv/STRASSE", "/srv/strasse", true)).toBe(true);
    expect(within("/srv/ÉCOLE/a", "/srv/école", true)).toBe(true);
    // The Kelvin sign is a k to a file system that folds case.
    expect(within("/srv/wor\u212a/a", "/srv/work", true)).toBe(true);
    // Without folding it is still a K to a file system that normalises.
    expect(within("/srv/WOR\u212a/a", "/srv/WORK")).toBe("undecided");
  });

  it("does not decide between two spellings of one accent", () => {
    expect(within("/srv/cafe\u0301/a", "/srv/caf\u00e9")).toBe("undecided");
    expect(within("/srv/caf\u00e9/a", "/srv/caf\u00e9")).toBe(true);
  });

  it("takes relative paths under a relative root alone", () => {
    expect(within("src/a.ts", ".")).toBe(true);
    expect(within("./src/../a", ".")).toBe(true);
    expect(within("src/a.ts", "src")).toBe(true);
    expect(within("lib/a.ts", "src")).toBe(false);
    expect(within("../a", ".")).toBe("undecided");
    expect(within("/etc/passwd", ".")).toBe("undecided");
    expect(within("a", "/")).toBe("undecided");
  });

  it("agrees with path.relative on paths that hide nothing", () => {
    for (let seed = 0; seed < 5000; seed += 1) {
      const prng = new Prng(seed);
      const make = (most: number): string =>
        `/${Array.from({ length: prng.int(most) }, () =>
          prng.pick(["a", "b", "ab", ".", "..", "", ".a", "c c"]),
        ).join("/")}`;
      const text = make(7);
      const root = make(3);
      const place = readPath(text);
      const top = readPath(root);
      if (!place.ok || !top.ok) continue;
      const relative = path.posix.relative(root, text);
      const inside = relative !== ".." && !relative.startsWith("../");
      expect(pathWithin(place, top, false), `${text} in ${root}`).toBe(inside);
    }
  });
});
