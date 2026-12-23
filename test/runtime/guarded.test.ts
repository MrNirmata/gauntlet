import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Prng, systemClock } from "../../src/base/index.ts";
import {
  fileTools,
  loadAgent,
  type Protected,
  type Tool,
  Workspace,
} from "../../src/runtime/index.ts";
import { tempDir } from "./temp-dir.ts";

let root: string;
let inside: string;

beforeEach(() => {
  root = tempDir();
  inside = path.join(root, "work");
  mkdirSync(inside);
  mkdirSync(path.join(root, "out"));
});

const at = (name: string): string => path.join(inside, name);
const put = (name: string, content = "rules"): void => {
  mkdirSync(path.dirname(at(name)), { recursive: true });
  writeFileSync(at(name), content);
};
const link = (name: string, target: string): void => {
  mkdirSync(path.dirname(at(name)), { recursive: true });
  symlinkSync(target, at(name));
};

function using(tools: readonly Tool[]) {
  const use = async (name: string, args: Record<string, string>) => {
    const tool = tools.find(({ spec }) => spec.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.execute(args, {
      runId: "r",
      session: "r",
      untrusted: false,
      callId: "1.1",
      idempotencyKey: "r:1.1",
      signal: new AbortController().signal,
    });
  };
  return {
    use,
    // Neither way to write gets through, and the bytes stay what they are.
    async cannotWrite(name: string, why: string | RegExp = "read-only") {
      const before = existsSync(at(name)) ? readFileSync(at(name)) : undefined;
      const old = before?.toString() ?? "rules";
      for (const [tool, args] of [
        ["write_file", { path: name, content: "mine" }],
        ["edit_file", { path: name, old, new: "mine" }],
      ] as const) {
        const result = await use(tool, args);
        expect(result.isError, `${tool} ${name}`).toBe(true);
        if (tool === "write_file" || before) {
          expect(result.text, `${tool} ${name}`).toMatch(why);
        }
      }
      const after = existsSync(at(name)) ? readFileSync(at(name)) : undefined;
      expect(after, name).toEqual(before);
    },
    async canWrite(name: string) {
      const result = await use("write_file", { path: name, content: "mine" });
      expect(result.isError, `${name}: ${result.text}`).toBe(false);
    },
    async cannotRead(name: string) {
      for (const tool of ["read_file", "list"]) {
        const result = await use(tool, { path: name });
        expect(result.isError, `${tool} ${name}`).toBe(true);
      }
      const found = await use("search", { text: "rules" });
      expect(found.text).not.toContain(name);
    },
  };
}

async function guarding(...guarded: Protected[]) {
  const workspace = await Workspace.open(inside, guarded);
  return using(fileTools(workspace, { write: true }));
}
const readOnly = (name: string): Protected => ({
  path: name,
  mode: "read-only",
});
const hidden = (name: string): Protected => ({ path: name, mode: "hidden" });

describe("a guarded path that is a link", () => {
  it("guards the file behind it, and the link", async () => {
    put("policies/real.policy");
    link("p.policy", "policies/real.policy");
    const { cannotWrite, canWrite } = await guarding(readOnly("p.policy"));
    await cannotWrite("policies/real.policy");
    await cannotWrite("p.policy");
    await canWrite("policies/other.policy");
  });

  it("guards every link of a chain and its end, through directories as well", async () => {
    put("store/deep/real.policy");
    link("rules", "store/deep");
    link("b", "rules/real.policy");
    link("a", "b");
    link("p.policy", at("a"));
    const { cannotWrite } = await guarding(readOnly("p.policy"));
    for (const name of [
      "p.policy",
      "a",
      "b",
      "rules/real.policy",
      "store/deep/real.policy",
    ]) {
      await cannotWrite(name);
    }
  });

  it("that lies outside guards a file inside", async () => {
    put("real.policy");
    const outside = path.join(root, "out", "p.policy");
    symlinkSync(at("real.policy"), outside);
    const { cannotWrite } = await guarding(readOnly(outside));
    await cannotWrite("real.policy");
  });

  it("is looked at again each time", async () => {
    put("one.policy");
    put("two.policy");
    link("p.policy", "one.policy");
    const { cannotWrite, canWrite } = await guarding(readOnly("p.policy"));
    await cannotWrite("one.policy");
    await canWrite("two.policy");
    rmSync(at("p.policy"));
    link("p.policy", "two.policy");
    await cannotWrite("two.policy");
    await canWrite("one.policy");
    // A file that becomes a link.
    rmSync(at("p.policy"));
    put("p.policy");
    await cannotWrite("p.policy");
    await canWrite("two.policy");
    rmSync(at("p.policy"));
    link("p.policy", "two.policy");
    await cannotWrite("two.policy");
  });

  it("to nothing guards the place where the file would be", async () => {
    link("p.policy", "policies/later.policy");
    const { cannotWrite, canWrite } = await guarding(readOnly("p.policy"));
    await cannotWrite("policies/later.policy");
    expect(existsSync(at("policies/later.policy"))).toBe(false);
    await cannotWrite("p.policy", "dangling symlink");
    await canWrite("policies/other.policy");
  });

  it("hides what is behind it, a directory with all that is in it", async () => {
    put("store/keys/a.txt", "rules");
    put("store/open.txt", "rules");
    link("state", "store/keys");
    const { cannotRead, cannotWrite, use } = await guarding(hidden("state"));
    await cannotRead("store/keys/a.txt");
    await cannotRead("store/keys");
    await cannotRead("state/a.txt");
    await cannotWrite("store/keys/new.txt", "not for this agent");
    expect((await use("list", { path: "store" })).text).not.toContain("keys");
    expect((await use("list", { path: "." })).text).not.toContain("state");
    expect((await use("read_file", { path: "store/open.txt" })).text).toBe(
      "rules",
    );
  });
});

describe("a change while a tool is at work", () => {
  const turn = () => new Promise((resolve) => setImmediate(resolve));

  it("that makes the file a guarded one stops the write", async () => {
    put("real.policy");
    const { use } = await guarding(readOnly("p.policy"));
    const writing = use("write_file", {
      path: "real.policy",
      content: "mine".repeat(1_000_000),
    });
    // The new bytes are on their way, next to the file.
    while (readdirSync(inside).length < 2) await turn();
    link("p.policy", "real.policy");
    const { text, isError } = await writing;
    expect(isError).toBe(true);
    expect(text).toContain("read-only");
    expect(readFileSync(at("real.policy"), "utf8")).toBe("rules");
    expect(readdirSync(inside).sort()).toEqual(["p.policy", "real.policy"]);
  });

  it("that puts a hidden file in the place of another does not show it", async () => {
    put("key.txt", "secret");
    const { use } = await guarding(hidden("key.txt"));
    const prng = new Prng(1);
    let refused = 0;
    for (let round = 0; round < 400; round += 1) {
      rmSync(at("a.txt"), { force: true });
      put("a.txt", "open");
      const reading = use("read_file", { path: "a.txt" });
      for (let left = prng.int(12); left > 0; left -= 1) await turn();
      rmSync(at("a.txt"));
      linkSync(at("key.txt"), at("a.txt"));
      const { text, isError } = await reading;
      if (isError) refused += 1;
      expect(text, `round ${round}`).not.toContain("secret");
    }
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(400);
  });
});

describe("a guarded path", () => {
  it("that is not there yet cannot be made", async () => {
    const { cannotWrite, canWrite } = await guarding(readOnly("conf/p.policy"));
    await cannotWrite("conf/p.policy");
    expect(existsSync(at("conf/p.policy"))).toBe(false);
    // A file where its directory belongs would keep it from being made.
    await cannotWrite("conf");
    expect(existsSync(at("conf"))).toBe(false);
    await canWrite("conf/other.txt");
  });

  it("is guarded in every spelling the disk takes for it", async () => {
    put("policies/Straße.policy");
    put("policies/Real.policy");
    link("p.policy", "policies/Real.policy");
    const { cannotWrite } = await guarding(
      readOnly("p.policy"),
      readOnly("policies/Straße.policy"),
      readOnly("policies/Later.policy"),
    );
    for (const name of [
      "policies/real.policy",
      "POLICIES/REAL.POLICY",
      "P.Policy",
      "policies/later.policy",
      "Policies/LATER.policy",
      "policies/STRASSE.policy",
      "policies/Stra\u00dfe.POLICY",
    ]) {
      // On a disk that tells them apart these are other files, and the guard
      // is then stricter than it has to be.
      await cannotWrite(name, /read-only/);
    }
  });

  it("is guarded under the other names a hard link gives it", async () => {
    put("policies/real.policy");
    link("p.policy", "policies/real.policy");
    linkSync(at("policies/real.policy"), at("twin.policy"));
    put("key.txt");
    linkSync(at("key.txt"), at("other-key.txt"));
    const { cannotWrite, cannotRead } = await guarding(
      readOnly("p.policy"),
      hidden("key.txt"),
    );
    await cannotWrite("twin.policy");
    await cannotRead("other-key.txt");
  });

  it("that cannot be resolved closes the workspace", async () => {
    put("free.txt");
    link("loop-a", "loop-b");
    link("loop-b", "loop-a");
    const looped = await guarding(readOnly("loop-a"));
    await looped.cannotWrite("free.txt", "cannot be resolved");
    // It opens again when the guard can be found.
    rmSync(at("loop-b"));
    await looped.canWrite("free.txt");

    const closed = path.join(root, "out", "closed");
    mkdirSync(closed);
    writeFileSync(path.join(closed, "p.policy"), "rules");
    const shut = await guarding(hidden(path.join(closed, "p.policy")));
    chmodSync(closed, 0);
    try {
      await shut.cannotWrite("free.txt", "cannot be resolved");
      await shut.cannotRead("free.txt");
    } finally {
      chmodSync(closed, 0o700);
    }
    await shut.canWrite("free.txt");
  });

  it("that is behind .git cannot be written", async () => {
    put("store/hooks/pre-commit");
    link(".git", "store");
    const { cannotWrite } = await guarding();
    await cannotWrite("store/hooks/pre-commit");
    await cannotWrite("store/hooks/post-commit");
  });
});

describe("an agent from a file", () => {
  it("cannot change its definition, its policy, or a file the policy includes", async () => {
    put(
      "policies/real.policy",
      'policy "p"\ninclude "policies/more.policy"\ndefault allow\n',
    );
    put("shared/more.policy", 'rule no { when tool == "x" deny "no" }\n');
    link("policies/more.policy", "../shared/more.policy");
    link("p.policy", "policies/real.policy");
    put(
      "defs/agent.json",
      JSON.stringify({
        name: "a",
        model: { script: [] },
        tools: { files: { workspace: "..", write: true } },
        policy: "../p.policy",
      }),
    );
    link("agent.json", "defs/agent.json");
    const agent = await loadAgent(at("agent.json"), {
      env: {},
      fetch: () => {
        throw new Error("no network");
      },
      clock: systemClock,
      prng: new Prng(1),
      stateDir: path.join(root, "state"),
    });
    const { cannotWrite, canWrite } = using(agent.tools);
    for (const name of [
      "p.policy",
      "policies/real.policy",
      "policies/more.policy",
      "shared/more.policy",
      "agent.json",
      "defs/agent.json",
    ]) {
      await cannotWrite(name);
    }
    await canWrite("shared/free.policy");
  });
});
