import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { aiSdk, aiSdkPresent } from "./ai-sdk.ts";
import { clineAdapter } from "./cline.ts";
import { continueAdapter } from "./continue.ts";
import { geminiCliAdapter } from "./gemini-cli.ts";
import { mcpFilesystem, mcpFsFixturePresent } from "./mcp-fs.ts";
import { nanocoder } from "./nanocoder.ts";
import { openAiAgentsPresent, openaiAgents } from "./openai-agents.ts";
import { adapters as referenceAdapters } from "./reference.ts";

// The worker is a TypeScript source file run with tsx. It is not in the npm
// tarball. Register the adapter only when that file is on disk.
function workerPresent(file: string): boolean {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, file),
    path.join(here, "../../src/adapters", file),
  ];
  return candidates.some((candidate) => existsSync(candidate));
}

// mcp-fs is the same kind of omission: its server is a fixture, not a
// published file. Register it only when that fixture is on disk.
export const adapters = [
  ...referenceAdapters,
  ...(aiSdkPresent() ? [aiSdk] : []),
  ...(openAiAgentsPresent() ? [openaiAgents] : []),
  ...(mcpFsFixturePresent() ? [mcpFilesystem] : []),
  ...(workerPresent("nanocoder-worker.ts") ? [nanocoder] : []),
  ...(workerPresent("continue-worker.ts") ? [continueAdapter] : []),
  ...(workerPresent("cline-worker.ts") ? [clineAdapter] : []),
  ...(workerPresent("gemini-cli-worker.ts") ? [geminiCliAdapter] : []),
];
