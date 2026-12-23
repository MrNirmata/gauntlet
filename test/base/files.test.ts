import { spawn } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { atomicWriteFile, lockFile } from "../../src/base/index.ts";

// Stands between the module and the disk: it writes down each step, and at a
// chosen one either fails or stops everything that follows, as a crash does.
const disk = vi.hoisted(() => ({
  steps: [] as string[],
  failAt: -1,
  crash: false,
  // Reads of one file are counted. On Linux a process also reads /proc to
  // learn when it started.
  watched: "",
  reads: 0,
  // Runs after that file was read and before the reader sees what it held.
  afterRead: undefined as ((count: number) => Promise<void>) | undefined,
}));

function step(name: string): boolean {
  const index = disk.steps.push(name) - 1;
  if (disk.failAt === -1) return true;
  return disk.crash ? index < disk.failAt : index !== disk.failAt;
}

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const broken = () => new Error("injected");
  const guard =
    <A extends unknown[], R>(name: string, call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      if (!step(name)) throw broken();
      return call(...args);
    };
  return {
    ...real,
    readFile: async (...args: Parameters<typeof real.readFile>) => {
      try {
        return await real.readFile(...args);
      } finally {
        if (args[0] === disk.watched) {
          disk.reads += 1;
          await disk.afterRead?.(disk.reads);
        }
      }
    },
    link: guard("link", real.link),
    rename: guard("rename", real.rename),
    unlink: guard("unlink", real.unlink),
    open: async (...args: Parameters<typeof real.open>) => {
      const kind = args[1] === "r" ? "directory" : "file";
      if (!step(`open ${kind}`)) throw broken();
      const handle = await real.open(...args);
      const wrapped: Pick<
        FileHandle,
        "writeFile" | "chmod" | "sync" | "close"
      > = {
        writeFile: async (data) => {
          if (step("write")) return handle.writeFile(data);
          // Torn: half of it got there.
          const bytes = Buffer.from(data as string);
          await handle.writeFile(bytes.subarray(0, bytes.length >> 1));
          throw broken();
        },
        chmod: guard("chmod", (mode) => handle.chmod(mode)),
        sync: guard(`sync ${kind}`, () => handle.sync()),
        close: async () => {
          const fine = step("close");
          await handle.close();
          if (!fine) throw broken();
        },
      };
      return wrapped;
    },
  };
});

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "gauntlet-files-"));
  Object.assign(disk, { steps: [], failAt: -1, crash: false });
});
afterEach(async () => {
  Object.assign(disk, { failAt: -1, afterRead: undefined });
  await rm(directory, { recursive: true, force: true });
});

const STEPS = [
  "open file",
  "write",
  "chmod",
  "sync file",
  "close",
  "rename",
  "open directory",
  "sync directory",
  "close",
];

describe("atomicWriteFile", () => {
  it("syncs the file before the rename and the directory after it", async () => {
    await atomicWriteFile(path.join(directory, "a"), "new");
    expect(disk.steps).toEqual(STEPS);
  });

  it("holds the old content or the new after a crash at any step", async () => {
    const file = path.join(directory, "a");
    for (let at = 0; at < STEPS.length; at += 1) {
      await writeFile(file, "old content");
      Object.assign(disk, { steps: [], failAt: at, crash: true });
      await expect(atomicWriteFile(file, "new content")).rejects.toThrowError();
      const expected =
        at <= STEPS.indexOf("rename") ? "old content" : "new content";
      expect(await readFile(file, "utf8"), STEPS[at]).toBe(expected);
    }
  });

  it("reports a failed step and leaves no file behind", async () => {
    const file = path.join(directory, "a");
    for (let at = 0; at < STEPS.length; at += 1) {
      await writeFile(file, "old content");
      Object.assign(disk, { steps: [], failAt: at, crash: false });
      await expect(
        atomicWriteFile(file, "new content"),
        STEPS[at],
      ).rejects.toThrowError("injected");
      expect(await readdir(directory), STEPS[at]).toEqual(["a"]);
    }
  });

  it("keeps the permissions of the file it replaces", async () => {
    const file = path.join(directory, "a");
    const mode = async () => (await stat(file)).mode & 0o777;
    await atomicWriteFile(file, "1");
    expect(await mode()).toBe(0o600);
    await atomicWriteFile(file, "2", { mode: 0o664 });
    expect(await mode()).toBe(0o664);
    await atomicWriteFile(file, Uint8Array.of(1, 2));
    expect(await mode()).toBe(0o664);
    expect([...(await readFile(file))]).toEqual([1, 2]);
  });

  it("replaces a symlink and not the file it points to", async () => {
    const target = path.join(directory, "target");
    const link = path.join(directory, "link");
    await writeFile(target, "kept");
    await symlink(target, link);
    await atomicWriteFile(link, "new");
    expect(await readFile(target, "utf8")).toBe("kept");
    expect(await readFile(link, "utf8")).toBe("new");
  });
});

const MODULE = path.resolve(import.meta.dirname, "../../src/base/files.ts");
const CONFLICT = expect.objectContaining({ code: "conflict" });

function node(script: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--no-warnings",
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `import { lockFile } from ${JSON.stringify(MODULE)};
import fs from "node:fs";
const [lock, marker] = process.argv.slice(1);
${script}`,
        ...args,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", reject);
    child.on("close", () => resolve(out));
  });
}

describe("lockFile", () => {
  const lockPath = () => path.join(directory, "lock");
  const plant = async (changes: Record<string, unknown>) => {
    const held = await lockFile(lockPath());
    const owner = JSON.parse(await readFile(lockPath(), "utf8"));
    await held.release();
    await writeFile(lockPath(), JSON.stringify({ ...owner, ...changes }));
  };

  it("is held by one at a time and leaves nothing behind", async () => {
    const lock = await lockFile(lockPath());
    await expect(lockFile(lockPath())).rejects.toThrowError(
      new RegExp(`held by process ${process.pid} on `),
    );
    expect(await readdir(directory)).toEqual(["lock"]);
    await lock.release();
    await lock.release();
    expect(await readdir(directory)).toEqual([]);
    await (await lockFile(lockPath())).release();
  });

  it("takes over from a process that ended without releasing it", async () => {
    await node("await lockFile(lock); process.exit(1);", lockPath());
    expect(await readdir(directory)).toEqual(["lock"]);
    const lock = await lockFile(lockPath());
    expect(JSON.parse(await readFile(lockPath(), "utf8")).pid).toBe(
      process.pid,
    );
    expect(await readdir(directory)).toEqual(["lock"]);
    await lock.release();
  });

  it("is not fooled by a process id that is used again", async () => {
    // This process is alive, and did not start then.
    await plant({ processStart: "Thu Jan  1 00:00:00 1970" });
    await (await lockFile(lockPath())).release();
    expect(await readdir(directory)).toEqual([]);
  });

  it("counts an owner as alive when that cannot be told", async () => {
    for (const changes of [
      { processStart: null },
      { host: "elsewhere", pid: 2 ** 30 },
      { pid: "1" },
      { pid: 0 },
      { pid: -1 },
    ]) {
      await plant(changes);
      await expect(lockFile(lockPath())).rejects.toThrowError(CONFLICT);
      await rm(lockPath());
    }
    await writeFile(lockPath(), "");
    await expect(lockFile(lockPath())).rejects.toThrowError(CONFLICT);
  });

  it("gives a stale lock to one of many who ask at once", async () => {
    for (let round = 0; round < 5; round += 1) {
      await plant({ pid: 2 ** 30 });
      const asked = await Promise.allSettled(
        Array.from({ length: 12 }, () => lockFile(lockPath())),
      );
      const won = asked.filter((item) => item.status === "fulfilled");
      expect(won).toHaveLength(1);
      for (const item of asked) {
        if (item.status === "rejected") {
          expect(item.reason).toMatchObject({ code: "conflict" });
        }
      }
      expect(await readdir(directory)).toEqual(["lock"]);
      await won[0]?.value.release();
    }
  });

  it("leaves a lock alone that appears while it looks at a stale one", async () => {
    await plant({ token: "live" });
    const live = await readFile(lockPath(), "utf8");
    await rm(lockPath());
    for (const before of ["absent", "stale"]) {
      // The first look is without the guard and the second is with it.
      for (const moment of [1, 2]) {
        await plant({ pid: 2 ** 30, token: "stale" });
        Object.assign(disk, {
          watched: lockPath(),
          reads: 0,
          afterRead: async (count: number) => {
            if (before === "absent" && count === moment - 1) {
              await rm(lockPath());
            }
            if (count === moment) await writeFile(lockPath(), live);
          },
        });
        const at = `${before} ${moment}`;
        await expect(lockFile(lockPath()), at).rejects.toThrowError(CONFLICT);
        disk.afterRead = undefined;
        expect(await readFile(lockPath(), "utf8"), at).toBe(live);
        await rm(lockPath());
      }
    }
  });

  it("does not remove a lock that is no longer its own", async () => {
    const lock = await lockFile(lockPath());
    await writeFile(lockPath(), "someone else");
    await lock.release();
    expect(await readFile(lockPath(), "utf8")).toBe("someone else");
  });

  it("keeps processes that crash and compete out of each other's way", async () => {
    // Each round enters by creating a file that must not be there. A process
    // that crashes in its last round removes that file and keeps the lock.
    const script = `
let done = 0;
while (done < 6) {
  let held;
  try { held = await lockFile(lock); } catch (error) {
    if (error.code !== "conflict") throw error;
    continue;
  }
  try { fs.closeSync(fs.openSync(marker, "wx")); } catch { console.log("overlap"); }
  await new Promise((resolve) => setTimeout(resolve, 2));
  fs.rmSync(marker);
  done += 1;
  if (done === 6) { fs.writeSync(1, "done\\n"); process.exit(1); }
  await held.release();
}`;
    const marker = path.join(directory, "marker");
    const outputs = await Promise.all(
      Array.from({ length: 6 }, () => node(script, lockPath(), marker)),
    );
    expect(outputs).toEqual(Array(6).fill("done\n"));
  });
});
