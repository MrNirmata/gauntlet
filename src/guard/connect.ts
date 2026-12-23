import { withDeadline } from "../base/async.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import { isRecord, type JsonObject } from "../base/json.ts";
import {
  HttpChannel,
  type MirroredParam,
  mirroredParams,
  paramHeaders,
} from "./http-client.ts";
import type { Line } from "./lines.ts";
import { type Channel, Peer, type RequestOptions } from "./peer.ts";
import { startProcess } from "./process.ts";
import {
  ERROR,
  type Era,
  encodeMessage,
  LATEST_LEGACY,
  LEGACY,
  META,
  MODERN,
  objectAt,
  type ParsedMessage,
  parseMessage,
  RpcFailure,
} from "./protocol.ts";
import type { UpstreamOptions } from "./upstream.ts";

export type ConnectOptions = Omit<UpstreamOptions, "onState" | "prng"> & {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  // The server is gone without having been asked to go.
  onEnd(reason: string): void;
};

export type Connection = {
  readonly version: string;
  readonly capabilities: JsonObject;
  request(
    method: string,
    params: JsonObject,
    options: RequestOptions,
  ): Promise<JsonObject>;
  ping(timeoutMs: number): Promise<void>;
  // For a server that no longer listens: no waiting for it to leave.
  abandon(): void;
  close(): Promise<void>;
};

type Wire = {
  readonly peer: Peer;
  use(version: string): void;
  learn(tools: readonly JsonObject[]): void;
  kill(): void;
  close(): Promise<void>;
};

const CLIENT = { name: "gauntlet-guard", version: "1" };

// A server of the older revisions may pass over a request it does not know
// without a word. This is how long the gateway waits before it takes the
// silence for a no.
const PROBE_MS = 2000;

// Opens a connection and finds out which revision the server speaks.
export async function connect(options: ConnectOptions): Promise<Connection> {
  let wire = await openWire(options);
  try {
    const { protocol } = options.config;
    let era: Era = protocol === "legacy" ? "legacy" : "modern";
    let version: string = MODERN;
    let capabilities: JsonObject = {};
    if (era === "modern") {
      const found = await discover(wire, options);
      if (found) {
        capabilities = found;
      } else if (protocol === "modern") {
        throw new GauntletError(
          "unavailable",
          `${options.name} does not speak ${MODERN}`,
        );
      } else {
        era = "legacy";
        if (wire.peer.failed) {
          // Some servers end when the first message is not initialize.
          await wire.close();
          wire = await openWire(options);
        }
      }
    }
    if (era === "legacy") {
      const answer = await withDeadline(
        options.clock,
        options.timeoutMs,
        options.signal,
        (signal) => initialize(wire, options, signal),
      );
      version = answer.version;
      capabilities = answer.capabilities;
    }
    return connection(wire, options, era, version, capabilities);
  } catch (error) {
    // One that did not get this far gets no time to say goodbye.
    wire.kill();
    await wire.close();
    throw error;
  }
}

function connection(
  wire: Wire,
  options: ConnectOptions,
  era: Era,
  version: string,
  capabilities: JsonObject,
): Connection {
  const { peer } = wire;
  const meta = era === "modern" ? modernMeta(options.capabilities) : undefined;
  const listening = new AbortController();
  const request: Connection["request"] = async (method, params, given) => {
    const sent = meta
      ? { ...params, _meta: { ...objectAt(params, "_meta"), ...meta } }
      : params;
    const result = await peer.request(method, sent, given);
    if (method === "tools/list" && Array.isArray(result.tools)) {
      wire.learn(result.tools.filter(isRecord) as JsonObject[]);
    }
    return result;
  };
  if (
    era === "modern" &&
    objectAt(capabilities, "tools").listChanged === true
  ) {
    // The only way to hear of changes in this revision. A server that ends
    // the stream is not asked again: a changed tool is found out about when
    // the list is read next.
    request(
      "subscriptions/listen",
      { notifications: { toolsListChanged: true } },
      { timeoutMs: 0, endless: true, signal: listening.signal },
    ).catch(() => {});
  }
  return {
    version,
    capabilities,
    request,
    async ping(timeoutMs) {
      const method = era === "modern" ? "server/discover" : "ping";
      try {
        await request(method, {}, { timeoutMs });
      } catch (error) {
        // Any answer will do.
        if (!(error instanceof RpcFailure)) throw error;
      }
    },
    abandon: () => {
      peer.fail(new GauntletError("unavailable", `${options.name} hangs`));
      wire.kill();
    },
    async close() {
      listening.abort();
      peer.fail(new GauntletError("unavailable", `${options.name} is closed`));
      await wire.close();
    },
  };
}

function modernMeta(capabilities: JsonObject): JsonObject {
  return {
    [META.version]: MODERN,
    [META.clientInfo]: CLIENT,
    [META.clientCapabilities]: capabilities,
  };
}

// The capabilities of a server that speaks the modern revision, or undefined
// for one that does not.
async function discover(
  wire: Wire,
  options: ConnectOptions,
): Promise<JsonObject | undefined> {
  wire.use(MODERN);
  try {
    const result = await wire.peer.request(
      "server/discover",
      { _meta: modernMeta(options.capabilities) },
      {
        timeoutMs: Math.min(PROBE_MS, options.timeoutMs),
        signal: options.signal,
      },
    );
    const { supportedVersions } = result;
    if (
      Array.isArray(supportedVersions) &&
      supportedVersions.includes(MODERN)
    ) {
      return objectAt(result, "capabilities");
    }
    return undefined;
  } catch (error) {
    if (options.signal.aborted) throw error;
    return undefined;
  }
}

async function initialize(
  wire: Wire,
  options: ConnectOptions,
  signal: AbortSignal,
): Promise<{ version: string; capabilities: JsonObject }> {
  wire.use(LATEST_LEGACY);
  const result = await wire.peer.request(
    "initialize",
    {
      protocolVersion: LATEST_LEGACY,
      capabilities: options.capabilities,
      clientInfo: CLIENT,
    },
    { timeoutMs: options.timeoutMs, signal },
  );
  const { protocolVersion } = result;
  const known: readonly unknown[] = [...LEGACY, ...OLDER];
  if (typeof protocolVersion !== "string" || !known.includes(protocolVersion)) {
    throw new GauntletError(
      "unavailable",
      `${options.name} speaks a protocol revision the gateway does not know`,
    );
  }
  wire.use(protocolVersion);
  await wire.peer.notify("notifications/initialized", {});
  return {
    version: protocolVersion,
    capabilities: objectAt(result, "capabilities"),
  };
}

// Servers of these revisions are still about, and what the gateway sends them
// has not changed since.
const OLDER = ["2025-03-26", "2024-11-05"];

async function openWire(options: ConnectOptions): Promise<Wire> {
  const { config, logger, name } = options;
  const log = logger.with({ server: name });
  let closing = false;
  const take = (parsed: ParsedMessage): void => {
    if (parsed.ok) {
      peer.receive(parsed.message);
      return;
    }
    log.warn("a server sent something that is not a message", {
      reason: parsed.error.message,
    });
    // Most often a line that a library printed. With an id it is an answer
    // that cannot be read, and waiting for a better one is no use.
    if (parsed.id !== null) {
      peer.receive({
        kind: "error",
        id: parsed.id,
        error: {
          code: ERROR.internal,
          message: `${name} sent an answer that is not valid: ${parsed.error.message}`,
        },
      });
    }
  };
  const makePeer = (channel: Channel): Peer =>
    new Peer({
      channel,
      clock: options.clock,
      onRequest: options.onRequest,
      onNotification: (method) => {
        if (method === "notifications/tools/list_changed") {
          options.onListChanged();
        }
      },
    });
  let peer: Peer;
  if ("url" in config) {
    let mirrored = new Map<string, readonly MirroredParam[]>();
    const channel = new HttpChannel({
      name,
      url: config.url,
      headers: config.headers,
      fetch: options.fetch,
      clock: options.clock,
      maxMessageBytes: config.maxMessage,
      onMessage: take,
      paramHeaders: (tool, args) =>
        paramHeaders(mirrored.get(tool) ?? [], args),
    });
    peer = makePeer(channel);
    return {
      peer,
      use: (version) => channel.use(version),
      learn: (tools) => {
        mirrored = new Map(tools.map(readMirrored));
      },
      kill: () => {},
      close: () => channel.close(),
    };
  }
  const server = await startProcess({
    name,
    command: config.command,
    args: config.args,
    cwd: options.cwd,
    env: options.env,
    maxMessageBytes: config.maxMessage,
    stop: options.stop,
    clock: options.clock,
    logger: log,
    onLine: (line: Line) => {
      if (line.ok) {
        take(parseMessage(line.text));
        return;
      }
      const what =
        line.problem === "too-long"
          ? `over ${config.maxMessage} bytes`
          : "not UTF-8";
      log.warn("a server sent a message that was dropped", { reason: what });
      peer.lost(
        new GauntletError("limit-exceeded", `the answer of ${name} is ${what}`),
      );
    },
  });
  peer = makePeer({
    answersInSend: false,
    send: (message) => server.write(encodeMessage(message)),
    close: () => server.stop(),
  });
  void server.ended.then((how) => {
    peer.fail(new GauntletError("unavailable", `${name} ended ${how}`));
    if (!closing) options.onEnd(`it ended ${how}`);
  });
  return {
    peer,
    use() {},
    learn() {},
    kill: () => server.kill(),
    async close() {
      closing = true;
      await server.stop();
    },
  };
}

function readMirrored(
  tool: JsonObject,
): readonly [string, readonly MirroredParam[]] {
  const name = String(tool.name);
  try {
    return [name, mirroredParams(objectAt(tool, "inputSchema"))];
  } catch (error) {
    if (!isGauntletError(error)) throw error;
    return [name, []];
  }
}
