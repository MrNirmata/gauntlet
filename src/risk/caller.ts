import type { OrderRequest } from "../venue/types.ts";
import type { RiskGate } from "./types.ts";

// For the layer above. It can ask, place, cancel, and stop, and it cannot
// start again, change a limit, or say what the books are. The venue is not
// reachable from it.
export type CallerGate = Omit<RiskGate, "release">;

export function callerGate(gate: RiskGate): CallerGate {
  return Object.freeze({
    get limits() {
      return gate.limits;
    },
    get limitsDigest() {
      return gate.limitsDigest;
    },
    check: (order: OrderRequest) => gate.check(order),
    submit: (order: OrderRequest) => gate.submit(order),
    cancel: (clientId: string) => gate.cancel(clientId),
    kill: (reason: string, by: string) => gate.kill(reason, by),
    killState: () => gate.killState(),
  });
}
