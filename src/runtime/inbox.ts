import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import type { Clock } from "../base/clock.ts";
import { type Decoded, decoders, tryDecode } from "../base/decode.ts";
import {
  type ErrorCode,
  GauntletError,
  isGauntletError,
} from "../base/errors.ts";
import { parseJson } from "../base/json.ts";
import type { Queue } from "./queue.ts";
import type { Runtime } from "./runtime.ts";
import { errorText } from "./text.ts";

const { enumeration, integer, literal, object, optional, string, union } =
  decoders;

const MAX_REQUEST_BYTES = 1024 * 1024;
// Looked at in one round. The rest is there in the next one.
const MAX_ROUND = 1000;
const POLL_MS = 100;
const REQUEST = ".request.json";
const RESULT = ".result.json";

const request = union(
  object({
    type: literal("approval"),
    runId: string(),
    approval: string(),
    verdict: enumeration(["approve", "deny"]),
    by: string({ min: 1 }),
    note: optional(string()),
  }),
  object({
    type: literal("doubt"),
    runId: string(),
    call: string(),
    verdict: enumeration(["happened", "not-happened"]),
    by: string({ min: 1 }),
    text: optional(string()),
  }),
  object({
    type: literal("cancel"),
    runId: string(),
    by: string({ min: 1 }),
    reason: optional(string()),
  }),
  object({
    type: literal("add"),
    agent: string({ min: 1 }),
    input: string(),
    principal: string(),
    priority: integer(),
    key: optional(string({ min: 1 })),
  }),
);
export type Request = Decoded<typeof request>;

const result = union(
  object({ ok: literal(true), said: string() }),
  object({ ok: literal(false), code: string(), message: string() }),
);

export type Office = { readonly runtime: Runtime; readonly queue: Queue };

// Does what a request says and tells in one line what came of it.
export async function handle(
  { runtime, queue }: Office,
  given: Request,
): Promise<string> {
  switch (given.type) {
    case "approval": {
      const { runId, approval, by, note, verdict } = given;
      await runtime.answerApproval(runId, {
        approval,
        verdict,
        by,
        ...(note === undefined ? {} : { note }),
      });
      return `${verdict === "approve" ? "approved" : "denied"} ${approval}`;
    }
    case "doubt": {
      const { runId, call, by, text, verdict } = given;
      await runtime.answerDoubt(runId, {
        call,
        verdict,
        by,
        ...(text === undefined ? {} : { text }),
      });
      return `call ${call} is settled: ${verdict}`;
    }
    case "cancel": {
      const { runId, by, reason } = given;
      const run = await runtime.cancel(runId, {
        by,
        ...(reason === undefined ? {} : { reason }),
      });
      return run.status === "running"
        ? `run ${runId} was told to stop`
        : `run ${runId} is ${run.status}`;
    }
    case "add": {
      const { agent, input, principal, priority, key } = given;
      const { item, added } = await queue.add(
        { agent, input, principal, priority },
        key === undefined ? {} : { dedupeKey: key },
      );
      return added ? `added ${item}` : `${item} was there before`;
    }
  }
}

// One process writes to a journal. Another one that has something to say to a
// run puts it in this directory, and the one with the journal does it. Who can
// write to the directory can approve a call, so it is for its owner only, as
// the journal is.
export class Inbox {
  readonly #dir: string;
  readonly #clock: Clock;

  constructor(dir: string, clock: Clock) {
    this.#dir = dir;
    this.#clock = clock;
  }

  // Waits for the answer. When none comes the request is taken back, unless
  // somebody has just begun with it.
  async ask(given: Request, waitMs = 10_000): Promise<string> {
    await this.#prepare();
    const id = randomUUID();
    await this.#put(id + REQUEST, given);
    const until = this.#clock.now() + waitMs;
    for (;;) {
      const answer = await this.#take(id + RESULT, result);
      if (answer?.ok) return answer.said;
      if (answer) {
        throw new GauntletError(answer.code as ErrorCode, answer.message);
      }
      if (this.#clock.now() >= until) break;
      await this.#clock.sleep(POLL_MS);
    }
    const back = await unlink(path.join(this.#dir, id + REQUEST)).then(
      () => true,
      () => false,
    );
    throw new GauntletError(
      "timeout",
      back
        ? "the process that holds the journal did not answer. Nothing was done"
        : "the process that holds the journal took the request and did not answer",
    );
  }

  // Answers until the signal fires.
  async serve(office: Office, signal: AbortSignal): Promise<void> {
    await this.#prepare();
    while (!signal.aborted) {
      await this.round(office);
      await this.#clock.sleep(POLL_MS, signal).catch(() => {});
    }
  }

  async round(office: Office): Promise<void> {
    let seen = 0;
    for await (const { name } of await opendir(this.#dir)) {
      if (!name.endsWith(REQUEST)) continue;
      seen += 1;
      if (seen > MAX_ROUND) return;
      let answer: Decoded<typeof result>;
      try {
        const given = await this.#take(name, request);
        // Taken back.
        if (!given) continue;
        answer = { ok: true, said: await handle(office, given) };
      } catch (error) {
        const code = isGauntletError(error) ? error.code : "internal";
        answer = { ok: false, code, message: errorText(error) };
      }
      await this.#put(name.slice(0, -REQUEST.length) + RESULT, answer);
    }
  }

  async #prepare(): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const { mode, uid } = await lstat(this.#dir);
    if ((mode & 0o022) !== 0 || uid !== process.getuid?.()) {
      throw new GauntletError(
        "denied",
        `others can write to ${this.#dir}, so what is in it cannot be trusted`,
      );
    }
  }

  // Under a name nobody looks for, then under its own: a reader never finds
  // half a file.
  async #put(name: string, value: unknown): Promise<void> {
    const draft = path.join(this.#dir, `${randomUUID()}.draft`);
    const handle = await open(draft, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(value));
    } finally {
      await handle.close();
    }
    await rename(draft, path.join(this.#dir, name));
  }

  // Reads a file and removes it. It is removed first, so a request is done at
  // most once. A process that dies in between has done nothing, and whoever
  // asked hears nothing and asks again.
  async #take<T>(
    name: string,
    decoder: Parameters<typeof tryDecode<T>>[0],
  ): Promise<T | undefined> {
    const taken = path.join(this.#dir, `${name}.taken`);
    try {
      await rename(path.join(this.#dir, name), taken);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const { size } = await lstat(taken);
      if (size > MAX_REQUEST_BYTES) {
        throw new GauntletError("invalid-argument", "the request is too long");
      }
      const read = tryDecode(decoder, parseJson(await readFile(taken, "utf8")));
      if (read.ok) return read.value;
      const [first] = read.problems;
      throw new GauntletError(
        "invalid-argument",
        `the request is not understood: ${first?.path} ${first?.message}`,
      );
    } finally {
      await unlink(taken);
    }
  }
}
