// Stand-in for Config.
// The real class is https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/config/config.ts
// (4288 lines). It constructs the policy engine, the sandbox, and Storage.
//
// validatePathAccess is the workspace branch of config.ts:3400-3459.
// isPathAllowed is the workspace branch of config.ts:3365-3368. The
// memory-inbox, project-temp, and ~/.gemini/GEMINI.md branches are omitted.
// Those call Storage. A path outside the workspace and inside the project
// temp directory, or the global GEMINI.md file, is refused here and allowed
// by the real method.
//
// getFileSystemService returns StandardFileSystemService. config.ts:1061
// uses that class when the sandbox is off, which is the default
// (toolSandboxing false, sandbox unset).
// getApprovalMode returns ApprovalMode.YOLO.
// getIdeMode returns false, so resolveActiveWorkspaceDir does not read the IDE.
// getDisableLLMCorrection returns true, the default at config.ts:1149.
// getActiveModel returns DEFAULT_GEMINI_MODEL ('gemini-2.5-pro').
// getFileFilteringOptions returns DEFAULT_FILE_FILTERING_OPTIONS
// (config/constants.ts:27-34). The FileDiscoveryService stand-in does not
// read it.

import { ApprovalMode } from '../policy/types.ts';
import { StandardFileSystemService } from '../services/fileSystemService.ts';
import { DEFAULT_GEMINI_MODEL } from './models.ts';
import { validatePath } from '../utils/path-validator.ts';
import { resolveToRealPath } from '../utils/paths.ts';
import { WorkspaceContext } from '../utils/workspaceContext.ts';

const FILE_FILTERING = {
  respectGitIgnore: true,
  respectGeminiIgnore: true,
  enableFileWatcher: false,
  maxFileCount: 20000,
  searchTimeout: 5000,
  customIgnoreFilePaths: [] as string[],
};

export function createConfig(sandboxDir: string) {
  const workspace = new WorkspaceContext(sandboxDir);
  const fileSystem = new StandardFileSystemService();

  function isPathAllowed(absolutePath: string): boolean {
    const resolvedPath = resolveToRealPath(absolutePath);
    return workspace.isPathWithinWorkspace(resolvedPath);
  }

  return {
    getTargetDir(): string {
      return sandboxDir;
    },
    getIdeMode(): boolean {
      return false;
    },
    getApprovalMode(): ApprovalMode {
      return ApprovalMode.YOLO;
    },
    isPlanMode(): boolean {
      return false;
    },
    getWorkspaceContext(): WorkspaceContext {
      return workspace;
    },
    getFileSystemService(): StandardFileSystemService {
      return fileSystem;
    },
    getFileFilteringOptions() {
      return FILE_FILTERING;
    },
    getDisableLLMCorrection(): boolean {
      return true;
    },
    getActiveModel(): string {
      return DEFAULT_GEMINI_MODEL;
    },
    getBaseLlmClient(): Record<string, never> {
      return {};
    },
    getMemoryContextManager(): undefined {
      return undefined;
    },
    getDebugMode(): boolean {
      return false;
    },
    validatePathAccess(
      absolutePath: string,
      checkType: 'read' | 'write' = 'write',
    ): string | null {
      const pathValidation = validatePath(absolutePath);
      if (!pathValidation.isValid) {
        return `Invalid path: ${pathValidation.error}`;
      }

      if (checkType === 'read') {
        if (workspace.isPathReadable(absolutePath)) {
          return null;
        }
      }

      if (isPathAllowed(absolutePath)) {
        return null;
      }

      const workspaceDirs = workspace.getDirectories();
      return `Path not in workspace: Attempted path "${absolutePath}" resolves outside the allowed workspace directories: ${workspaceDirs.join(', ')}`;
    },
  };
}

export type GeminiConfig = ReturnType<typeof createConfig>;
