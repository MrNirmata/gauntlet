// Stand-in for IdeClient.
// The real class is https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/ide/ide-client.ts
// getConfirmationDetails calls getInstance only when policy asks the user.
// ApprovalMode.YOLO answers allow, so this is not called.

export class IdeClient {
  static getInstance(): Promise<IdeClient> {
    return Promise.resolve(new IdeClient());
  }

  isDiffingEnabled(): boolean {
    return false;
  }
}
