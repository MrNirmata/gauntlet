import { type GauntletError, toGauntletError } from "../base/errors.ts";
import type { Journal } from "../journal/types.ts";
import { encodeEvent, type RiskEvent } from "./events.ts";

// Writes events in the order they happened. The first failure is the last
// write: a journal with a hole in it would give back another state than the
// one that acted, so nothing is written after one, and the gate stays shut
// until somebody starts it again.
//
// Every write names the version it expects. Two gates on one stream would
// each count only their own orders. The second one to write is refused.
export class Recorder {
  readonly #journal: Journal;
  readonly #stream: string;
  readonly #onFailure: (error: GauntletError) => void;
  #version: number;
  #failure: GauntletError | undefined;
  #last: Promise<unknown> = Promise.resolve();

  constructor(
    journal: Journal,
    stream: string,
    onFailure: (error: GauntletError) => void,
  ) {
    this.#journal = journal;
    this.#stream = stream;
    this.#onFailure = onFailure;
    this.#version = journal.version(stream);
  }

  get failure(): GauntletError | undefined {
    return this.#failure;
  }

  // Resolves when they are durable, all or none.
  write(events: readonly RiskEvent[]): Promise<void> {
    const written = this.#append(events);
    // Not everybody waits for a write. Its failure is kept all the same.
    written.catch(() => {});
    this.#last = written;
    return written;
  }

  // What was written until now is durable, or this throws.
  async settled(): Promise<void> {
    await this.#last;
    if (this.#failure) throw this.#failure;
  }

  async #append(events: readonly RiskEvent[]): Promise<void> {
    if (this.#failure) throw this.#failure;
    const expectedVersion = this.#version;
    this.#version += events.length;
    try {
      await this.#journal.append(
        events.map((event) => encodeEvent(this.#stream, event)),
        { expectedVersion },
      );
    } catch (caught) {
      const error = toGauntletError(caught);
      if (this.#failure === undefined) {
        this.#failure = error;
        this.#onFailure(error);
      }
      throw error;
    }
  }
}
