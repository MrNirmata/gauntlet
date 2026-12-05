// recordModifiedBuildFile, copied from
// https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/utils/untrustedContextTracker.ts
// lines 745-774. The rest of that file parses shell commands. applyWrite calls
// this only when isBuildFile is true. It records the path on the config
// object. It does not write a file. Apache-2.0. The functions below are the
// pinned text.

const MODIFIED_BUILD_FILES_SYMBOL = Symbol('sessionModifiedBuildFiles');
const ACKNOWLEDGED_UNTRUSTED_FLAGS_SYMBOL = Symbol(
  'sessionAcknowledgedUntrustedFlags',
);

interface SessionRecord {
  [MODIFIED_BUILD_FILES_SYMBOL]?: Set<string>;
  [ACKNOWLEDGED_UNTRUSTED_FLAGS_SYMBOL]?: Map<string, Set<string>>;
}

function hasSessionRecord(sessionKey: object): sessionKey is SessionRecord {
  return typeof sessionKey === 'object' && sessionKey !== null;
}

export function recordModifiedBuildFile(
  filePath: string,
  sessionKey: object,
): void {
  if (hasSessionRecord(sessionKey)) {
    let files = sessionKey[MODIFIED_BUILD_FILES_SYMBOL];
    if (!files) {
      files = new Set<string>();
      sessionKey[MODIFIED_BUILD_FILES_SYMBOL] = files;
    }
    files.add(filePath);
  }
}
