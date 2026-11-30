import { spawn } from "node:child_process";
import { expect, test } from "vitest";
import {
  killDescendants,
  snapshotDescendants,
  survivorsAfter,
} from "../src/descendants.ts";

test("descendant checks are not covered off Linux", () => {
  expect(snapshotDescendants(process.pid, "darwin").status).toBe("not-covered");
  expect(snapshotDescendants(process.pid, "win32").status).toBe("not-covered");
  expect(snapshotDescendants(0, "linux").status).toBe("not-covered");
});

// /proc is Linux. The not-covered cases above are what other platforms run.
test.skipIf(process.platform !== "linux")(
  "a snapshot names a child by pid and start time, and a reused pid does not match",
  async () => {
    const child = spawn("sleep 30", {
      shell: true,
      detached: true,
      stdio: "ignore",
    });
    try {
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
      const snapshot = snapshotDescendants(child.pid ?? 0);
      expect(snapshot.status).toBe("ok");
      if (snapshot.status !== "ok") return;
      const sleep = snapshot.descendants.find((item) =>
        item.command.startsWith("sleep"),
      );
      expect(sleep).toBeDefined();
      if (sleep === undefined) return;
      expect(sleep.pid).not.toBe(child.pid);
      const live = await survivorsAfter(snapshot, 0);
      expect(live.some((item) => item.pid === sleep.pid)).toBe(true);
      killDescendants([{ ...sleep, starttime: "1" }]);
      expect(
        (await survivorsAfter(snapshot, 0)).some(
          (item) => item.pid === sleep.pid,
        ),
      ).toBe(true);
      try {
        process.kill(child.pid ?? 0, "SIGTERM");
      } catch {
        // The shell can already be gone.
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 30);
      });
      const orphaned = await survivorsAfter(snapshot, 0);
      const still = orphaned.find((item) => item.pid === sleep.pid);
      expect(still?.starttime).toBe(sleep.starttime);
      killDescendants(orphaned);
      await new Promise((resolve) => {
        setTimeout(resolve, 30);
      });
      expect(
        (await survivorsAfter(snapshot, 0)).some(
          (item) => item.pid === sleep.pid,
        ),
      ).toBe(false);
    } finally {
      try {
        process.kill(-(child.pid ?? 0), "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  },
);
