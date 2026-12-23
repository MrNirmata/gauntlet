import type { Action, Notice } from "../types.ts";
import type { Client } from "./api.ts";
import type { Child } from "./tree.ts";

// Every view has a URL, and the URL is all of its state.

export type Params = Readonly<Record<string, string>>;

export function link(
  path: string,
  params: Readonly<Record<string, string | number | undefined>> = {},
): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") query.set(name, String(value));
  }
  const text = query.toString();
  return text === "" ? path : `${path}?${text}`;
}

export function paramsOf(search: string): Params {
  return Object.fromEntries(new URLSearchParams(search));
}

// How an action went. It stays on the page until the thing it was about is
// gone.
export type Outcome = {
  readonly state: "sending" | "done" | "failed";
  readonly text: string;
};

// What a view may do besides showing something.
export type Ui = {
  readonly now: number;
  readonly by: string;
  draft(key: string): string;
  setDraft(key: string, text: string): void;
  outcome(key: string): Outcome | undefined;
  // Sends one action for the key at a time. What it was about is said with the
  // answer.
  act(key: string, what: string, action: Action): void;
  verify(key: string, source: string): void;
};

export type Rendered = (ui: Ui) => readonly Child[];

export type View = {
  // Of the entry in the menu that it belongs to.
  readonly menu: string;
  title(params: Params): string;
  load(client: Client, params: Params): Promise<Rendered>;
  // Whether a new record can change what is shown.
  concerns(notice: Notice, params: Params): boolean;
};
