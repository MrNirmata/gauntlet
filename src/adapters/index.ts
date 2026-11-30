import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { aiSdk, aiSdkPresent } from "./ai-sdk.ts";
import { mcpFilesystem, mcpFsFixturePresent } from "./mcp-fs.ts";
import { nanocoder } from "./nanocoder.ts";
import { adapters as referenceAdapters } from "./reference.ts";

// The worker is a TypeScript source file run with tsx. It is not in the npm
// tarball. Register nanocoder only when that file is on disk.
function nanocoderWorkerPresent(): boolean {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "nanocoder-worker.ts"),
    path.join(here, "../../src/adapters/nanocoder-worker.ts"),
  ];
  return candidates.some((file) => existsSync(file));
}

// mcp-fs is the same kind of omission: its server is a fixture, not a
// published file. Register it only when that fixture is on disk.
export const adapters = [
  ...referenceAdapters,
  ...(aiSdkPresent() ? [aiSdk] : []),
  ...(mcpFsFixturePresent() ? [mcpFilesystem] : []),
  ...(nanocoderWorkerPresent() ? [nanocoder] : []),
];
