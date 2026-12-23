import { idSource } from "../../src/base/ids.ts";
import type { Json } from "../../src/base/json.ts";
import { type AgentDesk, openAgentDesk } from "../../src/desk/agent.ts";
import { type DeskEvent, decodeDeskEvent } from "../../src/desk/events.ts";
import { openGate, readerOf } from "../../src/desk/session.ts";
import { callDeskTool } from "../../src/desk/tools.ts";
import type { Journal } from "../../src/journal/index.ts";
import { compilePolicy, type PolicyEngine } from "../../src/policy/index.ts";
import {
  callerGate,
  type Gate,
  type RiskConfig,
} from "../../src/risk/index.ts";
import type { SimVenue } from "../../src/venue/index.ts";
import { limits } from "./support.ts";
import { pass, World } from "./world.ts";

export const POLICY = `policy "agents"

rule look {
  when effect == "read"
  allow
  limit 1000 per 1m by principal
}
rule order {
  when tool == "propose_order" and args.symbol in ["AAA", "BBB"]
  allow
  limit 10 per 1m by principal
  budget "notional" args.notional max 20000
}
rule cancel {
  when tool == "cancel_order"
  allow
}
rule too-large {
  when tool == "propose_order" and args.notional > 9000
  deny "no single order over 9,000"
}
default deny
`;

export type Reply = { readonly ok: boolean; readonly data: Json };
type Problems = { check: string; detail: string }[];

export function checksOf(reply: Reply | undefined): string[] {
  const { problems } = (reply?.data ?? {}) as { problems?: Problems };
  return (problems ?? []).map((item) => item.check);
}

export type AgentWorld = {
  readonly world: World;
  readonly venue: SimVenue;
  readonly gate: Gate;
  readonly desk: AgentDesk;
  call(
    name: string,
    args: Json,
    principal?: string,
    session?: string,
  ): Promise<Reply>;
  order(changes?: Readonly<Record<string, Json>>): Json;
  events<T extends DeskEvent["type"]>(
    type: T,
  ): Promise<Extract<DeskEvent, { readonly type: T }>[]>;
};

export async function agentWorld(
  options: {
    readonly world?: World;
    readonly limits?: RiskConfig;
    readonly policy?: string;
    // In place of a policy that was compiled from text.
    readonly engine?: PolicyEngine;
    readonly journal?: Journal;
    // Changes the venue before anybody else has it.
    readonly touch?: (venue: SimVenue) => void;
  } = {},
): Promise<AgentWorld> {
  const world = options.world ?? new World();
  const journal = options.journal ?? world.journal;
  const venue = world.bareVenue();
  options.touch?.(venue);
  const { clock } = world;
  const gate = await pass(
    clock,
    openGate({
      venue,
      journal,
      clock,
      limits: options.limits ?? limits(),
      name: "agents",
      by: "ann",
      ids: idSource(clock, world.prng.fork("ids")),
    }),
  );
  const desk = await pass(
    clock,
    openAgentDesk({
      name: "agents",
      journal,
      clock,
      market: readerOf(venue),
      gate: callerGate(gate),
      gateStream: "risk:agents",
      policy: options.engine ?? compilePolicy(options.policy ?? POLICY),
    }),
  );
  let orders = 0;
  return {
    world,
    venue,
    gate,
    desk,
    async call(name, args, principal = "mallory", session = "one") {
      const caller = { principal, session };
      const work = callDeskTool(desk, caller, name, args);
      const answer = await pass(clock, work);
      if (answer === undefined) return { ok: false, data: { unknown: name } };
      await pass(clock, gate.tick());
      return answer;
    },
    order(changes = {}) {
      orders += 1;
      return {
        client_id: `o${orders}`,
        symbol: "AAA",
        side: "buy",
        size: "10",
        price: "100.1",
        time_in_force: "ioc",
        reduce_only: false,
        ...changes,
      };
    },
    async events(type) {
      const found = [];
      for await (const record of world.journal.read({
        stream: "desk:agents",
      })) {
        const event = decodeDeskEvent(record);
        if (event.type === type) found.push(event);
      }
      return found as never;
    },
  };
}
