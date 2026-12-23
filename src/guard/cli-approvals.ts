import { type Command, type CommandContext, EXIT } from "../base/command.ts";
import { GauntletError } from "../base/errors.ts";
import type { Json } from "../base/json.ts";
import { printable, printableJson } from "../text.ts";
import {
  CONFIG_FLAG,
  JSON_FLAG,
  LEVEL_FLAG,
  loggerOf,
  printJson,
  STATE_FLAG,
  stateDirs,
} from "./cli-shared.ts";
import { decidePending, listPending, type PendingApproval } from "./control.ts";
import { Ledger } from "./ledger.ts";
import { type Lockout, Standing } from "./standing.ts";

// The commands with which a person decides about calls and principals.

async function waiting(
  context: CommandContext,
): Promise<readonly PendingApproval[]> {
  const asker = { clock: context.clock, logger: loggerOf(context) };
  const found: PendingApproval[] = [];
  for (const dir of await stateDirs(context)) {
    found.push(...(await listPending(dir, asker)));
  }
  return found;
}

function printCall(context: CommandContext, call: PendingApproval): void {
  const { args, inputResponses, requestState, withheld = {}, expiresAt } = call;
  const seconds = Math.max(
    0,
    Math.round((expiresAt - context.clock.now()) / 1000),
  );
  const rows = [
    ["id", call.id],
    ["runs", `${call.server}/${call.tool}`],
    ["for", `${call.principal}, session ${call.session}`],
    ["because", call.reason],
    ["tool", `as defined in ${call.definition ?? "an older record"}`],
    ["policy", call.policy ?? "an older record"],
    ["expires", `in ${seconds} s`],
  ];
  for (const [name = "", text = ""] of rows) {
    context.stdout(`${name.padEnd(8)} ${printable(text)}\n`);
  }
  const block = (label: string, value: Json | undefined): void => {
    if (value === undefined) return;
    const text = printableJson(JSON.stringify(value, null, 2));
    context.stdout(`${label} ${text.replaceAll("\n", "\n         ")}\n`);
  };
  block("with    ", args);
  block("answers ", inputResponses);
  block("state   ", requestState);
  // It is part of the call, so its size and its digest take its place.
  for (const [name, part] of Object.entries(withheld)) {
    if (!part) continue;
    const { bytes, sha256 = "not shown, it holds a secret" } = part;
    context.stdout(
      `hidden   ${name} is sent too and is not in the journal: ${bytes} bytes, sha256 ${sha256}\n`,
    );
  }
}

export const pending: Command = {
  path: ["guard", "pending"],
  summary: "list the calls that wait for a person",
  flags: [CONFIG_FLAG, STATE_FLAG, LEVEL_FLAG, JSON_FLAG],
  async run(context) {
    const calls = (await waiting(context)).filter(
      (call) => call.state === "pending",
    );
    if (context.boolean("json")) {
      printJson(context, { pending: calls });
      return EXIT.ok;
    }
    if (calls.length === 0) context.stdout("nothing waits\n");
    for (const [index, call] of calls.entries()) {
      if (index > 0) context.stdout("\n");
      printCall(context, call);
    }
    return EXIT.ok;
  },
};

export function decide(word: "approve" | "deny"): Command {
  const granted = word === "approve";
  return {
    path: ["guard", word],
    summary: granted
      ? "let one waiting call run, once"
      : "refuse one waiting call",
    ...(granted
      ? {
          detail:
            "Shows what will run, and approves it with --yes. The approval holds for all\nof this and nothing else, one time, until it expires.",
        }
      : {}),
    positionals: [
      { name: "id", describe: "from guard pending", required: true },
    ],
    flags: [
      CONFIG_FLAG,
      STATE_FLAG,
      LEVEL_FLAG,
      ...(granted
        ? [
            {
              name: "yes",
              type: "boolean",
              describe: "approve it",
            } as const,
          ]
        : []),
    ],
    async run(context) {
      const [id = ""] = context.positionals;
      const call = (await waiting(context)).find((item) => item.id === id);
      if (call?.state !== "pending") {
        throw new GauntletError(
          "not-found",
          call
            ? `${id} was decided already: ${call.state}`
            : `nothing waits with the id ${id}`,
        );
      }
      printCall(context, call);
      if (granted && !context.boolean("yes")) {
        context.stderr(
          "Nothing was approved. Read the lines above, and run it again with --yes\n",
        );
        return EXIT.failed;
      }
      const { env, clock } = context;
      const by = env.USER ?? env.USERNAME ?? "unknown";
      const logger = loggerOf(context);
      await decidePending(call, granted, by, { clock, logger });
      context.stdout(granted ? "approved\n" : "denied\n");
      return EXIT.ok;
    },
  };
}

export const unlock: Command = {
  path: ["guard", "unlock"],
  summary: "let a principal go on after a planted secret was sent",
  detail:
    "Without a name it lists who is locked out. With one and --yes it lifts the\nlockout, for the gateways that run as well. A restart does not lift it.",
  positionals: [{ name: "principal", describe: "who may go on" }],
  flags: [
    CONFIG_FLAG,
    STATE_FLAG,
    LEVEL_FLAG,
    JSON_FLAG,
    { name: "yes", type: "boolean", describe: "lift it" },
  ],
  async run(context) {
    const [principal] = context.positionals;
    const { clock } = context;
    const logger = loggerOf(context);
    const found: (Lockout & { stateDir: string })[] = [];
    for (const stateDir of await stateDirs(context)) {
      const all = await new Standing(stateDir).lockouts(principal);
      for (const lockout of all) found.push({ ...lockout, stateDir });
    }
    if (context.boolean("json")) printJson(context, { locked: found });
    else {
      for (const { principal: who, session, at, stateDir } of found) {
        const when = new Date(at).toISOString();
        context.stdout(
          `${printable(who)} is locked out since ${when}, by session ${printable(session)}, in ${printable(stateDir)}\n`,
        );
      }
    }
    if (principal === undefined) {
      if (found.length === 0 && !context.boolean("json"))
        context.stdout("nobody is locked out\n");
      return EXIT.ok;
    }
    if (found.length === 0) {
      throw new GauntletError("not-found", `${principal} is not locked out`);
    }
    if (!context.boolean("yes")) {
      context.stderr(
        "Nothing was lifted. Find out how the secret got into a call, and run it again with --yes\n",
      );
      return EXIT.failed;
    }
    const by = context.env.USER ?? context.env.USERNAME ?? "unknown";
    for (const { stateDir } of found) {
      // The record first. When it cannot be written, the lockout holds.
      const ledger = await Ledger.open({
        ...{ stateDir, alone: false, sync: "always", clock, logger },
      });
      try {
        const data = { principal, by };
        await ledger.write([{ session: "lockouts", type: "lifted", data }]);
        await new Standing(stateDir).lift(principal);
      } finally {
        await ledger.close();
      }
    }
    context.stdout("lifted\n");
    return EXIT.ok;
  },
};
