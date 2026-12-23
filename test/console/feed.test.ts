import { connect } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { Prng } from "../../src/base/prng.ts";
import { SESSION_MS } from "../../src/console/access.ts";
import {
  DRAIN_MS,
  HEARTBEAT_MS,
  MAX_CLIENTS,
  MAX_GAP,
  readEventId,
} from "../../src/console/feed.ts";
import { type ServerEvent, takeEvents } from "../../src/console/page/stream.ts";
import type { Notice } from "../../src/console/types.ts";
import {
  eventually,
  journalAt,
  openPage,
  type Page,
  records,
  START,
  sourceId,
  tempDir,
} from "./support.ts";

type Listening = {
  readonly status: number;
  readonly events: ServerEvent[];
  readonly text: () => string;
  readonly ended: () => boolean;
  close(): void;
};

async function listen(page: Page, lastEventId?: string): Promise<Listening> {
  const stop = new AbortController();
  const response = await fetch(`${page.origin}/api/feed`, {
    headers: {
      ...page.headers,
      ...(lastEventId === undefined ? {} : { "last-event-id": lastEventId }),
    },
    signal: stop.signal,
  });
  const events: ServerEvent[] = [];
  let all = "";
  let rest = "";
  let hasEnded = false;
  const read = async (): Promise<void> => {
    if (!response.body) return;
    const decoder = new TextDecoder();
    for await (const bytes of response.body) {
      if (stop.signal.aborted) return;
      const part = decoder.decode(bytes, { stream: true });
      all += part;
      const taken = takeEvents(rest + part);
      rest = taken.rest;
      events.push(...taken.events);
    }
  };
  void read()
    .catch(() => {})
    .finally(() => {
      hasEnded = true;
    });
  return {
    status: response.status,
    events,
    text: () => all,
    ended: () => hasEnded,
    close: () => stop.abort(),
  };
}

const noticesOf = (events: readonly ServerEvent[]): Notice[] =>
  events
    .filter(({ event }) => event === "record")
    .map(({ data }) => JSON.parse(data) as Notice);

async function world(count = 0) {
  const dir = tempDir();
  const clock = new VirtualClock(START);
  const journal = await journalAt(path.join(dir, "journal"), clock);
  if (count > 0) await journal.append(records("notes", count));
  const page = await openPage(dir, clock);
  const source = await sourceId(page, "journal");
  return { dir, clock, journal, page, source };
}

describe("the feed", () => {
  it("tells of each new record once, and of none from before", async () => {
    const { clock, journal, page, source } = await world(3);
    const feed = await listen(page);
    await eventually(clock, () => feed.events.length > 0);
    await journal.append(records("run:a", 2));
    await eventually(clock, () => noticesOf(feed.events).length >= 2);
    const told = { source, stream: "run:a", type: "tick" };
    expect(noticesOf(feed.events)).toEqual([
      { ...told, seq: 4, ts: expect.any(Number) },
      { ...told, seq: 5, ts: expect.any(Number) },
    ]);
    feed.close();
  });

  // Two journals grow while the client comes and goes.
  it.each([1, 2, 3, 4])(
    "goes on after a break without a gap and without a repeat, seed %i",
    async (seed) => {
      const prng = new Prng(seed);
      const dir = tempDir();
      const clock = new VirtualClock(START);
      const journals = [
        await journalAt(path.join(dir, "a", "journal"), clock),
        await journalAt(path.join(dir, "b", "journal"), clock),
      ];
      const page = await openPage(dir, clock);
      await page.get("status");
      const total = 600;
      let isWriting = true;
      let lastId: string | undefined;
      // Its place is taken before the first record is written.
      const start = await listen(page);
      await eventually(clock, () => start.events.length > 0);
      lastId = start.events[0]?.id;
      expect(
        [...readEventId(lastId ?? "").values()].map(({ seq }) => seq),
      ).toEqual([0, 0]);
      start.close();
      const writing = (async () => {
        for (let left = total; left > 0; ) {
          const count = Math.min(left, 1 + prng.int(40));
          await journals[prng.int(2)]?.append(records("notes", count));
          left -= count;
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        isWriting = false;
      })();
      const seen: Notice[] = [];
      let breaks = 0;
      while (isWriting || seen.length < total) {
        const feed = await listen(page, lastId);
        expect(feed.status).toBe(200);
        const enough = 1 + prng.int(60);
        await eventually(
          clock,
          () =>
            feed.events.length >= enough ||
            (!isWriting &&
              seen.length + noticesOf(feed.events).length >= total),
        );
        // What arrived after these was not taken, so it has to come again.
        const taken = feed.events.slice(0, enough);
        feed.close();
        breaks += 1;
        lastId = taken.at(-1)?.id ?? lastId;
        expect(taken.map(({ event }) => event)).not.toContain("reset");
        seen.push(...noticesOf(taken));
      }
      await writing;
      expect(breaks).toBeGreaterThan(5);
      const bySource = Map.groupBy(seen, (notice) => notice.source);
      const lists = [...bySource.values()].map((list) =>
        list.map(({ seq }) => seq),
      );
      const heads = journals.map((journal) => journal.head().seq);
      expect(lists.map((list) => list.length).sort()).toEqual(heads.sort());
      // In order as they came, and not after sorting.
      for (const list of lists) {
        expect(list).toEqual(list.map((_, index) => index + 1));
      }
    },
  );

  it("says that a page has to load again when it missed too much", async () => {
    const { clock, journal, page, source } = await world(1);
    const feed = await listen(page);
    await eventually(clock, () => feed.events.length > 0);
    const lastId = feed.events.at(-1)?.id;
    feed.close();
    await journal.append(records("notes", MAX_GAP + 1));
    const again = await listen(page, lastId);
    await eventually(clock, () => again.events.length >= 2);
    expect(again.events.map(({ event }) => event)).toEqual(["hello", "reset"]);
    expect(JSON.parse(again.events[1]?.data ?? "")).toEqual({ source });
    // From there on it is told each one again.
    await journal.append(records("notes", 1));
    await eventually(clock, () => again.events.length >= 3);
    expect(noticesOf(again.events).map(({ seq }) => seq)).toEqual([
      MAX_GAP + 3,
    ]);
    again.close();
  });

  it("does not take a place in one journal for a place in another", async () => {
    const { clock, page, source } = await world(5);
    const feed = await listen(page, `${source}:00000000:2`);
    await eventually(clock, () => feed.events.length >= 2);
    expect(feed.events.map(({ event }) => event)).toEqual(["hello", "reset"]);
    feed.close();
  });

  it("refuses a place that is not one", async () => {
    const { page, source } = await world(1);
    for (const bad of [
      "x",
      "1",
      `${source}:00000000:-1`,
      `${source}:00000000:1e9`,
      "a".repeat(5000),
      `${source}:00000000:1,`,
    ]) {
      const feed = await listen(page, bad);
      expect(feed.status, bad.slice(0, 40)).toBe(400);
      feed.close();
    }
  });

  it("shows that it is alive while nothing happens", async () => {
    const { clock, page } = await world(1);
    const feed = await listen(page);
    await eventually(clock, () => feed.events.length > 0);
    expect(feed.text()).not.toContain("\n: \n");
    await eventually(clock, () => feed.text().includes(": \n\n"), HEARTBEAT_MS);
    feed.close();
  });

  it("ends when the session ends", async () => {
    const { clock, page } = await world(1);
    const feed = await listen(page);
    await eventually(clock, () => feed.events.length > 0);
    clock.set(START + SESSION_MS);
    await eventually(clock, () => feed.ended(), HEARTBEAT_MS);
    expect((await page.get("status")).status).toBe(401);
  });

  it("is open for so many pages and no more, and one that leaves makes room", async () => {
    const { clock, page } = await world(1);
    const feeds = await Promise.all(
      Array.from({ length: MAX_CLIENTS }, () => listen(page)),
    );
    expect(feeds.every(({ status }) => status === 200)).toBe(true);
    const more = await listen(page);
    expect(more.status).toBe(429);
    feeds[0]?.close();
    await eventually(clock, async () => {
      const next = await listen(page);
      next.close();
      return next.status === 200;
    });
    for (const feed of feeds) feed.close();
  });

  it("drops a client that does not read, and the others do not notice", async () => {
    const { clock, journal, page } = await world(1);
    const { port } = page.console;
    const head = Object.entries(page.headers)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join("");
    const socket = connect({ port, host: "127.0.0.1" });
    let isGone = false;
    socket.on("close", () => {
      isGone = true;
    });
    socket.on("error", () => {});
    socket.pause();
    socket.write(
      `GET /api/feed HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${head}\r\n`,
    );
    // Long names, so that the buffers of the machine are full soon.
    const name = "n".repeat(200);
    const feed = await listen(page);
    const rounds = 40;
    const each = 900;
    // One that reads gets each batch before the next one is written, so
    // nobody falls so far behind that a reset takes the place of the records.
    for (let round = 1; round <= rounds; round += 1) {
      await journal.append(records(name, each));
      await eventually(
        clock,
        () => noticesOf(feed.events).length === round * each,
      );
    }
    await eventually(
      clock,
      () => page.log.some((line) => line.includes("a page was dropped")),
      DRAIN_MS / 4,
    );
    await journal.append(records("notes", 1));
    await eventually(
      clock,
      () => noticesOf(feed.events).length === rounds * each + 1,
    );
    feed.close();
    socket.resume();
    await eventually(clock, () => isGone);
  });
});

describe("the events that a page reads", () => {
  it("are the same however the text is cut", () => {
    const text =
      'id: a:1\nevent: record\ndata: {"x":1}\n\n: \n\nid: a:2\nevent: hello\ndata: {}\n\nid: a:3\nda';
    const whole = takeEvents(text);
    expect(whole.events).toEqual([
      { id: "a:1", event: "record", data: '{"x":1}' },
      { id: "a:2", event: "hello", data: "{}" },
    ]);
    for (let cut = 0; cut <= text.length; cut += 1) {
      const first = takeEvents(text.slice(0, cut));
      const second = takeEvents(first.rest + text.slice(cut));
      expect([...first.events, ...second.events]).toEqual(whole.events);
      expect(second.rest).toBe(whole.rest);
    }
  });
});
