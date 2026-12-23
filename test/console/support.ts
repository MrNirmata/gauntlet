import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { createLogger } from "../../src/base/log.ts";
import { KEY_HEADER } from "../../src/console/access.ts";
import {
  type Console,
  type ConsoleOptions,
  type SourceInfo,
  serveConsole,
} from "../../src/console/index.ts";
import {
  type AppendInput,
  type FileJournal,
  type FileJournalOptions,
  openFileJournal,
} from "../../src/journal/index.ts";

export const START = Date.UTC(2026, 0, 5, 9);

export function tempDir(): string {
  // Links are not followed, and the one of macOS for temporary files is one.
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "console-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function journalAt(
  dir: string,
  clock: VirtualClock,
  options: FileJournalOptions = {},
): Promise<FileJournal> {
  const journal = await openFileJournal(dir, {
    clock,
    sync: "never",
    ...options,
  });
  onTestFinished(() => journal.close());
  return journal;
}

export const records = (stream: string, count: number): AppendInput[] =>
  Array.from({ length: count }, (_, index) => ({
    stream,
    type: "tick",
    data: { index },
  }));

export type Reply<T = unknown> = {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  // As the test expects it to be. Nothing has checked that.
  readonly body: T;
};

export type Page = {
  readonly console: Console;
  readonly dir: string;
  readonly clock: VirtualClock;
  readonly origin: string;
  readonly token: string;
  // What the log got, one line each.
  readonly log: string[];
  // The headers of somebody who is signed in.
  readonly headers: Readonly<Record<string, string>>;
  ask<T>(target: string, init?: RequestInit): Promise<Reply<T>>;
  get<T>(route: string): Promise<Reply<T>>;
  post<T>(route: string, body: unknown): Promise<Reply<T>>;
};

export async function reply<T>(response: Response): Promise<Reply<T>> {
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {}
  const { status, headers } = response;
  return { status, headers, text, body: body as T };
}

type Login = { readonly pageKey: string };

export async function login(
  origin: string,
  token: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<Reply<Login>> {
  return reply(
    await fetch(`${origin}/api/login`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: JSON.stringify({ token }),
    }),
  );
}

// A console over a directory, on a free port, with somebody signed in.
export async function openPage(
  dir: string,
  clock: VirtualClock = new VirtualClock(START),
  options: Partial<ConsoleOptions> = {},
): Promise<Page> {
  const log: string[] = [];
  const console = await serveConsole({
    states: [dir],
    cwd: dir,
    by: "ann",
    clock,
    logger: createLogger({
      level: "debug",
      clock,
      write: (line) => log.push(line),
    }),
    ...options,
  });
  onTestFinished(() => console.close());
  const { origin, link } = console;
  const token = link.slice(link.indexOf("=") + 1);
  const answer = await login(origin, token);
  const cookie = answer.headers.get("set-cookie")?.split(";")[0] ?? "";
  const headers = { cookie, [KEY_HEADER]: answer.body.pageKey };
  const ask: Page["ask"] = async (target, init = {}) =>
    reply(await fetch(origin + target, { headers, ...init }));
  return {
    console,
    dir,
    clock,
    origin,
    token,
    log,
    headers,
    ask,
    get: (route) => ask(`/api/${route}`),
    post: (route, body) =>
      ask(`/api/${route}`, {
        method: "POST",
        headers: { ...headers, origin, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
  };
}

// What comes back for exactly these bytes, until the server closes.
export function raw(port: number, bytes: string | Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let text = "";
    socket.setTimeout(5000, () => reject(new Error("the server went quiet")));
    socket.on("data", (part) => {
      text += part.toString("latin1");
    });
    socket.on("error", () => {});
    socket.on("close", () => resolve(text));
    socket.write(bytes);
  });
}

// Time goes by while something that uses files and sockets gets done.
export async function eventually<T>(
  clock: VirtualClock,
  look: () => T | undefined | false | Promise<T | undefined | false>,
  stepMs = 100,
): Promise<T> {
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    const found = await look();
    if (found !== undefined && found !== false) return found;
    await clock.advance(stepMs);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("it did not come");
}

export async function meanwhile<T>(
  clock: VirtualClock,
  work: Promise<T>,
): Promise<T> {
  let isDone = false;
  const done = work.finally(() => {
    isDone = true;
  });
  done.catch(() => {});
  await eventually(clock, () => isDone, 50);
  return done;
}

export let nextId = 0;
// An id for an action that no other test sent.
export function actionId(): string {
  nextId += 1;
  return `test${String(nextId).padStart(20, "0")}`;
}

export const sourceId = async (page: Page, dir: string): Promise<string> => {
  const { body } = await page.get<{ rows: readonly SourceInfo[] }>("journals");
  const row = body.rows.find((item) => item.dir === dir);
  if (!row) throw new Error(`no journal at ${dir}`);
  return row.id;
};
