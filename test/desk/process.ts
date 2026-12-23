import type { AppendInput, Journal } from "../../src/journal/index.ts";
import type { SimVenue } from "../../src/venue/index.ts";
import type { World } from "./world.ts";

export type Point = { readonly kind: "append" | "place"; readonly at: number };

// A process that stops for good at its nth append or its nth order, before or
// after the thing was done. Whatever it still waits for never comes.
export class Process {
  appends = 0;
  places = 0;
  dead = false;
  readonly died: Promise<"died">;
  readonly #point: Point | undefined;
  readonly #after: boolean;
  #die: () => void = () => {};

  constructor(point: Point | undefined, after: boolean) {
    this.#point = point;
    this.#after = after;
    this.died = new Promise((resolve) => {
      this.#die = () => {
        this.dead = true;
        resolve("died");
      };
    });
  }

  async #guard<T>(
    kind: Point["kind"],
    count: number,
    task: () => Promise<T>,
  ): Promise<T> {
    if (this.dead) return new Promise<T>(() => {});
    if (this.#point?.kind !== kind || this.#point.at !== count) return task();
    // Even when what it hears back is that nobody answered.
    if (this.#after) await task().catch(() => {});
    this.#die();
    return new Promise<T>(() => {});
  }

  journal(journal: Journal): Journal {
    return {
      append: (records: readonly AppendInput[], options) => {
        this.appends += 1;
        return this.#guard("append", this.appends, () =>
          journal.append(records, options),
        );
      },
      read: (options) => journal.read(options),
      version: (stream) => journal.version(stream),
      streams: (prefix) => journal.streams(prefix),
      head: () => journal.head(),
      subscribe: (listener) =>
        journal.subscribe((record) => {
          if (!this.dead) listener(record);
        }),
      verify: () => journal.verify(),
      close: () => journal.close(),
    };
  }

  venue(venue: SimVenue, world: World, repeats: boolean): void {
    const place = venue.place.bind(venue);
    venue.place = (request) => {
      this.places += 1;
      return this.#guard("place", this.places, () => place(request));
    };
    const subscribe = venue.subscribe.bind(venue);
    // An exchange tells whoever connects again what it filled before. The
    // simulated one does not, see docs/desk.md.
    venue.subscribe = (listener) => {
      if (repeats) for (const event of [...world.fills]) listener(event);
      return subscribe((event) => {
        if (!this.dead) listener(event);
      });
    };
  }
}
