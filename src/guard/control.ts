import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, unlink } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  request,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { deferred } from "../base/async.ts";
import type { Clock } from "../base/clock.ts";
import { decoders as d, decode } from "../base/decode.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import { atomicWriteFile } from "../base/files.ts";
import { idSource } from "../base/ids.ts";
import type { Json } from "../base/json.ts";
import { type JsonObject, parseJson, sha256 } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import { METRICS_CONTENT_TYPE } from "../base/metrics.ts";
import { Approvals, type ApprovalView } from "./approvals.ts";
import type { Gateway } from "./gateway.ts";
import { Ledger, slotsOf } from "./ledger.ts";

// How another process of the same user asks a running gateway: which calls
// wait, and what a person decided about them. A socket in a directory that
// only the user can open, and a token on top, since the fallback is a port.

const FILE = "control.json";
const SOCKET = "control.sock";
// The address of a socket has 104 bytes on macOS and 108 on Linux.
const MAX_SOCKET_PATH = 100;
const MAX_BODY = 16 * 1024;
const MAX_REPLY = 64 * 1024 * 1024;
const REPLY_TIMEOUT_MS = 5000;

const address = d.object({
  token: d.string({ min: 32 }),
  pid: d.integer(),
  socket: d.optional(d.string()),
  port: d.optional(d.integer({ min: 1, max: 65535 })),
});

export type Control = { close(): Promise<void> };

export async function serveControl(gateway: Gateway): Promise<Control> {
  const { slot } = gateway.ledger;
  await mkdir(slot, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  const socket = path.join(slot, SOCKET);
  const byPath =
    process.platform !== "win32" &&
    Buffer.byteLength(socket) <= MAX_SOCKET_PATH;
  const server = createServer((incoming, response) => {
    handle(gateway, token, incoming, response).catch((error: unknown) => {
      const known = isGauntletError(error);
      if (!known) gateway.logger.error("a control request failed", { error });
      const missing = known && error.code === "not-found";
      send(response, missing ? 404 : 409, {
        error: known ? messageOf(error) : "Internal error",
        code: known ? error.code : "internal",
      });
    });
  });
  const ready = deferred<void>();
  server.once("error", ready.reject);
  if (byPath) {
    // The slot is ours, so a socket that is here belongs to a dead process.
    await unlink(socket).catch(() => {});
    server.listen(socket, () => ready.resolve());
  } else {
    server.listen(0, "127.0.0.1", () => ready.resolve());
  }
  await ready.promise;
  if (byPath) await chmod(socket, 0o600);
  const { port } = byPath ? { port: 0 } : (server.address() as AddressInfo);
  await atomicWriteFile(
    path.join(slot, FILE),
    `${JSON.stringify({ token, pid: process.pid, ...(byPath ? { socket } : { port }) })}\n`,
    { mode: 0o600 },
  );
  // It must not keep the gateway alive after its client has left.
  server.unref();
  return {
    async close() {
      await unlink(path.join(slot, FILE)).catch(() => {});
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

async function handle(
  gateway: Gateway,
  token: string,
  incoming: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const given = Buffer.from(sha256(incoming.headers.authorization ?? ""));
  // A page in a browser can send a request to a port, and always says so.
  if (
    incoming.headers.origin !== undefined ||
    !timingSafeEqual(given, Buffer.from(sha256(`Bearer ${token}`)))
  ) {
    send(response, 403, { error: "Not allowed", code: "denied" });
    return;
  }
  switch (`${incoming.method} ${incoming.url}`) {
    case "GET /metrics":
      response.writeHead(200, { "content-type": METRICS_CONTENT_TYPE });
      response.end(gateway.telemetry.registry.expose());
      return;
    case "GET /pending":
      send(response, 200, { pending: gateway.approvals.list().map(asJson) });
      return;
    case "GET /status":
      send(response, 200, {
        pid: process.pid,
        mode: gateway.config.mode,
        policy: gateway.policy.digest,
        servers: [...gateway.upstreams.values()].map((upstream) => ({
          name: upstream.name,
          state: upstream.state,
          lastFailure: upstream.lastFailure,
        })),
      });
      return;
    case "POST /decide": {
      let body = "";
      for await (const chunk of incoming) {
        body += String(chunk);
        if (body.length > MAX_BODY) {
          throw new GauntletError("limit-exceeded", "the request is too long");
        }
      }
      const { id, granted, by } = decode(decision, parseJson(body));
      const view = await gateway.approvals.decide(id, granted, by);
      gateway.logger.info(
        granted ? "a call was approved" : "a call was denied",
        {
          approval: id,
          by,
        },
      );
      send(response, 200, { approval: asJson(view) });
      return;
    }
    default:
      send(response, 404, { error: "Not found", code: "not-found" });
  }
}

const decision = d.object({
  id: d.string({ min: 1, max: 128 }),
  granted: d.boolean,
  by: d.string({ max: 256 }),
});

function asJson(view: ApprovalView): JsonObject {
  const { args, ...rest } = view;
  return args === undefined ? rest : { ...rest, args };
}

function send(response: ServerResponse, status: number, body: Json): void {
  if (response.headersSent) return;
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

const anyJson = { expects: "JSON", read: (value: unknown) => value as Json };

const views = d.object({
  pending: d.array(
    d.object({
      id: d.string(),
      state: d.enumeration(["pending", "granted", "denied", "used"]),
      session: d.string(),
      principal: d.string(),
      server: d.string(),
      tool: d.string(),
      args: d.optional(d.record(anyJson)),
      exact: d.boolean,
      reason: d.string(),
      expiresAt: d.number(),
    }),
  ),
});

export type PendingApproval = ApprovalView & {
  readonly slot: string;
  // Without a running gateway the decision waits in the journal for the next.
  readonly running: boolean;
};

type Asker = { readonly clock: Clock; readonly logger: Logger };

// Everything that waits in a state directory.
export async function listPending(
  stateDir: string,
  asker: Asker,
): Promise<readonly PendingApproval[]> {
  const found: PendingApproval[] = [];
  for (const slot of await slotsOf(stateDir)) {
    const reply = await ask(slot, "GET", "/pending");
    if (reply) {
      const { pending } = decode(views, reply);
      for (const view of pending) {
        found.push({ ...view, args: view.args, slot, running: true });
      }
      continue;
    }
    for (const view of await fromJournal(slot, asker)) {
      found.push({ ...view, slot, running: false });
    }
  }
  return found;
}

export async function decidePending(
  pending: PendingApproval,
  granted: boolean,
  by: string,
  asker: Asker,
): Promise<void> {
  const { id, slot } = pending;
  if (await ask(slot, "POST", "/decide", { id, granted, by })) return;
  // Opening the journal to write takes its lock, so no gateway is at it.
  const ledger = await Ledger.at(slot, asker);
  try {
    const approvals = approvalsOf(ledger, asker.clock);
    await approvals.restore(ledger.read(1));
    await approvals.decide(id, granted, by);
  } finally {
    await ledger.close();
  }
}

export function statusOf(slot: string): Promise<Json | undefined> {
  return ask(slot, "GET", "/status");
}

async function fromJournal(
  slot: string,
  asker: Asker,
): Promise<readonly ApprovalView[]> {
  let ledger: Ledger;
  try {
    ledger = await Ledger.at(slot, { ...asker, readOnly: true });
  } catch (error) {
    if (isGauntletError(error, "not-found")) return [];
    throw error;
  }
  try {
    const approvals = approvalsOf(ledger, asker.clock);
    await approvals.restore(ledger.read(1));
    return approvals.list();
  } finally {
    await ledger.close();
  }
}

function approvalsOf(ledger: Ledger, clock: Clock): Approvals {
  return new Approvals({
    ledger,
    clock,
    ids: idSource(clock),
    expiresMs: 0,
    onChange() {},
  });
}

// The answer of the gateway in a slot, or undefined when none runs there.
async function ask(
  slot: string,
  method: "GET" | "POST",
  route: string,
  body?: Json,
): Promise<Json | undefined> {
  let text: string;
  try {
    text = await readFile(path.join(slot, FILE), "utf8");
  } catch {
    return undefined;
  }
  const { token, socket, port } = decode(address, parseJson(text));
  const reply = deferred<{ status: number; text: string } | undefined>();
  const outgoing = request(
    {
      method,
      path: route,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      timeout: REPLY_TIMEOUT_MS,
      ...(socket === undefined
        ? { host: "127.0.0.1", port }
        : { socketPath: socket }),
    },
    (response) => {
      let received = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        received += chunk;
        if (received.length > MAX_REPLY) response.destroy();
      });
      response.on("error", reply.reject);
      response.on("end", () =>
        reply.resolve({ status: response.statusCode ?? 0, text: received }),
      );
    },
  );
  outgoing.on("timeout", () => {
    outgoing.destroy(new Error("the gateway does not answer"));
  });
  outgoing.on("error", (error: Error & { code?: string }) => {
    // Left behind by a gateway that was killed.
    if (error.code === "ECONNREFUSED" || error.code === "ENOENT") {
      reply.resolve(undefined);
    } else reply.reject(new GauntletError("unavailable", error.message));
  });
  outgoing.end(body === undefined ? undefined : JSON.stringify(body));
  const answered = await reply.promise;
  if (!answered) return undefined;
  const value = parseJson(answered.text) as JsonObject;
  if (answered.status === 200) return value;
  throw new GauntletError(
    value.code === "not-found" ? "not-found" : "conflict",
    String(value.error),
  );
}
