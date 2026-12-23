import { once } from "node:events";
import type { ServerResponse } from "node:http";
import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError } from "../base/errors.ts";
import { sha256 } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import { safeJson } from "./redact.ts";
import type { Source, Sources } from "./sources.ts";
import type { Notice } from "./types.ts";

// New records as server-sent events. A client has a place in each journal and
// no queue: what it was not sent yet is still in the journal, and is read from
// there when the client has taken what came before.

export const MAX_CLIENTS = 16;
// A client that missed more than this loads its page again.
export const MAX_GAP = 1000;
export const HEARTBEAT_MS = 15_000;
// For a client that does not read.
export const DRAIN_MS = 10_000;
const BATCH = 100;
const EVENT_ID = /^[0-9a-f]{10}:[0-9a-f]{8}:\d{1,15}$/;
const MAX_EVENT_ID = 3000;

type At = { readonly journal: string; seq: number };

// The place in every journal, so one id is enough to go on from. The journal
// is named as well: another one in the same directory starts at 1 again.
function idOf(places: ReadonlyMap<string, At>): string {
  return [...places]
    .map(([source, { journal, seq }]) => `${source}:${journal}:${seq}`)
    .join(",");
}

export function readEventId(text: string): ReadonlyMap<string, At> {
  const places = new Map<string, At>();
  if (text === "") return places;
  const parts = text.length > MAX_EVENT_ID ? [""] : text.split(",");
  for (const part of parts) {
    if (!EVENT_ID.test(part)) {
      throw new GauntletError("invalid-argument", "Last-Event-ID is not one");
    }
    const [source = "", journal = "", seq] = part.split(":");
    places.set(source, { journal, seq: Number(seq) });
  }
  return places;
}

const nameOf = (source: Source): string =>
  sha256(source.journal.id).slice(0, 8);

export class Feed {
  readonly #sources: Sources;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #stop = new AbortController();
  #clients = 0;

  constructor(sources: Sources, clock: Clock, logger: Logger) {
    this.#sources = sources;
    this.#clock = clock;
    this.#logger = logger;
  }

  get clients(): number {
    return this.#clients;
  }

  close(): void {
    this.#stop.abort();
  }

  // Writes to the response until the client leaves, is dropped, or is no longer
  // signed in. The headers are sent here, so a bad id is still an error reply.
  async serve(
    response: ServerResponse,
    lastEventId: string | undefined,
    isSignedIn: () => boolean,
  ): Promise<void> {
    if (this.#clients >= MAX_CLIENTS) {
      throw new GauntletError(
        "limit-exceeded",
        `${MAX_CLIENTS} pages are open already`,
      );
    }
    const given = readEventId(lastEventId ?? "");
    this.#clients += 1;
    const gone = new AbortController();
    const signal = AbortSignal.any([gone.signal, this.#stop.signal]);
    const onClose = (): void => gone.abort();
    response.on("close", onClose);
    let wake: (() => void) | undefined;
    let isNew = true;
    const unwatch = this.#sources.watch(() => {
      isNew = true;
      wake?.();
    });
    try {
      response.writeHead(200, { "content-type": "text/event-stream" });
      const places = new Map(given);
      if (lastEventId === undefined) this.#toHeads(places);
      await this.#send(response, frame("hello", idOf(places), {}), signal);
      while (!signal.aborted && isSignedIn()) {
        if (isNew) {
          isNew = false;
          await this.#catchUp(response, places, signal);
          continue;
        }
        const timer = new AbortController();
        const beat = this.#clock.sleep(
          HEARTBEAT_MS,
          AbortSignal.any([signal, timer.signal]),
        );
        const news = new Promise<"news">((resolve) => {
          wake = () => resolve("news");
        });
        const what = await Promise.race([
          beat.then(
            () => "beat" as const,
            () => "gone" as const,
          ),
          news,
        ]);
        timer.abort();
        if (what === "beat") await this.#send(response, ": \n\n", signal);
      }
      response.end();
    } catch (error) {
      if (!signal.aborted) {
        this.#logger.warn("a page was dropped from the feed", { error });
      }
      response.destroy();
    } finally {
      this.#clients -= 1;
      unwatch();
      response.off("close", onClose);
    }
  }

  #toHeads(places: Map<string, At>): void {
    for (const source of this.#sources.all) {
      if (!source.isReady) continue;
      places.set(source.id, {
        journal: nameOf(source),
        seq: source.projection.next - 1,
      });
    }
  }

  async #catchUp(
    response: ServerResponse,
    places: Map<string, At>,
    signal: AbortSignal,
  ): Promise<void> {
    for (const source of this.#sources.all) {
      if (!source.isReady) continue;
      const journal = nameOf(source);
      const head = source.projection.next - 1;
      const at = places.get(source.id);
      const isOther = at === undefined || at.journal !== journal;
      if (
        isOther ||
        at.seq > head ||
        head - at.seq > MAX_GAP ||
        at.seq + 1 < source.journal.firstSeq()
      ) {
        places.set(source.id, { journal, seq: head });
        const reset = { source: source.id };
        await this.#send(response, frame("reset", idOf(places), reset), signal);
        continue;
      }
      while (at.seq < head) {
        let text = "";
        const from = at.seq + 1;
        const limit = Math.min(BATCH, head - at.seq);
        try {
          for await (const record of source.journal.read({ from, limit })) {
            const { seq, stream, type, ts } = record;
            const notice: Notice = {
              source: source.id,
              seq,
              stream,
              type,
              ts,
            };
            at.seq = seq;
            text += frame("record", idOf(places), notice);
          }
        } catch (error) {
          // The journal was opened again in the meantime. The next round
          // finds out where it stands.
          if (isGauntletError(error)) break;
          throw error;
        }
        if (text === "") break;
        await this.#send(response, text, signal);
      }
    }
  }

  async #send(
    response: ServerResponse,
    text: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted || response.write(text)) return;
    const timer = new AbortController();
    const stop = AbortSignal.any([signal, timer.signal]);
    const late = this.#clock.sleep(DRAIN_MS, stop).then(() => {
      throw new GauntletError("timeout", "the client does not read");
    });
    try {
      await Promise.race([once(response, "drain", { signal: stop }), late]);
    } finally {
      timer.abort();
      late.catch(() => {});
    }
  }
}

// A line break in the data would end the event. JSON has none.
function frame(event: string, id: string, data: unknown): string {
  return `id: ${id}\nevent: ${event}\ndata: ${safeJson(data)}\n\n`;
}
