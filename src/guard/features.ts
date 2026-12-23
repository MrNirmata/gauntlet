import type { JsonObject } from "../base/json.ts";
import type { GuardConfig } from "./config.ts";

// What a server can want from the client. Each has a switch.
export type ClientFeature = "sampling" | "elicitation" | "roots";

const FEATURES: ReadonlyMap<string, ClientFeature> = new Map([
  ["sampling/createMessage", "sampling"],
  ["elicitation/create", "elicitation"],
  ["roots/list", "roots"],
]);

export function clientFeature(method: string): ClientFeature | undefined {
  return FEATURES.get(method);
}

// What the gateway tells a server that its client can do. A client that
// cannot is found out when it is asked.
export function capabilitiesOf({ passThrough }: GuardConfig): JsonObject {
  return Object.fromEntries(
    [...FEATURES.values()].flatMap((kind) =>
      passThrough[kind] ? [[kind, {}]] : [],
    ),
  );
}
