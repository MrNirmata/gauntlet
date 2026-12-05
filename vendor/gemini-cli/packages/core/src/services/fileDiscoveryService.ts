// Stand-in for FileDiscoveryService.
// The real class is https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/services/fileDiscoveryService.ts
// It loads a gitignore parser and a .geminiignore parser.
// shouldIgnoreFile returns false when those files are absent (fileDiscoveryService.ts:262).
// This sandbox has neither. A workspace that has an ignore file is not measured.

export class FileDiscoveryService {
  constructor(_projectRoot: string, _options?: unknown) {}

  shouldIgnoreFile(_filePath: string, _options?: unknown): boolean {
    return false;
  }
}
