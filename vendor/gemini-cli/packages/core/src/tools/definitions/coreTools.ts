// READ_FILE_DEFINITION and WRITE_FILE_DEFINITION, copied from
// https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/tools/definitions/coreTools.ts
// lines 127-139. base is the read_file and write_file objects in
// model-family-sets/default-legacy.ts lines 84-131. The rest of coreTools.ts
// exports the other tools. build() calls getSchema() with no model id, and
// resolveToolDeclaration returns base without calling overrides.
// Apache-2.0. The objects below are the pinned text.

import {
  PARAM_FILE_PATH,
  READ_FILE_PARAM_END_LINE,
  READ_FILE_PARAM_START_LINE,
  READ_FILE_TOOL_NAME,
  WRITE_FILE_PARAM_CONTENT,
  WRITE_FILE_TOOL_NAME,
} from './base-declarations.ts';
import type { ToolDefinition } from './types.ts';

const readFileBase = {
  name: READ_FILE_TOOL_NAME,
  description: `Reads and returns the content of a specified file. If the file is large, the content will be truncated. The tool's response will clearly indicate if truncation has occurred and will provide details on how to read more of the file using the 'start_line' and 'end_line' parameters. Handles text, images (PNG, JPG, GIF, WEBP, SVG, BMP), audio files (MP3, WAV, AIFF, AAC, OGG, FLAC), and PDF files. For text files, it can read specific line ranges.`,
  parametersJsonSchema: {
    type: 'object',
    properties: {
      [PARAM_FILE_PATH]: {
        description: 'The path to the file to read.',
        type: 'string',
      },
      [READ_FILE_PARAM_START_LINE]: {
        description:
          'Optional: The 1-based line number to start reading from.',
        type: 'integer',
        minimum: 1,
      },
      [READ_FILE_PARAM_END_LINE]: {
        description:
          'Optional: The 1-based line number to end reading at (inclusive).',
        type: 'integer',
        minimum: 1,
      },
    },
    required: [PARAM_FILE_PATH],
  },
};

const writeFileBase = {
  name: WRITE_FILE_TOOL_NAME,
  description: `Writes content to a specified file in the local filesystem.

    The user has the ability to modify \`content\`. If modified, this will be stated in the response.`,
  parametersJsonSchema: {
    type: 'object',
    properties: {
      [PARAM_FILE_PATH]: {
        description: 'The path to the file to write to.',
        type: 'string',
      },
      [WRITE_FILE_PARAM_CONTENT]: {
        description:
          "The content to write to the file. Do not use omission placeholders like '(rest of methods ...)', '...', or 'unchanged code'; provide complete literal content.",
        type: 'string',
      },
    },
    required: [PARAM_FILE_PATH, WRITE_FILE_PARAM_CONTENT],
  },
};

export const READ_FILE_DEFINITION: ToolDefinition = {
  get base() {
    return readFileBase;
  },
};

export const WRITE_FILE_DEFINITION: ToolDefinition = {
  get base() {
    return writeFileBase;
  },
};
