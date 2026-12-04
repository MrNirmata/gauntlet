// Type-only stand-in. sdk/packages/shared/src/tools/create.ts imports
// AgentTool and AgentToolContext as types from this path.
// The declarations are https://github.com/cline/cline/blob/d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87/sdk/packages/shared/src/agent.ts
// Nothing here is loaded: the import is erased.

export interface AgentTool<TInput = unknown, TOutput = unknown> {
	name: string;
	execute: (input: TInput, context: AgentToolContext) => Promise<TOutput>;
}

export interface AgentToolContext {
	signal?: AbortSignal;
	metadata?: Record<string, unknown>;
}
