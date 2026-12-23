import type { Failure } from "../types.ts";

// Talks to the server that this page came from, and to no other.

export type Fetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly signal?: AbortSignal;
    readonly credentials: "same-origin";
    readonly redirect: "error";
  },
) => Promise<Response>;

// The part of localStorage that is used.
type Store = {
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
  removeItem(name: string): void;
};

const KEY = "gauntlet-page-key";
const KEY_HEADER = "x-gauntlet-key";

export class ApiError extends Error {
  readonly failure: Failure;

  constructor(failure: Failure) {
    super(failure.error);
    this.name = "ApiError";
    this.failure = failure;
  }
}

export class Client {
  readonly #fetch: Fetch;
  readonly #store: Store;

  constructor(fetch: Fetch, store: Store) {
    this.#fetch = fetch;
    this.#store = store;
  }

  get hasKey(): boolean {
    return this.#store.getItem(KEY) !== null;
  }

  async login(token: string): Promise<void> {
    const { pageKey } = await this.#ask<{ pageKey: string }>("login", "POST", {
      token,
    });
    this.#store.setItem(KEY, pageKey);
  }

  async logout(): Promise<void> {
    try {
      await this.#ask("logout", "POST", {});
    } finally {
      this.#store.removeItem(KEY);
    }
  }

  read<T>(
    route: string,
    params: Readonly<Record<string, string | undefined>> = {},
  ): Promise<T> {
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined) query.set(name, value);
    }
    const text = query.toString();
    return this.#ask(text === "" ? route : `${route}?${text}`, "GET");
  }

  write<T>(route: string, body: object): Promise<T> {
    return this.#ask(route, "POST", body);
  }

  // The feed. EventSource cannot send the key, so it is read as a body.
  feed(
    lastEventId: string | undefined,
    signal: AbortSignal,
  ): Promise<Response> {
    return this.#request("feed", {
      method: "GET",
      headers: {
        ...this.#headers(),
        ...(lastEventId === undefined ? {} : { "last-event-id": lastEventId }),
      },
      signal,
    });
  }

  #headers(): Readonly<Record<string, string>> {
    return { [KEY_HEADER]: this.#store.getItem(KEY) ?? "" };
  }

  async #ask<T>(route: string, method: string, body?: object): Promise<T> {
    const response = await this.#request(route, {
      method,
      headers: {
        ...this.#headers(),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return (await response.json()) as T;
  }

  async #request(
    route: string,
    init: {
      readonly method: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly body?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<Response> {
    let response: Response;
    try {
      response = await this.#fetch(`/api/${route}`, {
        ...init,
        credentials: "same-origin",
        redirect: "error",
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new ApiError({
        code: "unreachable",
        error:
          "The console does not answer. Look at the terminal where gauntlet console runs, and start it again if it ended",
      });
    }
    if (response.ok) return response;
    const failure = (await response.json().catch(() => undefined)) as
      | Failure
      | undefined;
    throw new ApiError(
      failure ?? {
        code: "unreachable",
        error: `The console answered ${response.status} and nothing that can be read`,
      },
    );
  }
}
