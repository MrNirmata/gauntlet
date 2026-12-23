import { stat } from "node:fs/promises";
import path from "node:path";
import { type Decoded, decoders as d, tryDecode } from "../base/decode.ts";
import { messageOf } from "../base/errors.ts";
import { type InventoryTool, lint, type Policy } from "../policy/index.ts";
import type { GuardSetup } from "./config.ts";
import { statusOf } from "./control.ts";
import type { FleetDeps } from "./fleet.ts";
import { loadGuardPolicy } from "./gateway.ts";
import { readState, slotsOf } from "./ledger.ts";
import { PinStore } from "./pins.ts";
import { reviewServers, type ServerReview } from "./review.ts";
import { Standing } from "./standing.ts";

export type Check = {
  // bad: the gateway will not start, or refuses more than the policy says.
  // look: it works, and a person should know.
  readonly state: "ok" | "look" | "bad";
  readonly about: string;
  readonly text: string;
};

// 128 bits, when each character carries four.
const STRONG_TOKEN = 32;

// Asks everything a start would find out, and what a start would not say.
export async function diagnose(
  setup: GuardSetup,
  deps: FleetDeps,
): Promise<readonly Check[]> {
  const checks: Check[] = [];
  const add = (state: Check["state"], about: string, text: string): void =>
    void checks.push({ state, about, text });

  const { config } = setup;
  if (config.mode === "observe") {
    add("look", "mode", "observe: nothing is blocked");
  }
  let policy: Policy | undefined;
  try {
    policy = loadGuardPolicy(setup, deps.logger);
    const from =
      setup.policyFile ?? "the built-in one, reads run and the rest asks";
    add("ok", "policy", from);
  } catch (error) {
    add("bad", "policy", messageOf(error));
  }

  await inspectState(setup, deps, add);

  const pins = new PinStore(setup.lockFile, deps.clock, deps.prng);
  let servers: readonly ServerReview[] = [];
  try {
    servers = await reviewServers(setup, deps, pins);
    add("ok", "lock file", setup.lockFile);
  } catch (error) {
    add("bad", "lock file", messageOf(error));
  }
  for (const review of servers) inspectServer(review, add);
  if (policy && setup.policyFile !== undefined) {
    const inventory = servers.flatMap(({ server, tools }) =>
      tools.map(
        ({ definition, effect }): InventoryTool => ({
          name: definition.name,
          server,
          effect,
        }),
      ),
    );
    for (const { code, message } of lint(policy, inventory)) {
      add("look", "policy", `${code}: ${message}`);
    }
  }
  for (const [name, token] of Object.entries(config.http.tokens)) {
    if (token.length < STRONG_TOKEN) {
      add(
        "look",
        "http",
        `the token of ${name} is shorter than ${STRONG_TOKEN}`,
      );
    }
  }
  return checks;
}

type Add = (state: Check["state"], about: string, text: string) => void;

function inspectServer(review: ServerReview, add: Add): void {
  const { server, problem, unseen, tools, gone } = review;
  if (problem !== undefined) {
    add("bad", server, problem);
    return;
  }
  add("ok", server, `answers, and lists ${tools.length} tools`);
  if (unseen) {
    add(
      "look",
      server,
      "nothing is pinned yet. The first start takes the tools as they are",
    );
  }
  for (const { definition, status, findings, effect } of tools) {
    const { name } = definition;
    if (status === "changed") {
      add(
        "bad",
        server,
        `${name} changed since it was approved, and is blocked`,
      );
    }
    if (status === "new" && !unseen) {
      add("bad", server, `${name} is new, and is blocked`);
    }
    for (const { code, where, detail } of findings) {
      add("look", server, `${name}: ${code} in ${where}: ${detail}`);
    }
    if (effect === "unknown") {
      add(
        "look",
        server,
        `${name} does not say what it does. Give it an effect in servers.${server}.tools`,
      );
    }
  }
  if (gone.length > 0) {
    add(
      "look",
      server,
      `in the lock file and not on the server: ${gone.join(", ")}`,
    );
  }
}

async function inspectState(
  setup: GuardSetup,
  deps: FleetDeps,
  add: Add,
): Promise<void> {
  const { stateDir } = setup;
  try {
    const { mode, uid } = await stat(stateDir);
    if (process.platform !== "win32") {
      if ((mode & 0o077) !== 0) {
        add("bad", "state", `${stateDir} can be opened by other users`);
      }
      if (uid !== process.getuid?.()) {
        add("bad", "state", `${stateDir} belongs to another user`);
      }
    }
  } catch {
    add("ok", "state", `${stateDir} is made on the first start`);
    return;
  }
  for (const { principal } of await new Standing(stateDir).lockouts()) {
    add(
      "bad",
      "lockout",
      `nothing runs for ${principal}, since a planted secret was sent. gauntlet guard unlock lifts it`,
    );
  }
  let records = 0;
  try {
    for await (const _record of readState(stateDir, deps)) records += 1;
    add("ok", "journal", `${records} records in ${stateDir}`);
  } catch (error) {
    add("bad", "journal", messageOf(error));
  }
  for (const slot of await slotsOf(stateDir)) {
    const name = path.basename(slot);
    try {
      const reply = tryDecode(status, await statusOf(slot));
      if (reply.ok) add("ok", name, describe(reply.value));
    } catch (error) {
      add("look", name, messageOf(error));
    }
  }
}

const status = d.object({
  pid: d.integer(),
  mode: d.string(),
  policy: d.string(),
  servers: d.array(
    d.object({
      name: d.string(),
      state: d.string(),
      lastFailure: d.optional(d.string()),
    }),
  ),
});

function describe({ pid, mode, servers }: Decoded<typeof status>): string {
  const states = servers.map(({ name, state }) => `${name} ${state}`);
  return `a gateway runs as process ${pid}, ${mode}: ${states.join(", ")}`;
}
