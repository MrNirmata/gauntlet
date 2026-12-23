import { deferred } from "../base/async.ts";
import { tryDecode } from "../base/decode.ts";
import { isRecord } from "../base/json.ts";
import { compileRegex } from "../policy/pattern.ts";
import type { CallContext, Decision, PolicyEngine } from "../policy/types.ts";
import { obligation, type RunEvent } from "./events.ts";
import { errorText } from "./text.ts";

export type Authorize = (context: CallContext) => Decision | Promise<Decision>;

export function fromPolicy(engine: PolicyEngine): Authorize {
  return (context) => engine.evaluate(context);
}

// For an agent without a policy: reads run, and a person sees the rest.
export const askUnlessRead: Authorize = ({ toolEffect }) => ({
  effect: toolEffect === "read" ? "allow" : "ask",
  reason:
    toolEffect === "read"
      ? "the tool only reads"
      : "there is no policy, and the tool does more than read",
  obligations: [],
  matched: [],
  policy: "none",
});

function refusal(reason: string): Decision {
  return {
    effect: "deny",
    reason,
    obligations: [],
    matched: [],
    policy: "none",
  };
}

// Asks for a decision and gets one, or undefined when the run stopped first.
// An answer that is late, broken, or not understood is a no.
export async function decide(
  authorize: Authorize,
  context: CallContext,
  signal: AbortSignal,
): Promise<Decision | undefined> {
  if (signal.aborted) return undefined;
  const stopped = deferred<undefined>();
  const onAbort = (): void => stopped.resolve(undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const answer = await Promise.race([
      Promise.resolve()
        .then(() => authorize(context))
        .then(check, (error: unknown) =>
          refusal(`the call could not be authorized: ${errorText(error)}`),
        ),
      stopped.promise,
    ]);
    return signal.aborted ? undefined : answer;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function check(decision: Decision): Decision {
  if (
    !isRecord(decision) ||
    !["allow", "ask", "deny"].includes(decision.effect) ||
    !Array.isArray(decision.obligations)
  ) {
    return refusal("the answer of the authorizer is not a decision");
  }
  if (decision.effect === "deny") return decision;
  for (const item of decision.obligations) {
    const read = tryDecode(obligation, item);
    if (!read.ok) {
      const { path, message } = read.problems[0] ?? { path: "", message: "" };
      return refusal(
        `the policy asks for something a run cannot do: ${path} ${message}`,
      );
    }
    // Found out now. After the call it would be too late to refuse.
    if (item.kind !== "redact") continue;
    for (const pattern of item.patterns) compileRegex(pattern);
  }
  return decision;
}

// The same decision, turned to a no.
export function refuse(
  decision: Decision | undefined,
  reason: string,
): Decision {
  return {
    ...(decision ?? { matched: [], policy: "none" }),
    effect: "deny",
    reason,
    obligations: [],
  };
}

export function denied(
  epoch: number,
  call: string,
  decision: Decision,
): RunEvent {
  return {
    type: "call.denied",
    data: {
      epoch,
      call,
      decision,
      text: `Not run: it is not allowed. ${decision.reason}`,
    },
  };
}
