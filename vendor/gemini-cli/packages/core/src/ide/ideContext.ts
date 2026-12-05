// Stand-in for ideContextStore.
// The real store is https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/ide/ideContext.ts
// resolveActiveWorkspaceDir reads it only when getIdeMode() is true
// (pathCorrector.ts:50). This run returns false.

export const ideContextStore = {
  get(): undefined {
    return undefined;
  },
};
