import type { Notice } from "../types.ts";
import type { Client } from "./api.ts";

// Server-sent events, read from a fetch. The id of the last event is kept, so
// after a break the server goes on where this page stopped.

const FIRST_WAIT_MS = 1000;
const MAX_WAIT_MS = 15_000;
// An event of this server is far below it.
const MAX_BUFFER = 1_000_000;

export type ServerEvent = {
  readonly id: string | undefined;
  readonly event: string;
  readonly data: string;
};

// Takes the finished events off the front of the text and returns the rest.
export function takeEvents(text: string): {
  readonly events: readonly ServerEvent[];
  readonly rest: string;
} {
  const blocks = text.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: ServerEvent[] = [];
  for (const block of blocks) {
    let id: string | undefined;
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      const colon = line.indexOf(":");
      const name = line.slice(0, colon);
      const value = line.slice(colon + 1).replace(/^ /, "");
      if (name === "id") id = value;
      else if (name === "event") event = value;
      else if (name === "data") data.push(value);
    }
    if (data.length > 0) events.push({ id, event, data: data.join("\n") });
  }
  return { events, rest };
}

export type Listener = {
  record(notice: Notice): void;
  // Something was missed, or this is the start. Whatever is shown is to be
  // loaded again.
  reset(): void;
  // Whether the page hears of new records.
  live(isLive: boolean): void;
  // The server does not know this page any more.
  refused(error: unknown): void;
};

export class Follower {
  readonly #client: Client;
  readonly #listener: Listener;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  #stop: AbortController | undefined;
  #lastId: string | undefined;

  constructor(
    client: Client,
    listener: Listener,
    sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  ) {
    this.#client = client;
    this.#listener = listener;
    this.#sleep = sleep;
  }

  get lastId(): string | undefined {
    return this.#lastId;
  }

  start(): void {
    if (this.#stop) return;
    this.#stop = new AbortController();
    void this.#run(this.#stop.signal);
  }

  // The place is kept for the next start.
  stop(): void {
    this.#stop?.abort();
    this.#stop = undefined;
  }

  async #run(signal: AbortSignal): Promise<void> {
    let wait = FIRST_WAIT_MS;
    while (!signal.aborted) {
      try {
        const response = await this.#client.feed(this.#lastId, signal);
        wait = FIRST_WAIT_MS;
        await this.#read(response, signal);
      } catch (error) {
        if (signal.aborted) return;
        const { failure } = error as { failure?: { code: string } };
        if (failure?.code === "signed-out") {
          this.#listener.refused(error);
          return;
        }
        // An id that this server does not take is of no use to it later.
        if (failure?.code === "invalid-argument") this.#lastId = undefined;
      }
      if (signal.aborted) return;
      this.#listener.live(false);
      await this.#sleep(wait, signal).catch(() => {});
      wait = Math.min(wait * 2, MAX_WAIT_MS);
    }
  }

  async #read(response: Response, signal: AbortSignal): Promise<void> {
    const reader = response.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    let text = "";
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      text += decoder.decode(value, { stream: true });
      const { events, rest } = takeEvents(text);
      text = rest;
      if (text.length > MAX_BUFFER) return;
      for (const event of events) this.#take(event);
    }
  }

  #take({ id, event, data }: ServerEvent): void {
    const isFirst = this.#lastId === undefined;
    if (id !== undefined) this.#lastId = id;
    if (event === "record") {
      this.#listener.record(JSON.parse(data) as Notice);
      return;
    }
    if (event === "hello") this.#listener.live(true);
    if (event === "reset" || isFirst) this.#listener.reset();
  }
}
