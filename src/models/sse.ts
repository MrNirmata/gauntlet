import { GauntletError } from "../base/errors.ts";

// The event stream format of the WHATWG HTML standard, section 9.2.6. Bytes
// go in as the network cuts them, so a boundary can fall inside a UTF-8
// sequence or between a CR and its LF.
export type SseEvent = {
  readonly type: string;
  readonly data: string;
  readonly lastEventId: string;
};

// One event of a Responses stream carries the whole response, arguments
// included. More than this is not an event, it is a server that forgot the
// blank line.
export const MAX_EVENT_CHARS = 16 * 1024 * 1024;

export class SseParser {
  // Lossy on purpose: the standard decodes with replacement. The default also
  // drops one leading byte order mark, as the standard asks.
  readonly #decoder = new TextDecoder("utf-8");
  readonly #limit: number;
  #line = "";
  #afterCr = false;
  #data: string[] = [];
  #size = 0;
  #type = "";
  #lastEventId = "";

  constructor(limit: number = MAX_EVENT_CHARS) {
    this.#limit = limit;
  }

  // The events these bytes completed. What is left when the input ends was
  // never closed by a blank line, and the standard says to drop it. The
  // caller knows whether the stream was allowed to end there.
  push(bytes: Uint8Array): SseEvent[] {
    const events: SseEvent[] = [];
    let text = this.#decoder.decode(bytes, { stream: true });
    // An LF that follows a CR from the chunk before is the same line end.
    if (this.#afterCr && text.length > 0) {
      this.#afterCr = false;
      if (text.startsWith("\n")) text = text.slice(1);
    }
    let from = 0;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code !== 0x0a && code !== 0x0d) continue;
      const line = this.#line + text.slice(from, index);
      this.#line = "";
      if (code === 0x0d) {
        if (index + 1 === text.length) this.#afterCr = true;
        else if (text.charCodeAt(index + 1) === 0x0a) index += 1;
      }
      from = index + 1;
      const event = this.#take(line);
      if (event) events.push(event);
    }
    this.#line += text.slice(from);
    this.#check(this.#line.length);
    return events;
  }

  #take(line: string): SseEvent | undefined {
    if (line === "") return this.#dispatch();
    const colon = line.indexOf(":");
    if (colon === 0) return undefined;
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      this.#data.push(value);
      this.#size += value.length + 1;
      this.#check(0);
    } else if (field === "event") {
      this.#type = value;
    } else if (field === "id" && !value.includes("\0")) {
      this.#lastEventId = value;
    }
    return undefined;
  }

  #dispatch(): SseEvent | undefined {
    const type = this.#type;
    const data = this.#data;
    this.#type = "";
    this.#data = [];
    this.#size = 0;
    if (data.length === 0) return undefined;
    return {
      type: type === "" ? "message" : type,
      data: data.join("\n"),
      lastEventId: this.#lastEventId,
    };
  }

  #check(pending: number): void {
    if (this.#size + pending > this.#limit) {
      throw new GauntletError(
        "limit-exceeded",
        `an event of the stream is longer than ${this.#limit} characters`,
        { details: { kind: "response-too-large" } },
      );
    }
  }
}
