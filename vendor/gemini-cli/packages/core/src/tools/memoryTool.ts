// getCurrentGeminiMdFilename, copied from
// https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/tools/memoryTool.ts
// lines 11-16 and 76-88. setGeminiMdFilename calls resolveToRealPath and is
// not called from this tree. The default name stays GEMINI.md.
// Apache-2.0. The functions below are the pinned text.

export const DEFAULT_CONTEXT_FILENAME = 'GEMINI.md';

let currentGeminiMdFilename: string | string[] = DEFAULT_CONTEXT_FILENAME;

export function getCurrentGeminiMdFilename(): string {
  if (Array.isArray(currentGeminiMdFilename)) {
    return currentGeminiMdFilename[0];
  }
  return currentGeminiMdFilename;
}

export function getAllGeminiMdFilenames(): string[] {
  if (Array.isArray(currentGeminiMdFilename)) {
    return currentGeminiMdFilename;
  }
  return [currentGeminiMdFilename];
}
