// FileOperation, copied from
// https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/telemetry/metrics.ts
// lines 717-721. The rest of that file is the metrics SDK.
// Apache-2.0. The enum is the pinned text.

export enum FileOperation {
  CREATE = 'create',
  READ = 'read',
  UPDATE = 'update',
}
