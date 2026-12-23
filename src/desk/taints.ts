import { GauntletError, messageOf } from "../base/errors.ts";
import type { DeskEvent } from "./events.ts";

type Tainted = Extract<DeskEvent, { readonly type: "tainted" }>;
type Session = Pick<Tainted, "principal" | "session">;

// Sessions that have read something. With this many of them, every session
// counts as one.
const MAX_SESSIONS = 100_000;

// The sessions that have read what somebody else could have written. A restart
// must not forget them, because the model still has the text.
export class Taints {
  // With the write that says so. Undefined when that failed.
  readonly #sessions = new Map<string, Promise<void> | undefined>();
  readonly #write: (event: Tainted) => Promise<void>;

  constructor(write: (event: Tainted) => Promise<void>) {
    this.#write = write;
  }

  has(session: Session): boolean {
    return (
      this.#sessions.has(keyOf(session)) || this.#sessions.size >= MAX_SESSIONS
    );
  }

  restore(event: Tainted): void {
    if (this.#sessions.size >= MAX_SESSIONS) return;
    this.#sessions.set(keyOf(event), Promise.resolve());
  }

  // Whoever hands out the text waits for this. It throws when it cannot be
  // written down, because after a restart nobody would know, and then the text
  // is not handed out.
  async add(
    { principal, session }: Session,
    by: Tainted["by"],
    t: number,
  ): Promise<void> {
    const key = keyOf({ principal, session });
    let written = this.#sessions.get(key);
    if (written === undefined) {
      const isFull = this.#sessions.size >= MAX_SESSIONS;
      if (isFull && !this.#sessions.has(key)) return;
      written = this.#write({ type: "tainted", t, principal, session, by });
      this.#sessions.set(key, written);
    }
    try {
      await written;
    } catch (cause) {
      if (this.#sessions.get(key) === written) {
        this.#sessions.set(key, undefined);
      }
      throw new GauntletError(
        "denied",
        `what the session has read could not be written down: ${messageOf(cause)}`,
        { cause },
      );
    }
  }
}

function keyOf({ principal, session }: Session): string {
  return `${principal} ${session}`;
}
