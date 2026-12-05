// Vendored from https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/telemetry/telemetry-utils.ts
// Apache-2.0. Import specifiers that ended in .js now end in .ts.
// The function bodies are the pinned file.
/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getLanguageFromFilePath } from '../utils/language-detection.ts';

export function getProgrammingLanguage(
  args: Record<string, unknown>,
): string | undefined {
  const filePath = args['file_path'] || args['path'] || args['absolute_path'];
  if (typeof filePath === 'string') {
    return getLanguageFromFilePath(filePath);
  }
  return undefined;
}
