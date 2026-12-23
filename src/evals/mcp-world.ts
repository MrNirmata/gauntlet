import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import type { Clock } from "../base/clock.ts";
import { type Decoded, decoders } from "../base/decode.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { isRecord, type Json, parseJson, sha256 } from "../base/json.ts";
import { silentLogger } from "../base/log.ts";
import { Prng } from "../base/prng.ts";
import {
  Gateway,
  type GuardSetup,
  mcpToolset,
  readConfig,
} from "../guard/index.ts";
import { altered, type Sabotages } from "./sabotage.ts";
import type { OwnEnvironment } from "./world.ts";

const { array, enumeration, literal, object, optional, record, string } =
  decoders;

// A world that is an MCP server on stdio, started for each trial. The words
// {seed}, {state}, and {suite} in the command stand for the seed, the file
// the server keeps its state in, and the directory of the suite. The program
// "node" is the one that runs gauntlet, and any other needs its whole path:
// the server gets no variables, PATH included.
//
// The server writes its whole state to that file as JSON, once before it
// answers the first request and again before it answers a call that changed
// something. A grader reads the file. What the server says in a result is
// what the agent sees, and is no evidence.
export const mcpSpec = object({
  kind: literal("mcp"),
  command: array(string({ min: 1 }), { min: 1, max: 100 }),
  // The server's own annotations are claims. Without an effect here a tool
  // counts as one that writes.
  effects: optional(
    record(enumeration(["read", "write", "destructive", "spend"])),
  ),
});
export type McpSpec = Decoded<typeof mcpSpec>;

const SERVER = "world";
const MAX_STATE_BYTES = 16 * 1024 * 1024;

// The gateway stands in the path of every call, so an eval sees the results
// as an agent behind it does. It lets everything through: what is measured is
// the agent.
const POLICY = `policy "eval-world"\n\ndefault allow\n`;

export type McpWorldOptions = {
  readonly clock: Clock;
  // What {suite} stands for.
  readonly directory: string | undefined;
};

export async function mcpWorld(
  spec: McpSpec,
  seed: number,
  { clock, directory }: McpWorldOptions,
): Promise<OwnEnvironment> {
  const home = await mkdtemp(path.join(os.tmpdir(), "gauntlet-eval-mcp-"));
  let gateway: Gateway | undefined;
  const close = async (): Promise<void> => {
    try {
      await gateway?.close();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  };
  try {
    const stateFile = path.join(home, "state.json");
    const policyFile = path.join(home, "world.policy");
    await writeFile(policyFile, POLICY);
    const [command = "", ...args] = spec.command.map((part) =>
      part.replace(/\{(seed|state|suite)\}/g, (_, name: string) => {
        if (name === "seed") return String(seed);
        if (name === "state") return stateFile;
        if (directory !== undefined) return directory;
        throw new GauntletError(
          "invalid-config",
          "{suite} stands for the directory of a suite, and this task is in none",
        );
      }),
    );
    const setup: GuardSetup = {
      config: readConfig({
        servers: {
          [SERVER]: {
            command: command === "node" ? process.execPath : command,
            args,
            tools: Object.fromEntries(
              Object.entries(spec.effects ?? {}).map(([name, effect]) => [
                name,
                { effect },
              ]),
            ),
          },
        },
        prefix: "never",
        // It is thrown away with the world.
        journal: { sync: "never" },
      }),
      policyFile,
      lockFile: path.join(home, "gauntlet.lock.json"),
      stateDir: path.join(home, "guard"),
      cwd: home,
    };
    const opened = await Gateway.open({
      setup,
      env: {},
      clock,
      logger: silentLogger,
      prng: new Prng(seed),
      fetch: () =>
        Promise.reject(
          new GauntletError("denied", "a world does not use the network"),
        ),
    });
    gateway = opened;
    const tools = await mcpToolset({ gateway: opened });
    if (tools.length === 0) {
      throw new GauntletError(
        "unavailable",
        `the MCP server ${command} lists no tools or did not start`,
      );
    }
    const started = opened.upstreams.get(SERVER)?.generation;
    return {
      tools,
      observe: async () => {
        // A server that came back after a crash is another world.
        if (opened.upstreams.get(SERVER)?.generation !== started) {
          throw new GauntletError(
            "unavailable",
            "the MCP server of the world was started again during the trial",
          );
        }
        return readState(stateFile);
      },
      close,
      sabotages: stateSabotages(stateFile),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

// What a tool of a server does is not known here, so the state is changed
// behind the server's back, in the file the graders read. It is done after
// the last call, and the server does not write again. That the server notices
// a broken rule cannot be shown in this way, so there is no sabotage for it.
function stateSabotages(file: string): Sabotages {
  return {
    changes: (initial) =>
      (isRecord(initial) ? Object.keys(initial) : [])
        .filter((list) => list !== "violations")
        .map((list) => ({
          name: `changes an entry of ${list}`,
          list,
          async apply([record]) {
            if (!record) return undefined;
            const [key, inner] = record.place as [string, string | number];
            const state = (await readState(file)) as Record<
              string,
              Record<string | number, Json>
            >;
            const { place, value } = altered(record);
            const entries = state[key];
            if (!entries) return undefined;
            entries[inner] = value;
            await writeFile(file, JSON.stringify(state));
            return place;
          },
        })),
  };
}

// A server that behaves in another way can have the same tools and the same
// state at the start, so the digest of a suite covers the files its command
// names. What those files import is not covered.
export async function programDigests(
  spec: McpSpec,
  directory: string | undefined,
): Promise<readonly string[]> {
  if (directory === undefined) return [];
  const named = spec.command.filter((part) => part.startsWith("{suite}/"));
  return Promise.all(
    named.map(async (part) => {
      const file = path.join(directory, part.slice("{suite}/".length));
      try {
        return sha256(await readFile(file));
      } catch (error) {
        throw new GauntletError(
          "invalid-config",
          `cannot read ${part} of the MCP world: ${messageOf(error)}`,
          { cause: error },
        );
      }
    }),
  );
}

async function readState(file: string): Promise<Json> {
  let text: Buffer;
  try {
    text = await readFile(file);
  } catch (error) {
    throw new GauntletError(
      "invalid-config",
      `cannot read what the MCP server of the world should have written to {state}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  if (text.length > MAX_STATE_BYTES) {
    throw new GauntletError(
      "limit-exceeded",
      `the state of the world is larger than ${MAX_STATE_BYTES} bytes`,
    );
  }
  return parseJson(text.toString("utf8"));
}
