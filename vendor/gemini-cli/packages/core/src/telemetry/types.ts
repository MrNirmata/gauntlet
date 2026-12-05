// FileOperationEvent, copied from
// https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/telemetry/types.ts
// lines 1273-1300. toOpenTelemetryAttributes is not copied. logFileOperation
// does not call it. The rest of types.ts is the telemetry event catalog.
// Apache-2.0. The constructor is the pinned text.

import type { FileOperation } from './metrics.ts';

export const EVENT_FILE_OPERATION = 'gemini_cli.file_operation';
export class FileOperationEvent {
  'event.name': 'file_operation';
  'event.timestamp': string;
  tool_name: string;
  operation: FileOperation;
  lines?: number;
  mimetype?: string;
  extension?: string;
  programming_language?: string;

  constructor(
    tool_name: string,
    operation: FileOperation,
    lines?: number,
    mimetype?: string,
    extension?: string,
    programming_language?: string,
  ) {
    this['event.name'] = 'file_operation';
    this['event.timestamp'] = new Date().toISOString();
    this.tool_name = tool_name;
    this.operation = operation;
    this.lines = lines;
    this.mimetype = mimetype;
    this.extension = extension;
    this.programming_language = programming_language;
  }
}
