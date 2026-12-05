// READ_FILE_TOOL_NAME, WRITE_FILE_TOOL_NAME, READ_FILE_DISPLAY_NAME, and
// WRITE_FILE_DISPLAY_NAME.
// The names are https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/tools/definitions/base-declarations.ts
// lines 51 and 61. The display names are tool-names.ts lines 194 and 197.
// The rest of tool-names.ts re-exports every tool and imports mcp-tool.ts.
// Apache-2.0.

export {
  READ_FILE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from './definitions/base-declarations.ts';

export const WRITE_FILE_DISPLAY_NAME = 'WriteFile';
export const READ_FILE_DISPLAY_NAME = 'ReadFile';
