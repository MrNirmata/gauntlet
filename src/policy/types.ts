import type { JsonObject } from "../base/json.ts";

export type Effect = "allow" | "deny" | "ask";

// What a tool does to the world, worst case. The gateway takes it from
// configuration first, then from the server's annotations. A tool nothing
// describes is "unknown", and a policy should treat that as the worst.
export type ToolEffect = "read" | "write" | "destructive" | "spend" | "unknown";

export type CallContext = {
  readonly server: string;
  readonly tool: string;
  readonly toolEffect: ToolEffect;
  readonly args: JsonObject;
  // Who the call is made for, and the run or connection it is made in.
  readonly principal: string;
  readonly session: string;
  // Where the content that led to this call came from. "untrusted" once the
  // session has read anything a third party could have written.
  readonly taint: "trusted" | "untrusted";
  readonly now: number;
  // Free-form facts a caller adds, such as { env: "prod" }.
  readonly labels: Readonly<Record<string, string>>;
};

export type RateLimit = {
  readonly count: number;
  readonly windowMs: number;
  readonly per: "session" | "principal" | "tool" | "global";
};

// What an allowed call must also satisfy.
export type Obligation =
  | { readonly kind: "limit"; readonly limit: RateLimit; readonly rule: string }
  | {
      readonly kind: "budget";
      readonly name: string;
      readonly amount: number;
      readonly max: number;
      readonly rule: string;
    }
  | { readonly kind: "redact"; readonly patterns: readonly string[] }
  | { readonly kind: "max-result-bytes"; readonly bytes: number }
  | { readonly kind: "timeout"; readonly ms: number }
  | { readonly kind: "log"; readonly level: "info" | "warn" };

export type Decision = {
  readonly effect: Effect;
  // The rule that decided. Absent when the default did.
  readonly rule?: string;
  readonly reason: string;
  readonly obligations: readonly Obligation[];
  // Every rule whose condition held, in order.
  readonly matched: readonly string[];
  // Digest of the compiled policy. A journal entry then says which policy
  // made the decision, not only what it decided.
  readonly policy: string;
};

export type PolicyEngine = {
  readonly digest: string;
  readonly name: string;
  evaluate(context: CallContext): Decision;
};

export type SourcePosition = { readonly line: number; readonly column: number };

export type Diagnostic = {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly position: SourcePosition;
  readonly hint?: string;
};
