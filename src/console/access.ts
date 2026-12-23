import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";
import type { Clock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";

// Who may talk to the console. A page of any site can send a request to a port
// of this machine, and so can every program on it, so each request shows three
// things: that it was addressed to a name of the console, that the page of the
// console sent it, and that this page has the two secrets.

const SECRET_BYTES = 32;
export const SESSION_MS = 12 * 3_600_000;
export const KEY_HEADER = "x-gauntlet-key";
const LOOPBACK = ["127.0.0.1", "[::1]", "localhost"];
const NAME =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export type Refusal = {
  readonly status: 400 | 401 | 403 | 421;
  readonly code: string;
  readonly error: string;
};

const refuse = (
  status: Refusal["status"],
  code: string,
  error: string,
): Refusal => ({ status, code, error });

export function isLoopback(host: string): boolean {
  return (
    host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

// The names a request may be addressed to, as they stand in a Host header.
export function hostNames(
  host: string,
  more: readonly string[],
): readonly string[] {
  for (const name of more) {
    if (!NAME.test(name) && isIP(name) === 0) {
      throw new GauntletError(
        "invalid-argument",
        "--allow-host takes a name or an address, without a scheme or a port",
      );
    }
  }
  // An address that stands for all of them is no name anyone types.
  const own = host === "0.0.0.0" || host === "::" ? [] : [host];
  const names = [...LOOPBACK, ...own, ...more].map((name) =>
    isIP(name) === 6 ? `[${name}]` : name.toLowerCase(),
  );
  return [...new Set(names)];
}

const digestOf = (text: string): Buffer =>
  createHash("sha256").update(text).digest();

// Of digests, so neither the length nor the place of the first difference
// shows in the time it takes.
const same = (given: string, wanted: Buffer): boolean =>
  timingSafeEqual(digestOf(given), wanted);

type Session = {
  readonly cookie: Buffer;
  readonly key: Buffer;
  readonly until: number;
};

type Login = { readonly cookie: string; readonly pageKey: string };

export class Access {
  readonly #clock: Clock;
  readonly #names: readonly string[];
  #hosts = new Set<string>();
  #cookieName = "gauntlet-console";
  // Gone after its first use.
  #token: Buffer | undefined;
  #session: Session | undefined;

  constructor(options: {
    readonly clock: Clock;
    readonly names: readonly string[];
  }) {
    this.#clock = options.clock;
    this.#names = options.names;
  }

  // Once the port is known. Returns the token for the start link, which is
  // kept here as a digest alone.
  begin(port: number): string {
    this.#hosts = new Set(this.#names.map((name) => `${name}:${port}`));
    if (port === 80) for (const name of this.#names) this.#hosts.add(name);
    // Cookies do not tell ports apart. Two consoles would sign each other out.
    this.#cookieName = `gauntlet-console-${port}`;
    const token = randomBytes(SECRET_BYTES).toString("hex");
    this.#token = digestOf(token);
    return token;
  }

  // A site can point its own name at 127.0.0.1, and the browser then takes
  // this server for that site. The name it sends is still the wrong one.
  host(rawHeaders: readonly string[]): Refusal | undefined {
    const given: string[] = [];
    for (let index = 0; index < rawHeaders.length; index += 2) {
      if (rawHeaders[index]?.toLowerCase() === "host") {
        given.push(rawHeaders[index + 1] ?? "");
      }
    }
    const [host = ""] = given;
    return given.length === 1 && this.#hosts.has(host.toLowerCase())
      ? undefined
      : refuse(421, "host", "This is not the host you asked for");
  }

  // A browser says where a request comes from, and a page cannot change it.
  sameOrigin(
    headers: IncomingHttpHeaders,
    writes: boolean,
  ): Refusal | undefined {
    const site = headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") {
      return refuse(403, "origin", "The request came from another site");
    }
    const { origin } = headers;
    if (origin === undefined) {
      return writes
        ? refuse(403, "origin", "A write has to say where it comes from")
        : undefined;
    }
    return origin.toLowerCase() === `http://${headers.host?.toLowerCase()}`
      ? undefined
      : refuse(403, "origin", "The request came from another site");
  }

  // The token of the start link, one time, for a cookie and a key.
  login(token: string): Login | undefined {
    if (this.#token === undefined || !same(token, this.#token)) {
      return undefined;
    }
    this.#token = undefined;
    const cookie = randomBytes(SECRET_BYTES).toString("hex");
    const pageKey = randomBytes(SECRET_BYTES).toString("hex");
    this.#session = {
      cookie: digestOf(cookie),
      key: digestOf(pageKey),
      until: this.#clock.now() + SESSION_MS,
    };
    return {
      cookie: `${this.#cookieName}=${cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`,
      pageKey,
    };
  }

  // Both secrets on every request, reads included. The browser sends the
  // cookie to every port of this machine, so another local server that the
  // person opens can see it. It never sees the key.
  signedIn(headers: IncomingHttpHeaders): Refusal | undefined {
    const session = this.#session;
    if (session && this.#clock.now() >= session.until) {
      this.#session = undefined;
    }
    const cookie = this.#cookieOf(headers.cookie ?? "");
    const key = headers[KEY_HEADER];
    const good =
      this.#session !== undefined &&
      same(cookie ?? "", this.#session.cookie) &&
      same(typeof key === "string" ? key : "", this.#session.key);
    return good
      ? undefined
      : refuse(
          401,
          "signed-out",
          "Not signed in. Open the link that gauntlet console printed. It works once, so start the console again for a new one",
        );
  }

  logout(): string {
    this.#session = undefined;
    return `${this.#cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }

  // When the session that is there now ends.
  get until(): number {
    return this.#session?.until ?? 0;
  }

  #cookieOf(header: string): string | undefined {
    for (const part of header.split(";")) {
      const equals = part.indexOf("=");
      if (part.slice(0, equals).trim() === this.#cookieName) {
        return part.slice(equals + 1).trim();
      }
    }
    return undefined;
  }
}
