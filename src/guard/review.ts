import { messageOf } from "../base/errors.ts";
import type { ToolEffect } from "../policy/types.ts";
import { effectOf } from "./catalog.ts";
import type { GuardSetup } from "./config.ts";
import { createFleet, type FleetDeps } from "./fleet.ts";
import { inspectTool } from "./inspect.ts";
import { PinStore, readDefinition } from "./pins.ts";
import type { Finding, PinStatus, ToolDefinition } from "./types.ts";

export type ReviewedTool = {
  readonly definition: ToolDefinition;
  readonly status: PinStatus;
  readonly approved: ToolDefinition | undefined;
  readonly findings: readonly Finding[];
  readonly effect: ToolEffect;
};

export type ServerReview = {
  readonly server: string;
  // Why the server could not be asked.
  readonly problem?: string;
  // Nothing was ever recorded for it.
  readonly unseen: boolean;
  readonly tools: readonly ReviewedTool[];
  // Approved, and not there any more.
  readonly gone: readonly string[];
};

// Starts the servers, compares what they list with the lock file, and stops
// them. Nothing is recorded.
export async function reviewServers(
  setup: GuardSetup,
  deps: FleetDeps,
  pins = new PinStore(setup.lockFile, deps.clock, deps.prng),
): Promise<readonly ServerReview[]> {
  await pins.refresh();
  const fleet = createFleet(setup, deps);
  try {
    return await Promise.all(
      [...fleet].map(async ([server, upstream]): Promise<ServerReview> => {
        const unseen = !pins.knows(server);
        let listed: ToolDefinition[];
        try {
          listed = (await upstream.list("tools/list", "tools")).flatMap(
            (raw) => readDefinition(raw) ?? [],
          );
        } catch (error) {
          const problem = messageOf(error);
          return { server, problem, unseen, tools: [], gone: [] };
        }
        const settings = setup.config.servers[server]?.tools ?? {};
        const names = new Set(listed.map((tool) => tool.name));
        return {
          server,
          unseen,
          tools: listed.map((definition) => {
            const { name } = definition;
            const { status, approved } = pins.check(server, definition);
            const own = Object.hasOwn(settings, name)
              ? settings[name]
              : undefined;
            return {
              definition,
              status,
              approved: approved?.definition,
              findings: inspectTool(definition),
              effect: effectOf(definition, own).effect,
            };
          }),
          gone: pins.names(server).filter((name) => !names.has(name)),
        };
      }),
    );
  } finally {
    await Promise.all([...fleet.values()].map((upstream) => upstream.close()));
  }
}
