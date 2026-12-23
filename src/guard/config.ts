import path from "node:path";
import { loadConfig } from "../base/config.ts";
import { type Decoded, decoders as d, decode } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import { digest } from "../base/json.ts";

export type Env = Readonly<Record<string, string | undefined>>;

const seconds = (value: number): number => value * 1000;
const MINUTE = seconds(60);
const KiB = 1024;
const MiB = 1024 * KiB;

// Without an underscore, so that the first __ in files__read_file ends the
// name of the server, whatever the tool is called.
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;

const EFFECTS = ["read", "write", "destructive", "spend", "unknown"] as const;

const toolSettings = d.object({
  effect: d.optional(d.enumeration(EFFECTS)),
  // The results hold nothing that a third party could have written.
  trusted: d.withDefault(d.boolean, false),
  timeout: d.optional(d.duration),
});

const shared = {
  // auto asks the server for the revision without a handshake first.
  protocol: d.withDefault(d.enumeration(["auto", "legacy", "modern"]), "auto"),
  tools: d.withDefault(d.record(toolSettings), {}),
  timeout: d.withDefault(d.duration, MINUTE),
  startTimeout: d.withDefault(d.duration, seconds(30)),
  maxMessage: d.withDefault(d.byteSize, 4 * MiB),
  maxConcurrent: d.withDefault(d.integer({ min: 1, max: 1024 }), 32),
} as const;

const commandServer = d.object({
  command: d.string({ min: 1 }),
  args: d.withDefault(d.array(d.string()), []),
  cwd: d.optional(d.string({ min: 1 })),
  env: d.withDefault(d.record(d.string()), {}),
  // Names of variables of the gateway's own environment.
  passEnv: d.withDefault(d.array(d.string({ min: 1 })), []),
  ...shared,
});

const urlServer = d.object({
  url: d.refine(
    d.string({ min: 1 }),
    (value) => /^https?:$/.test(new URL(value).protocol),
    "an http or https URL",
  ),
  headers: d.withDefault(d.record(d.string()), {}),
  ...shared,
});

const guardConfig = d.object({
  servers: d.record(d.union(commandServer, urlServer)),
  // A file of the policy language. Without one, reads run and everything else
  // needs an approval.
  policy: d.optional(d.string({ min: 1 })),
  mode: d.withDefault(d.enumeration(["enforce", "observe"]), "enforce"),
  lockFile: d.withDefault(d.string({ min: 1 }), "gauntlet.lock.json"),
  stateDir: d.optional(d.string({ min: 1 })),
  principal: d.withDefault(d.string({ min: 1, max: 256 }), "local"),
  labels: d.withDefault(d.record(d.string()), {}),
  // files__read_file. auto: when there is more than one server.
  prefix: d.withDefault(d.enumeration(["auto", "always", "never"]), "auto"),
  passThrough: d.withDefault(
    d.object({
      resources: d.withDefault(d.boolean, false),
      prompts: d.withDefault(d.boolean, false),
      sampling: d.withDefault(d.boolean, false),
      elicitation: d.withDefault(d.boolean, false),
      roots: d.withDefault(d.boolean, false),
    }),
    {
      resources: false,
      prompts: false,
      sampling: false,
      elicitation: false,
      roots: false,
    },
  ),
  approvals: d.withDefault(
    d.object({
      // How long a call waits for a person before the client is told to come
      // back. 0 answers at once.
      wait: d.withDefault(d.duration, seconds(45)),
      expires: d.withDefault(d.duration, 10 * MINUTE),
    }),
    { wait: seconds(45), expires: 10 * MINUTE },
  ),
  results: d.withDefault(
    d.object({
      maxBytes: d.withDefault(d.byteSize, 256 * KiB),
      hidden: d.withDefault(
        d.enumeration(["escape", "strip", "keep"]),
        "escape",
      ),
      redactSecrets: d.withDefault(d.boolean, true),
    }),
    { maxBytes: 256 * KiB, hidden: "escape", redactSecrets: true },
  ),
  // Planted strings that no honest call has a reason to send.
  canaries: d.withDefault(
    d.array(d.string({ min: 8, max: 512 }), { max: 64 }),
    [],
  ),
  journal: d.withDefault(
    d.object({
      // false keeps only the digest of the arguments.
      args: d.withDefault(d.boolean, true),
      // reads-run lets calls to tools that only read go out when the journal
      // cannot be written.
      whenBroken: d.withDefault(
        d.enumeration(["refuse", "reads-run"]),
        "refuse",
      ),
      sync: d.withDefault(
        d.enumeration(["always", "interval", "never"]),
        "always",
      ),
    }),
    { args: true, whenBroken: "refuse", sync: "always" },
  ),
  http: d.withDefault(
    d.object({
      host: d.withDefault(d.string({ min: 1 }), "127.0.0.1"),
      port: d.withDefault(d.integer({ min: 0, max: 65535 }), 7420),
      // Who may connect. The name is the principal of the policy.
      tokens: d.withDefault(d.record(d.string({ min: 16 })), {}),
      // Browser origins. None is let in without being named here.
      origins: d.withDefault(d.array(d.string({ min: 1 })), []),
      // Names a client may use for this host, besides the address itself.
      hosts: d.withDefault(d.array(d.string({ min: 1 })), []),
    }),
    {
      host: "127.0.0.1",
      port: 7420,
      tokens: {},
      origins: [],
      hosts: [],
    },
  ),
});

export type GuardConfig = Decoded<typeof guardConfig>;
export type CommandServer = Decoded<typeof commandServer>;
export type UrlServer = Decoded<typeof urlServer>;
export type ServerConfig = CommandServer | UrlServer;
export type ToolSettings = Decoded<typeof toolSettings>;

// A configuration with every path made absolute.
export type GuardSetup = {
  readonly config: GuardConfig;
  readonly policyFile: string | undefined;
  readonly lockFile: string;
  readonly stateDir: string;
  // Where a server without a cwd runs.
  readonly cwd: string;
};

export async function loadSetup(
  file: string,
  { cwd, env }: { readonly cwd: string; readonly env: Env },
): Promise<GuardSetup> {
  const full = path.resolve(cwd, file);
  const config = await loadConfig(full, guardConfig, { env });
  const base = path.dirname(full);
  return resolveSetup(config, base, env, [full]);
}

export type BareOptions = {
  readonly name: string;
  readonly command?: readonly string[];
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly passEnv?: readonly string[];
  readonly policy?: string;
  readonly observe?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
  readonly stateDir?: string;
  readonly lockFile?: string;
};

// gauntlet guard -- node server.js. The same as a file with one server.
export function bareSetup(
  options: BareOptions,
  { cwd, env }: { readonly cwd: string; readonly env: Env },
): GuardSetup {
  const { command, url } = options;
  const server =
    url !== undefined
      ? { url, headers: options.headers ?? {} }
      : {
          command: command?.[0],
          args: command?.slice(1),
          passEnv: options.passEnv ?? [],
        };
  const config = readConfig({
    servers: { [options.name]: server },
    ...(options.policy === undefined ? {} : { policy: options.policy }),
    mode: options.observe ? "observe" : "enforce",
    labels: options.labels ?? {},
    ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
  });
  const setup = resolveSetup(config, cwd, env, [cwd, server]);
  // No file to put a lock beside. A lock in the directory the client happens
  // to run in would litter it.
  const lockFile =
    options.lockFile === undefined
      ? path.join(setup.stateDir, "gauntlet.lock.json")
      : path.resolve(cwd, options.lockFile);
  return { ...setup, lockFile };
}

export function readConfig(value: unknown): GuardConfig {
  return decode(guardConfig, value);
}

function resolveSetup(
  config: GuardConfig,
  base: string,
  env: Env,
  identity: unknown,
): GuardSetup {
  const names = Object.keys(config.servers);
  if (names.length === 0) {
    throw new GauntletError("invalid-config", "no servers are configured");
  }
  if (names.length > MAX_SERVERS) {
    throw new GauntletError(
      "invalid-config",
      `at most ${MAX_SERVERS} servers fit behind one gateway`,
    );
  }
  for (const name of names) {
    if (SERVER_NAME.test(name)) continue;
    throw new GauntletError(
      "invalid-config",
      `servers.${name}: a server name has letters, digits, and hyphens, at most 32`,
    );
  }
  return {
    config,
    policyFile:
      config.policy === undefined
        ? undefined
        : path.resolve(base, config.policy),
    lockFile: path.resolve(base, config.lockFile),
    stateDir:
      config.stateDir === undefined
        ? path.join(stateRoot(env), digest(identity).slice(0, 16))
        : path.resolve(base, config.stateDir),
    cwd: base,
  };
}

const MAX_SERVERS = 64;

// Where the state directories are that nobody chose a place for.
export function stateRoot(env: Env): string {
  const { XDG_STATE_HOME: state, HOME, USERPROFILE } = env;
  if (state !== undefined && path.isAbsolute(state)) {
    return path.join(state, "gauntlet", "guard");
  }
  const home = HOME ?? USERPROFILE;
  if (home === undefined || home === "") {
    throw new GauntletError(
      "invalid-config",
      "there is no HOME to keep the journal in. Set stateDir or --state-dir",
    );
  }
  return path.join(home, ".local", "state", "gauntlet", "guard");
}
