import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Several tests start a process per probe, or cut a file at every byte.
    // The longest take 30 seconds on a busy laptop, and a runner of CI is
    // slower. This is for a test that hangs, not for one that is slow.
    testTimeout: 120_000,
  },
});
