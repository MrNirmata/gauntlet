// buildFilePathArgsPattern, copied from
// https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/policy/utils.ts
// lines 16-18 and 183-203. getPolicyUpdateOptions calls it after a user
// confirms. ApprovalMode.YOLO answers allow, so this run does not call it.
// The rest of policy/utils.ts builds shell patterns. Apache-2.0. The
// functions below are the pinned text.

export function escapeRegex(text: string): string {
  return text.replace(/[-[\]{}()*+?.,\\^$|#"\t\n\v\f\r ]/g, '\\$&');
}

export function buildParamArgsPattern(
  paramName: string,
  value: unknown,
): string {
  const encodedValue = JSON.stringify(value);
  return `\\\\0${escapeRegex(`"${paramName}":${encodedValue}`)}\\\\0`;
}

export function buildFilePathArgsPattern(filePath: string): string {
  return buildParamArgsPattern('file_path', filePath);
}
