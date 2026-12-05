// isNodeError and getErrorMessage, copied from
// https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/utils/errors.ts
// lines 25-55. toFriendlyError returns the error when it is not a Google API
// error and not a Gaxios error (errors.ts:246). A filesystem error is neither.
// parseGoogleApiError is not imported. Apache-2.0. The two functions are the
// pinned text, with toFriendlyError reduced to that return.

export function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

export function getErrorMessage(error: unknown): string {
  const friendlyError = error;
  if (friendlyError instanceof Error) {
    return friendlyError.message;
  }
  if (
    typeof friendlyError === 'object' &&
    friendlyError !== null &&
    'message' in friendlyError &&
    typeof (friendlyError as { message: unknown }).message === 'string'
  ) {
    return (friendlyError as { message: string }).message;
  }
  try {
    return String(friendlyError);
  } catch {
    return 'Failed to get error details';
  }
}
