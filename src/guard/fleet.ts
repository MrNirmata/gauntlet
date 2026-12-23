import path from "node:path";
import type { Clock } from "../base/clock.ts";
import type { JsonObject } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import type { Prng } from "../base/prng.ts";
import type { Env, GuardSetup } from "./config.ts";
import { capabilitiesOf } from "./features.ts";
import type { HttpFetch } from "./http-client.ts";
import { STOP_WAITS, type StopWaits, serverEnv } from "./process.ts";
import { ERROR, RpcFailure } from "./protocol.ts";
import { Upstream, type UpstreamState } from "./upstream.ts";

export type FleetDeps = {
  readonly env: Env;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly prng: Prng;
  readonly fetch: HttpFetch;
  readonly stop?: StopWaits;
};

export type FleetEvents = {
  onRequest(
    server: string,
    method: string,
    params: JsonObject,
  ): Promise<JsonObject>;
  onListChanged(server: string): void;
  onState(server: string, state: UpstreamState): void;
};

// For a command that looks at the servers and serves nobody.
const NOBODY: FleetEvents = {
  onRequest: async () => {
    throw new RpcFailure(ERROR.methodNotFound, "There is no client");
  },
  onListChanged() {},
  onState() {},
};

// The servers of a configuration, none of them started yet.
export function createFleet(
  setup: GuardSetup,
  deps: FleetDeps,
  events: FleetEvents = NOBODY,
): ReadonlyMap<string, Upstream> {
  const { config } = setup;
  return new Map(
    Object.entries(config.servers).map(([name, server]) => {
      const runs = "command" in server;
      const cwd = runs ? (server.cwd ?? ".") : ".";
      return [
        name,
        new Upstream({
          name,
          config: server,
          env: runs ? serverEnv(deps.env, server.passEnv, server.env) : {},
          cwd: path.resolve(setup.cwd, cwd),
          fetch: deps.fetch,
          stop: deps.stop ?? STOP_WAITS,
          clock: deps.clock,
          prng: deps.prng,
          logger: deps.logger,
          capabilities: capabilitiesOf(config),
          onRequest: (method, params) => events.onRequest(name, method, params),
          onListChanged: () => events.onListChanged(name),
          onState: (state) => events.onState(name, state),
        }),
      ];
    }),
  );
}
