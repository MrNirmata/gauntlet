import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { type Command, type CommandContext, EXIT } from "../base/command.ts";
import { GauntletError } from "../base/errors.ts";
import { createLogger } from "../base/log.ts";
import { printable } from "../text.ts";
import { isLoopback } from "./access.ts";
import { demoMarker, writeDemo } from "./demo.ts";
import { serveConsole } from "./server.ts";

const DEFAULT_STATE = ".gauntlet";
const DEMO_STATE = ".gauntlet-demo";
// A fixed one, so that a bookmark goes on working.
const DEFAULT_PORT = 7433;
const MAX_KEY_BYTES = 16 * 1024;

function nameOf(context: CommandContext): string {
  const { USER, LOGNAME } = context.env;
  const by = context.string("by") ?? USER ?? LOGNAME;
  if (by) return by;
  throw new GauntletError(
    "invalid-argument",
    "--by says who goes on record with what is done from the page",
  );
}

function portOf(context: CommandContext): number {
  const port = context.number("port") ?? DEFAULT_PORT;
  if (Number.isInteger(port) && port >= 0 && port <= 65_535) return port;
  throw new GauntletError(
    "invalid-argument",
    "--port is a whole number from 0 to 65535",
  );
}

async function keysOf(context: CommandContext): Promise<readonly string[]> {
  return Promise.all(
    context.list("public-key").map(async (name) => {
      const file = path.resolve(context.cwd, name);
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (cause) {
        throw new GauntletError("not-found", `cannot read ${file}`, { cause });
      }
      if (text.length <= MAX_KEY_BYTES) return text;
      throw new GauntletError("invalid-argument", `${file} is not a key`);
    }),
  );
}

const serve: Command = {
  path: ["console"],
  summary: "a page to see what agents and desks did, and to answer them",
  detail: [
    "Reads the journals under each --state and serves a page on this machine.",
    "The link it prints works once. From the page a person can approve or deny",
    "a call, settle one in doubt, cancel a run, and engage a kill switch, all of",
    "it under the name of --by. It cannot release a switch, change a limit, or",
    "change a stage.",
  ].join("\n"),
  flags: [
    {
      name: "state",
      type: "list",
      value: "<dirs>",
      describe: `where to look for journals, ${DEFAULT_STATE} when left out`,
    },
    {
      name: "port",
      type: "number",
      value: "<n>",
      describe: `${DEFAULT_PORT} when left out, and 0 for a free one`,
    },
    {
      name: "by",
      type: "string",
      value: "<name>",
      describe: "who acts, the user of this machine when left out",
    },
    {
      name: "public-key",
      type: "list",
      value: "<files>",
      describe: "keys whose checkpoints count when a journal is verified",
    },
    {
      name: "host",
      type: "string",
      value: "<address>",
      describe: "127.0.0.1 when left out. Any other needs --expose",
    },
    {
      name: "expose",
      type: "boolean",
      describe: "listen where other machines can reach it, without encryption",
    },
    {
      name: "allow-host",
      type: "list",
      value: "<names>",
      describe: "more names that a browser may use for it",
    },
  ],
  examples: [
    "gauntlet console",
    "gauntlet console --state .gauntlet --state ~/.local/state/gauntlet/guard",
  ],
  async run(context) {
    const { clock, cwd, signal } = context;
    const by = nameOf(context);
    const port = portOf(context);
    const host = context.string("host") ?? "127.0.0.1";
    if (!isLoopback(host) && !context.boolean("expose")) {
      throw new GauntletError(
        "invalid-argument",
        `other machines can reach ${host}, and the page is sent without encryption. --expose says that this is meant`,
      );
    }
    const given = context.list("state");
    const states = given.length > 0 ? given : [DEFAULT_STATE];
    const logger = createLogger({
      level: "warn",
      clock,
      write: (text) => context.stderr(`${text}\n`),
    });
    const roots = states.map((state) => path.resolve(cwd, state));
    const page = await serveConsole({
      states,
      cwd,
      host,
      port,
      allowHosts: context.list("allow-host"),
      by,
      publicKeys: await keysOf(context),
      isDemo: () => roots.some((root) => existsSync(demoMarker(root))),
      clock,
      logger,
    });
    try {
      for (const root of roots) {
        if (!existsSync(root)) {
          context.stderr(`there is nothing at ${printable(root)} yet\n`);
        }
      }
      if (!isLoopback(host)) {
        context.stderr(
          "the page is sent without encryption, and so is the link. Whoever can read the network can do what you can\n",
        );
      }
      context.stdout(`open this link, it works once:\n${page.link}\n`);
      context.stderr("Ctrl-C ends it\n");
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return EXIT.ok;
    } finally {
      await page.close();
    }
  },
};

const demo: Command = {
  path: ["console", "demo"],
  summary: "make journals to try the console on",
  detail:
    "A scripted agent that waits for an approval, one in doubt, two that ended, two scripted evals, and a desk over synthetic prices. No model is asked and nothing leaves this machine.",
  flags: [
    {
      name: "state",
      type: "string",
      value: "<dir>",
      describe: `a new directory, ${DEMO_STATE} when left out`,
    },
  ],
  async run(context) {
    const given = context.string("state") ?? DEMO_STATE;
    const state = path.resolve(context.cwd, given);
    await writeDemo(state, context.clock, (line) =>
      context.stderr(`${line}\n`),
    );
    context.stdout(`gauntlet console --state ${printable(given)}\n`);
    return EXIT.ok;
  },
};

export const commands: readonly Command[] = [serve, demo];
