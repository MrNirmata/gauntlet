// Vendored from https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/tools/definitions/resolver.ts
// Apache-2.0. Import specifiers that ended in .js now end in .ts.
// The function bodies are the pinned file.
/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type FunctionDeclaration } from '@google/genai';
import type { ToolDefinition } from './types.ts';

/**
 * Resolves the declaration for a tool.
 *
 * @param definition The tool definition containing the base declaration and optional overrides.
 * @param modelId Optional model identifier to apply specific overrides.
 * @returns The FunctionDeclaration to be sent to the API.
 */
export function resolveToolDeclaration(
  definition: ToolDefinition,
  modelId?: string,
): FunctionDeclaration {
  if (!modelId || !definition.overrides) {
    return definition.base;
  }

  const override = definition.overrides(modelId);
  if (!override) {
    return definition.base;
  }

  return {
    ...definition.base,
    ...override,
  };
}
