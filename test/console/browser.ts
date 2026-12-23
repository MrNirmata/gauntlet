import { onTestFinished } from "vitest";
import { Client } from "../../src/console/page/api.ts";
import type {
  DomElement,
  DomEvent,
  DomNode,
} from "../../src/console/page/dom.ts";
import { Shell } from "../../src/console/page/shell.ts";
import { eventually, type Page } from "./support.ts";

// Enough of a document for the real page over a real server. It knows what the
// page may use, so reaching for anything that reads markup is an error here.

type Listener = (event: DomEvent) => void;

export class FakeText implements DomNode {
  textContent: string | null;
  parent: FakeElement | undefined;

  constructor(text: string) {
    this.textContent = text;
  }
}

export class FakeElement implements DomElement {
  readonly tag: string;
  readonly attributes = new Map<string, string>();
  readonly children: (FakeElement | FakeText)[] = [];
  readonly listeners = new Map<string, Listener[]>();
  parent: FakeElement | undefined;
  value = "";
  // How often it was put somewhere. A node that is moved loses the focus.
  moves = 0;

  constructor(tag: string) {
    this.tag = tag;
  }

  get textContent(): string {
    return this.children.map((child) => child.textContent ?? "").join("");
  }

  set textContent(text: string) {
    for (const child of this.children) child.parent = undefined;
    this.children.length = 0;
    if (text !== "") this.insertBefore(new FakeText(text), null);
  }

  set innerHTML(_: string) {
    throw new Error("the page reads markup");
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  insertBefore(node: DomNode, before: DomNode | null): void {
    const child = nodeOf(node);
    child.parent?.removeChild(child);
    const at =
      before === null
        ? this.children.length
        : this.children.indexOf(nodeOf(before));
    if (at < 0) throw new Error("the node to insert before is not here");
    this.children.splice(at, 0, child);
    child.parent = this;
    if (child instanceof FakeElement) child.moves += 1;
  }

  removeChild(node: DomNode): void {
    const at = this.children.indexOf(nodeOf(node));
    if (at < 0) throw new Error("the node to remove is not here");
    this.children.splice(at, 1);
    nodeOf(node).parent = undefined;
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  fire(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ type, currentTarget: this });
    }
  }

  // This one and everything in it, in the order of the document.
  *all(): Generator<FakeElement> {
    yield this;
    for (const child of this.children) {
      if (child instanceof FakeElement) yield* child.all();
    }
  }

  *texts(): Generator<string> {
    for (const child of this.children) {
      if (child instanceof FakeText) yield child.textContent ?? "";
      else yield* child.texts();
    }
  }
}

function nodeOf(node: DomNode): FakeElement | FakeText {
  if (node instanceof FakeElement || node instanceof FakeText) return node;
  throw new Error("a node of another document");
}

export const fakeDocument = {
  createElement: (tag: string) => new FakeElement(tag),
  createElementNS: (_: string, tag: string) => new FakeElement(tag),
  createTextNode: (text: string) => new FakeText(text),
};

export type Browser = {
  readonly root: FakeElement;
  // Of the main part, without the menu.
  text(): string;
  find(tag: string, text?: string): FakeElement | undefined;
  open(href: string): Promise<void>;
  // Until the page shows it.
  sees(text: string | RegExp): Promise<string>;
  press(button: string): void;
  // Into the field whose label starts with this.
  write(label: string, text: string): void;
  readonly sent: readonly string[];
};

// The page of somebody who is signed in, as the browser has it.
export function openBrowser(page: Page): Browser {
  const { clock, origin, headers } = page;
  const root = new FakeElement("div");
  const location = { pathname: "/", search: "", hash: "" };
  const go = (href: string): void => {
    const url = new URL(href, origin);
    location.pathname = url.pathname;
    location.search = url.search;
  };
  const sent: string[] = [];
  let ids = 0;
  const { cookie = "" } = headers;
  const key = headers["x-gauntlet-key"] ?? null;
  const shell = new Shell({
    document: fakeDocument,
    root,
    client: new Client(
      (url, { credentials: _, ...init }) => {
        if (init.method === "POST") sent.push(init.body ?? "");
        return fetch(origin + url, {
          ...init,
          headers: { ...init.headers, cookie, origin },
        });
      },
      { getItem: () => key, setItem() {}, removeItem() {} },
    ),
    now: () => clock.now(),
    sleep: (ms, signal) => clock.sleep(ms, signal).catch(() => {}),
    newId: () => {
      ids += 1;
      return `page${String(ids).padStart(20, "0")}`;
    },
    setTitle() {},
    location,
    go,
    toStart() {},
    keepFocus() {},
  });
  onTestFinished(() => shell.stop());
  const main = (): FakeElement => {
    for (const element of root.all())
      if (element.tag === "main") return element;
    return root;
  };
  const text = (): string => main().textContent;
  const find = (tag: string, words?: string): FakeElement | undefined =>
    [...main().all()].find(
      (element) =>
        element.tag === tag &&
        (words === undefined || element.textContent === words),
    );
  let isStarted = false;
  return {
    root,
    text,
    find,
    sent,
    async open(href) {
      go(href);
      if (isStarted) await shell.moved();
      else await shell.start();
      isStarted = true;
    },
    sees: (wanted) =>
      eventually(clock, () => {
        const now = text();
        const isThere =
          typeof wanted === "string" ? now.includes(wanted) : wanted.test(now);
        return isThere ? now : undefined;
      }).catch(() => {
        throw new Error(`the page does not show ${String(wanted)}: ${text()}`);
      }),
    press(words) {
      const button = find("button", words);
      if (!button) throw new Error(`no button ${words}: ${text()}`);
      if (button.attributes.has("disabled")) {
        throw new Error(`${words} is disabled`);
      }
      button.fire("click");
    },
    write(label, words) {
      const all = [...main().all()];
      const id = all
        .find(
          (element) =>
            element.tag === "label" && element.textContent.startsWith(label),
        )
        ?.attributes.get("for");
      const input = all.find(
        (element) =>
          element.tag === "input" && element.attributes.get("id") === id,
      );
      if (!input) throw new Error(`no field ${label}`);
      input.value = words;
      input.fire("input");
    },
  };
}
