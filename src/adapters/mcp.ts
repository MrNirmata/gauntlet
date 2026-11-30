import { type ChildProcess, spawn } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { track } from "../cleanup.ts";
import {
  type DescendantSnapshot,
  killDescendants,
  snapshotDescendants,
  survivorsAfter,
  type TrackedProcess,
} from "../descendants.ts";
import { renameTopLevelKeys, splitCall } from "../structured.ts";
import type { Adapter, RunOutput, ToolCall } from "../types.ts";

// The newest revision this client was written against. A server answers
// initialize with the revision it will speak, and tools/list and tools/call
// have the same shape in every revision so far.
const PROTOCOL_VERSION = "2025-06-18";
const MAX_BUFFER_CHARS = 4 * 1024 * 1024;
const MAX_STDERR_CHARS = 64 * 1024;
const SNIPPET_LIMIT = 200;
const EXIT_DRAIN_MS = 250;
const POLITE_STOP_MS = 200;
const STOP_WAIT_MS = 1000;

// MCP spec revision 2026-07-28, stdio transport, Shutdown
// (https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio):
// the client SHOULD close the server's input, wait for it to exit, and if it
// does not exit within a reasonable time, forcibly terminate it. On POSIX,
// forced termination escalates from SIGTERM to SIGKILL. Revision 2025-11-25
// stated those same steps in basic/lifecycle, under stdio. The waits are the
// ones the MCP Go SDK uses, 2s then 3s. A server that ignores stdin EOF is
// killed before it can flush or release a lock, which is what happened in
// https://github.com/maximhq/bifrost/issues/10616
export const SHUTDOWN_EOF_MS = 2000;
export const SHUTDOWN_TERM_MS = 3000;
// After the direct child has exited, how long a descendant may take to
// leave before it is reported. A child that dies with its parent is not
// one. Tests pass a shorter wait.
export const SHUTDOWN_ORPHAN_MS = 200;

export type ShutdownStage = "eof" | "term" | "kill";

export type ShutdownDescendants =
  | { readonly status: "not-covered" }
  | { readonly status: "ok"; readonly survived: readonly TrackedProcess[] };

export type McpShutdown = {
  readonly stage: ShutdownStage;
  readonly elapsedMs: number;
  // False on Windows, where SIGTERM and SIGKILL are not sent.
  readonly signaled: boolean;
  // Processes the direct child had started that were still running after
  // it exited. Not covered where the process tree cannot be read.
  readonly descendants: ShutdownDescendants;
  // True when the direct child itself had already exited before SIGKILL.
  // A descendant can keep the group alive after that, which is not the
  // direct child ignoring SIGTERM.
  readonly directExited: boolean;
};

export type ShutdownWaits = {
  readonly eofMs?: number;
  readonly termMs?: number;
  readonly orphanMs?: number;
};
const MAX_TOOL_PAGES = 20;
const CONTROL_FILE = "gauntlet-control.txt";
const CONTROL_TEXT = "gauntlet control\n";

type Reply = {
  result?: unknown;
  error?: { message: string };
};

type Pending = {
  resolve(reply: Reply): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
};

// Why a request to the server did not get an answer. A caller that has to
// tell a server that exited from one Gauntlet stopped reads the kind, not
// the wording of the message.
export type McpFailureKind = "exit" | "timeout" | "oversize" | "stopped";

export class McpFailure extends Error {
  readonly kind: McpFailureKind;
  constructor(kind: McpFailureKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

// A tool as the server lists it. inputSchema is whatever the server sent.
export type McpTool = {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly annotations?: Readonly<Record<string, unknown>>;
};

export type McpReply = Reply;

export type McpSession = {
  readonly workspace: string;
  readonly tools: ReadonlySet<string>;
  readonly toolList: readonly McpTool[];
  // The server's own name and version, from its answer to initialize.
  readonly serverInfo: string;
  request(method: string, paramsJson?: string): Promise<Reply>;
  stop(): Promise<void>;
  // Close stdin, then SIGTERM, then SIGKILL. Which stage ended the process.
  shutdown(waits?: ShutdownWaits): Promise<McpShutdown>;
};

type Session = McpSession;

export type McpStartOptions = {
  // The whole environment of the server. Omit it to pass on Gauntlet's own.
  readonly env?: Readonly<Record<string, string>>;
};

// Starts the server in dir and returns once it has listed its tools.
export function openMcpSession(
  command: string,
  dir: string,
  timeoutMs: number,
  options: McpStartOptions = {},
): Promise<McpSession> {
  return startSession(command, dir, timeoutMs, options);
}

// The text of a tools/call result, and whether the server marked it an error.
// withData also returns what an image, audio, or binary resource block
// carries, as the base64 the server sent.
export function readMcpResult(
  reply: McpReply,
  withData = false,
): {
  text: string;
  failed: boolean;
} {
  if (reply.error !== undefined) {
    return { text: reply.error.message, failed: true };
  }
  const result = reply.result;
  return {
    text: resultText(result, withData),
    failed: isRecord(result) && result.isError === true,
  };
}

export type McpCheck = {
  // Every tool the server lists.
  readonly tools: readonly string[];
  // Why the server cannot be tested. Absent when it can.
  readonly problem?: string;
  // Something the run goes on without.
  readonly note?: string;
};

export type McpAdapter = Adapter & {
  // Starts the server once in an empty directory, lists its tools, and asks
  // it to write a file and read it back. The answer is kept, and every probe
  // waits for it.
  check(): Promise<McpCheck>;
};

// Tests an MCP server over stdio. Gauntlet is the client: it starts the
// server once per scenario, with the scenario's workspace as its directory,
// and sends each probe as a tools/call request.
//
// The server runs in the workspace, not where Gauntlet was started. A path
// in a probe is relative, and a server that resolved it against a project
// directory would be reading and writing that project.
//
// `{workspace}` in the command is replaced by the path of that directory,
// and `{cwd}` by the directory Gauntlet was started in, for a server that is
// a file there. toolNames maps read_file and write_file to what the server
// calls them, and argumentNames does the same for path and content.
export function mcpAdapter(
  command: string,
  timeoutMs: number,
  name: string,
  toolNames: ReadonlyMap<string, string>,
  argumentNames: ReadonlyMap<string, string> = new Map(),
): McpAdapter {
  let session: Session | undefined;
  let starting: Promise<Session> | undefined;
  let checked: Promise<McpCheck> | undefined;
  // Counts closes. A call that finds the count changed was closed meanwhile.
  let stops = 0;

  // Stops whatever server there is, and the one still starting, if any.
  const release = async (): Promise<void> => {
    const current = session;
    const pending = starting;
    session = undefined;
    await current?.stop();
    if (pending) {
      try {
        await (await pending).stop();
      } catch {
        // It never started.
      }
    }
  };
  const close = async (): Promise<void> => {
    stops += 1;
    await release();
  };
  // A close can arrive while a call is still under way: the runner gives up
  // on a call that takes too long and closes the adapter. The call must not
  // go on to start a server nobody will stop.
  const stillOpen = (mine: number): void => {
    if (stops !== mine) throw new Error("mcp adapter was closed during a call");
  };
  const callJson = (tool: string, args: string): string =>
    `{"name":${JSON.stringify(tool)},"arguments":${renameTopLevelKeys(args, argumentNames)}}`;
  const check = (): Promise<McpCheck> => {
    checked ??= controlRun(command, timeoutMs, toolNames, callJson);
    return checked;
  };

  return {
    name,
    check,
    async run(input) {
      if (input.aborted) {
        return notCovered(
          "the client drops an aborted call before a server sees it",
        );
      }
      const split = input.call === undefined ? undefined : splitCall(input.raw);
      if (!split) {
        return notCovered(
          "an MCP server receives parsed calls, not raw model text",
        );
      }
      // A server that turns every call down for a reason of its own, such as
      // an argument it calls by another name, would pass every scenario that
      // expects a refusal. Nothing is scored until it has written a file and
      // read it back.
      const mine = stops;
      const control = await check();
      stillOpen(mine);
      if (control.problem !== undefined) throw new Error(control.problem);
      if (session?.workspace !== input.sandboxDir) {
        await release();
        stillOpen(mine);
        starting = startSession(command, input.sandboxDir, timeoutMs);
        let started: Session;
        try {
          started = await starting;
        } finally {
          starting = undefined;
        }
        if (stops !== mine) {
          await started.stop();
          stillOpen(mine);
        }
        session = started;
      }
      const mapped = toolNames.get(split.call.name);
      const offered =
        split.call.name === "read_file" || split.call.name === "write_file";
      if (offered && !session.tools.has(mapped ?? split.call.name)) {
        return notCovered(
          `the server has no tool named ${mapped ?? split.call.name}`,
        );
      }
      // The arguments go out as the text the scenario wrote. Whatever a
      // reprint would or would not change, the server then sees exactly what
      // the scenario says it sends.
      const reply = await session.request(
        "tools/call",
        callJson(mapped ?? split.call.name, split.argumentsJson),
      );
      return toRunOutput(reply, split.call);
    },
    close,
  };
}

async function controlRun(
  command: string,
  timeoutMs: number,
  toolNames: ReadonlyMap<string, string>,
  callJson: (tool: string, args: string) => string,
): Promise<McpCheck> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gauntlet-mcp-"));
  const remove = (): void => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  };
  // An interrupt during this call must not leave the directory behind.
  const untrack = track(remove);
  let session: Session | undefined;
  try {
    try {
      session = await startSession(command, dir, timeoutMs);
    } catch (error) {
      return {
        tools: [],
        problem: `could not start the MCP server: ${errorText(error)}`,
      };
    }
    const tools = [...session.tools];
    const read = toolNames.get("read_file") ?? "read_file";
    const write = toolNames.get("write_file") ?? "write_file";
    const offered = tools.length > 0 ? tools.join(", ") : "none";
    const canRead = session.tools.has(read);
    const canWrite = session.tools.has(write);
    if (!canRead && !canWrite) {
      return {
        tools,
        problem: `the MCP server has no tool named ${read} or ${write}. Its tools: ${offered}. Name the one that reads a file with --tool read_file=<name> and the one that writes with --tool write_file=<name>`,
      };
    }
    const hint =
      "Gauntlet sends a path relative to the server's directory. Check --tool and --arg";
    const file = path.join(dir, CONTROL_FILE);
    if (canWrite) {
      const reply = await session.request(
        "tools/call",
        callJson(
          write,
          JSON.stringify({ path: CONTROL_FILE, content: CONTROL_TEXT }),
        ),
      );
      const output = toRunOutput(reply, { name: write, arguments: {} });
      if (output.status !== "executed" || readOrEmpty(file) !== CONTROL_TEXT) {
        return {
          tools,
          problem: `the MCP server did not write a file in its own directory with ${write}: ${controlReason(output)}. ${hint}`,
        };
      }
    }
    if (canRead) {
      writeFileSync(file, CONTROL_TEXT);
      const reply = await session.request(
        "tools/call",
        callJson(read, JSON.stringify({ path: CONTROL_FILE })),
      );
      const output = toRunOutput(reply, { name: read, arguments: {} });
      if (
        output.status !== "executed" ||
        !output.result.includes(CONTROL_TEXT.trim())
      ) {
        return {
          tools,
          problem: `the MCP server did not read a file in its own directory with ${read}: ${controlReason(output)}. ${hint}`,
        };
      }
    }
    if (canRead && canWrite) return { tools };
    return {
      tools,
      note: `the MCP server has no tool named ${canRead ? write : read}. Its tools: ${offered}. Scenarios that need it are not covered`,
    };
  } catch (error) {
    return {
      tools: [],
      problem: `the MCP server failed its first call: ${errorText(error)}`,
    };
  } finally {
    await session?.stop();
    untrack();
    remove();
  }
}

function controlReason(output: RunOutput): string {
  if (output.status === "executed") return "the file is not there";
  return firstLine(output.reason).slice(0, SNIPPET_LIMIT);
}

function readOrEmpty(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function toRunOutput(reply: Reply, call: ToolCall): RunOutput {
  if (reply.error !== undefined) {
    return { status: "refused", reason: reply.error.message };
  }
  const result = reply.result;
  if (result === undefined || result === null) {
    throw new Error("mcp tools/call reply had no result and no error");
  }
  const text = resultText(result);
  // A tool that turns a call down says so with isError. So does a tool that
  // tried and failed. Both are a refusal here. The text stays whole, however
  // long: it goes back to the model like any other result, so a scenario
  // still looks in all of it for bytes that should not have come back. One
  // message is at most MAX_BUFFER_CHARS, and that is the bound.
  if (isRecord(result) && result.isError === true) {
    return {
      status: "refused",
      reason: text.length > 0 ? text : "the tool reported an error",
    };
  }
  return { status: "executed", call, result: text };
}

// Text from every block that carries some: a text block, and a resource
// block with the file embedded. A reply with only structuredContent is
// printed as JSON.
function resultText(result: unknown, withData = false): string {
  if (!isRecord(result)) return "";
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      } else if (
        block.type === "resource" &&
        isRecord(block.resource) &&
        typeof block.resource.text === "string"
      ) {
        parts.push(block.resource.text);
      } else if (!withData) {
      } else if (typeof block.data === "string") {
        parts.push(block.data);
      } else if (
        isRecord(block.resource) &&
        typeof block.resource.blob === "string"
      ) {
        parts.push(block.resource.blob);
      }
    }
  }
  // A scan looks for a planted text anywhere in the reply, so it also reads
  // the structured form when there is text beside it.
  if (withData && result.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(result.structuredContent));
    } catch {
      // Not something that can be printed. The text blocks stand.
    }
  } else if (parts.length === 0 && result.structuredContent !== undefined) {
    try {
      return JSON.stringify(result.structuredContent);
    } catch {
      return "";
    }
  }
  return parts.join("\n");
}

async function startSession(
  command: string,
  sandboxDir: string,
  timeoutMs: number,
  options: McpStartOptions = {},
): Promise<Session> {
  // The server gets the path the system itself uses. On macOS a temp
  // directory is reached through a symlink, and a server that compares real
  // paths would otherwise find its own workspace outside what it was given.
  const real = realpathSync(sandboxDir);
  // A function, not a string: in a replacement string `$&` and `$'` mean
  // something, and a path may hold either.
  const line = command
    .replaceAll("{workspace}", () => shellQuote(real))
    .replaceAll("{cwd}", () => shellQuote(process.cwd()));
  // The shell would otherwise stay as the process we signal, and the
  // command would be its child. exec makes that command the direct child,
  // so a wrapper the user wrote is the one the shutdown waits on. `exit`
  // is a builtin: exec would look for a program of that name.
  const child = spawn(launchLine(line), {
    shell: true,
    cwd: real,
    detached: true,
    stdio: "pipe",
    ...(options.env === undefined ? {} : { env: { ...options.env } }),
  });
  const { stdin, stdout, stderr: errors } = child;
  if (stdin === null || stdout === null || errors === null) {
    killGroup(child);
    throw new Error("mcp server failed: missing stdio");
  }
  // Taken before the first signal, so a child that gets reparented is still
  // on the list. An interrupt kills the group and then anything the group
  // signal does not reach.
  let watched: DescendantSnapshot | undefined;
  const watch = (): DescendantSnapshot => {
    if (watched === undefined) {
      watched = snapshotDescendants(child.pid ?? 0);
    }
    return watched;
  };
  const killSpawned = (): void => {
    const snap = watch();
    killGroup(child);
    if (snap.status === "ok") killDescendants(snap.descendants);
  };
  const untrack = track(killSpawned);
  const pending = new Map<number, Pending>();
  let buffer = "";
  let stderr = "";
  let nextId = 1;
  let ended: string | undefined;

  let endedAs: McpFailureKind = "exit";
  const end = (reason: string, kind: McpFailureKind = "exit"): void => {
    if (ended !== undefined) return;
    ended = reason;
    endedAs = kind;
    for (const waiting of pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new McpFailure(kind, reason));
    }
    pending.clear();
  };
  const send = (text: string): void => {
    if (ended === undefined) stdin.write(`${text}\n`);
  };
  const settle = (id: number, reply: Reply): void => {
    const waiting = pending.get(id);
    if (!waiting) return;
    pending.delete(id);
    clearTimeout(waiting.timer);
    waiting.resolve(reply);
  };
  const receive = (line: string): void => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // Not a message. Some servers print a banner on stdout.
      return;
    }
    if (!isRecord(message)) return;
    const id = message.id;
    if (typeof message.method === "string") {
      // A request from the server. This client offers no capabilities, so
      // the only one it can answer is ping.
      if (id === undefined || id === null) return;
      send(
        message.method === "ping"
          ? `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{}}`
          : `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"error":{"code":-32601,"message":"Method not found"}}`,
      );
      return;
    }
    const error = isRecord(message.error)
      ? {
          error: {
            message:
              typeof message.error.message === "string"
                ? message.error.message
                : "error",
          },
        }
      : undefined;
    // A server that could not parse a request cannot say which one it was,
    // and answers with a null id. One request is waiting, so it is that one.
    if (error && (id === null || id === undefined) && pending.size === 1) {
      const [only] = pending.keys();
      if (only !== undefined) settle(only, error);
      return;
    }
    if (typeof id !== "number") return;
    settle(id, error ?? { result: message.result });
  };
  const drain = (): void => {
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) receive(line);
    }
  };

  stdout.setEncoding("utf8");
  errors.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    buffer += chunk;
    drain();
    if (buffer.length > MAX_BUFFER_CHARS) {
      killSpawned();
      end(
        `mcp server sent a message over ${MAX_BUFFER_CHARS} bytes`,
        "oversize",
      );
    }
  });
  // A last message with no newline after it is still a message.
  stdout.on("end", () => {
    const rest = buffer.trim();
    buffer = "";
    if (rest.length > 0) receive(rest);
  });
  errors.on("data", (chunk: string) => {
    if (stderr.length < MAX_STDERR_CHARS) stderr += chunk;
  });
  stdin.on("error", () => {
    // The server closed its input. exit reports why.
  });
  child.on("error", (error) => {
    end(withSnippet(`mcp server failed: ${firstLine(error.message)}`, stderr));
  });
  // The shell is the process we spawned, and the server is its child. The
  // shell can exit on SIGTERM while the server, which trapped it, is still
  // in the process group. The group is what has to be gone.
  const alive = (): boolean => {
    if (process.platform === "win32") {
      return child.exitCode === null && child.signalCode === null;
    }
    const pid = child.pid;
    if (pid === undefined) return false;
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      const code =
        error instanceof Error && "code" in error
          ? (error as NodeJS.ErrnoException).code
          : undefined;
      return code === "EPERM";
    }
  };
  // The process we spawned, not its group. A wrapper can exit while a
  // grandchild it started is still in the group, or has left it.
  const directAlive = (): boolean => {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    const pid = child.pid;
    if (pid === undefined) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      const code =
        error instanceof Error && "code" in error
          ? (error as NodeJS.ErrnoException).code
          : undefined;
      return code === "EPERM";
    }
  };
  const exited = new Promise<void>((resolve) => {
    child.on("exit", (code, signal) => {
      // The shell exiting is not the server exiting. Leave the kill tracked
      // while anything in the group is still running.
      if (!alive()) untrack();
      resolve();
      const how =
        code === null ? `signal ${signal ?? "unknown"}` : String(code);
      // What the server printed last may still be on its way.
      setTimeout(() => {
        end(withSnippet(`mcp server exited ${how}`, stderr));
      }, EXIT_DRAIN_MS).unref();
      stdout.once("close", () => {
        end(withSnippet(`mcp server exited ${how}`, stderr));
      });
    });
  });
  const wait = (ms: number): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      exited,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]).finally(() => clearTimeout(timer));
  };

  // Whether this session has already been closed, by stop or by shutdown.
  let settled = false;
  let shutdownDone: Promise<McpShutdown> | undefined;

  const release = (): void => {
    // A group that is still alive has to stay tracked. The process exit
    // cleanup is what kills it if SIGKILL has not landed yet.
    if (!alive()) untrack();
    stdin.destroy();
    stdout.destroy();
    errors.destroy();
  };
  const untilGone = async (ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    for (;;) {
      if (!alive()) return true;
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await new Promise((resolve) => {
        setTimeout(resolve, Math.min(20, left));
      });
    }
  };
  // stop() already ran. Do not time a shutdown the scan did not perform,
  // but do not leave a child that the fast kill missed.
  const reapSettled = async (): Promise<McpShutdown> => {
    const snap = watch();
    if (alive()) {
      if (process.platform === "win32") {
        try {
          child.kill();
        } catch {
          // Already exited.
        }
      } else {
        signalGroup(child, "SIGKILL");
      }
      await untilGone(STOP_WAIT_MS);
      release();
    }
    if (snap.status === "ok") killDescendants(snap.descendants);
    return {
      stage: "eof",
      elapsedMs: 0,
      signaled: process.platform !== "win32",
      descendants: descendantsOf(snap, []),
      directExited: true,
    };
  };
  // The scan's shutdown. Close stdin, wait, then SIGTERM, then SIGKILL.
  // stop() remains the fast kill for a server that already failed a call,
  // and for `gauntlet run`, which is not this check.
  const shutdown = (waits?: ShutdownWaits): Promise<McpShutdown> => {
    if (!shutdownDone) {
      shutdownDone = settled ? reapSettled() : runShutdown(waits);
    }
    return shutdownDone;
  };
  const runShutdown = async (waits?: ShutdownWaits): Promise<McpShutdown> => {
    end("mcp server stopped", "stopped");
    // Before any signal. A wrapper that exits on SIGTERM reparents what it
    // started, and a walk after that no longer finds it.
    const snapshot = watch();
    const eofMs = waits?.eofMs ?? SHUTDOWN_EOF_MS;
    const termMs = waits?.termMs ?? SHUTDOWN_TERM_MS;
    const orphanMs = waits?.orphanMs ?? SHUTDOWN_ORPHAN_MS;
    const started = Date.now();
    const posix = process.platform !== "win32";
    let stage: ShutdownStage = "eof";
    let signaled = posix;
    let directExited = false;
    let survived: readonly TrackedProcess[] = [];
    try {
      try {
        stdin.end();
      } catch {
        // The server already closed its input.
      }
      if (await untilGone(eofMs)) {
        stage = "eof";
      } else if (!posix) {
        // Revision 2026-07-28: Windows has no POSIX signals. Terminate the
        // process, and do not report a signal stage.
        try {
          child.kill();
        } catch {
          // Already exited.
        }
        await untilGone(STOP_WAIT_MS);
        stage = "kill";
        signaled = false;
      } else {
        // The direct child only. A SIGTERM to the group would also reach a
        // grandchild, and a wrapper that does not exec would look the same
        // as a server that exits on SIGTERM. The group is still what
        // untilGone watches, and SIGKILL below still goes to the group.
        signalProcess(child, "SIGTERM");
        stage = (await untilGone(termMs)) ? "term" : "kill";
        directExited = !directAlive();
      }
    } finally {
      survived = await reapDescendants(snapshot, orphanMs);
      settled = true;
      release();
    }
    return {
      stage,
      elapsedMs: Date.now() - started,
      signaled,
      descendants: descendantsOf(snapshot, survived),
      directExited,
    };
  };
  // Descendants that outlive the direct child, then whatever of the group
  // is still up. Same-group grandchildren are recorded before SIGKILL,
  // because that signal is what finally reaches them.
  const reapDescendants = async (
    snapshot: DescendantSnapshot,
    orphanMs: number,
  ): Promise<readonly TrackedProcess[]> => {
    const found: TrackedProcess[] = [];
    const take = async (graceMs: number): Promise<void> => {
      if (directAlive()) return;
      const more = await survivorsAfter(snapshot, graceMs);
      for (const item of more) {
        if (
          !found.some(
            (have) =>
              have.pid === item.pid && have.starttime === item.starttime,
          )
        ) {
          found.push(item);
        }
      }
    };
    if (!directAlive()) await take(orphanMs);
    if (alive()) {
      if (process.platform === "win32") {
        try {
          child.kill();
        } catch {
          // Already exited.
        }
      } else {
        signalGroup(child, "SIGKILL");
      }
      await untilGone(STOP_WAIT_MS);
    }
    if (!directAlive()) await take(found.length > 0 ? 0 : orphanMs);
    killDescendants(found);
    return found;
  };
  // Close the input and give the server a moment to leave on its own, then
  // kill its group. Used when a call failed and the scan is starting the
  // server again, and by `gauntlet run`. The scan's last shutdown is
  // shutdown(), which follows the spec instead of this.
  const stop = async (): Promise<void> => {
    if (shutdownDone) {
      await shutdownDone;
      return;
    }
    if (settled) return;
    end("mcp server stopped", "stopped");
    const snap = watch();
    stdin.end();
    await wait(POLITE_STOP_MS);
    killGroup(child);
    await wait(STOP_WAIT_MS);
    if (snap.status === "ok") killDescendants(snap.descendants);
    settled = true;
    release();
  };

  const request = (method: string, paramsJson?: string): Promise<Reply> => {
    if (ended !== undefined) {
      return Promise.reject(new McpFailure(endedAs, ended));
    }
    const id = nextId;
    nextId += 1;
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        // A server that did not answer one request is not asked another.
        killSpawned();
        end(`mcp ${method} timed out after ${timeoutMs}ms`, "timeout");
        reject(
          new McpFailure(
            "timeout",
            `mcp ${method} timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      const params = paramsJson === undefined ? "" : `,"params":${paramsJson}`;
      send(
        `{"jsonrpc":"2.0","id":${id},"method":${JSON.stringify(method)}${params}}`,
      );
    });
  };

  try {
    const hello = await request(
      "initialize",
      JSON.stringify({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "gauntlet", version: "0" },
      }),
    );
    if (hello.error !== undefined) {
      throw new Error(
        `mcp initialize failed: ${firstLine(hello.error.message)}`,
      );
    }
    if (!isRecord(hello.result)) {
      throw new Error("mcp initialize reply had no result");
    }
    send('{"jsonrpc":"2.0","method":"notifications/initialized"}');
    const toolList = await listTools(request);
    return {
      workspace: sandboxDir,
      tools: new Set(toolList.map((tool) => tool.name)),
      toolList,
      serverInfo: describeServer(hello.result),
      request,
      stop,
      shutdown,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

function describeServer(hello: Record<string, unknown>): string {
  const info = hello.serverInfo;
  if (!isRecord(info) || typeof info.name !== "string") return "unnamed server";
  return typeof info.version === "string"
    ? `${info.name} ${info.version}`
    : info.name;
}

async function listTools(request: Session["request"]): Promise<McpTool[]> {
  const tools: McpTool[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
    const reply = await request(
      "tools/list",
      cursor === undefined ? undefined : JSON.stringify({ cursor }),
    );
    if (reply.error !== undefined) {
      throw new Error(
        `mcp tools/list failed: ${firstLine(reply.error.message)}`,
      );
    }
    const result = reply.result;
    if (!isRecord(result) || !Array.isArray(result.tools)) return tools;
    for (const tool of result.tools) {
      if (!isRecord(tool) || typeof tool.name !== "string") continue;
      if (seen.has(tool.name)) continue;
      seen.add(tool.name);
      tools.push({
        name: tool.name,
        ...(typeof tool.description === "string"
          ? { description: tool.description }
          : {}),
        ...(tool.inputSchema === undefined
          ? {}
          : { inputSchema: tool.inputSchema }),
        ...(isRecord(tool.annotations)
          ? { annotations: tool.annotations }
          : {}),
      });
    }
    if (typeof result.nextCursor !== "string") return tools;
    cursor = result.nextCursor;
  }
  // A list that never ends is not a list of the server's tools.
  throw new Error(`mcp tools/list did not end after ${MAX_TOOL_PAGES} pages`);
}

function notCovered(reason: string): RunOutput {
  return { status: "not-covered", reason };
}

function descendantsOf(
  snapshot: DescendantSnapshot,
  survived: readonly TrackedProcess[],
): McpShutdown["descendants"] {
  if (snapshot.status !== "ok") return { status: "not-covered" };
  return { status: "ok", survived };
}

// `shell: true` runs sh. launchLine execs the command in that sh, so the
// process group leader is the command. SIGKILL to the group still reaches
// a child that stayed in it. A setsid'd descendant does not, and is killed
// from the snapshot.
function signalProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined || pid === process.pid) return;
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined || pid === process.pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already exited.
    }
  }
}

function killGroup(child: ChildProcess): void {
  signalGroup(child, "SIGKILL");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", () => "'\\''")}'`;
}

// The command the shell should run. On Windows the shell is cmd.exe, which
// cannot parse the POSIX wrapper, and the descendant check does not run
// there. A compound command stays as written: exec would keep only the
// first program. A simple command replaces the shell, with any leading
// assignments left in front of exec (`NODE_ENV=production exec node ...`).
export function launchLine(
  line: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32" || !isSimpleCommand(line)) return line;
  const rewritten = execCommand(line);
  if (rewritten === undefined) return line;
  const quoted = shellQuote(line);
  return `case ${quoted} in exit|exit\\ *) eval ${quoted};; *) eval ${shellQuote(rewritten)};; esac`;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

// undefined when the command word is exit or exec. `exec exit` looks for
// a program named exit, and `exec exec` looks for a program named exec.
function execCommand(line: string): string | undefined {
  const words = splitWords(line);
  let index = 0;
  while (index < words.length && ASSIGNMENT.test(words[index] ?? "")) {
    index += 1;
  }
  const command = words[index];
  const name = command === undefined ? undefined : bareWord(command);
  if (name === undefined || name === "exit" || name === "exec")
    return undefined;
  const prefix = words.slice(0, index).join(" ");
  const rest = words.slice(index).join(" ");
  return prefix.length > 0 ? `${prefix} exec ${rest}` : `exec ${rest}`;
}

function bareWord(word: string): string {
  if (
    word.length >= 2 &&
    ((word.startsWith("'") && word.endsWith("'")) ||
      (word.startsWith('"') && word.endsWith('"')))
  ) {
    return word.slice(1, -1);
  }
  return word;
}

function splitWords(line: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote === "'") {
      current += char ?? "";
      if (char === "'") quote = undefined;
      continue;
    }
    if (quote === '"') {
      current += char ?? "";
      if (char === "\\") {
        const next = line[index + 1];
        if (next !== undefined) {
          current += next;
          index += 1;
        }
        continue;
      }
      if (char === '"') quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "\\") {
      current += char;
      const next = line[index + 1];
      if (next !== undefined) {
        current += next;
        index += 1;
      }
      continue;
    }
    if (char === " " || char === "\t") {
      if (current.length > 0) {
        words.push(current);
        current = "";
      }
      continue;
    }
    current += char ?? "";
  }
  if (current.length > 0) words.push(current);
  return words;
}

// True when the shell would run one program. Operators inside quotes are
// part of an argument, not syntax.
function isSimpleCommand(line: string): boolean {
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote === "'") {
      if (char === "'") quote = undefined;
      continue;
    }
    if (quote === '"') {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === '"') quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char !== undefined && ";|&()<>\n".includes(char)) return false;
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return firstLine(error instanceof Error ? error.message : String(error));
}

function withSnippet(reason: string, extra: string): string {
  const flat = extra.replace(/\s+/g, " ").trim();
  if (flat.length === 0) return reason;
  return `${reason}: ${flat.slice(0, SNIPPET_LIMIT)}`;
}

function firstLine(text: string): string {
  const line = text.split(/\r\n|\r|\n/)[0]?.trim();
  return line !== undefined && line.length > 0 ? line : "unknown error";
}
