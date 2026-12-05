// isRecord, copied from
// https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/utils/markdownUtils.ts
// lines 108-110. The rest of that file formats markdown tables.
// Apache-2.0. The function body is the pinned text.

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
