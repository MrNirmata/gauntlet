import { Client } from "./api.ts";
import type { DomDocument, DomElement } from "./dom.ts";
import { Shell, TICK_MS } from "./shell.ts";

// The start of the page in a browser. What a browser has is named here, field
// by field, and the rest of the page is handed what it needs.

type Click = {
  readonly target: { closest?(selector: string): AnchorLike | null } | null;
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented: boolean;
  preventDefault(): void;
};
type AnchorLike = { getAttribute(name: string): string | null };

declare const document: DomDocument & {
  title: string;
  readonly hidden: boolean;
  readonly activeElement: unknown;
  readonly body: unknown;
  getElementById(id: string): (DomElement & { focus(): void }) | null;
  addEventListener(type: "click", listener: (event: Click) => void): void;
  addEventListener(type: "visibilitychange", listener: () => void): void;
};
declare const window: {
  readonly location: {
    readonly pathname: string;
    readonly search: string;
    readonly hash: string;
  };
  readonly history: {
    pushState(state: null, unused: string, url: string): void;
    replaceState(state: null, unused: string, url: string): void;
  };
  readonly localStorage: {
    getItem(name: string): string | null;
    setItem(name: string, value: string): void;
    removeItem(name: string): void;
  };
  scrollTo(x: number, y: number): void;
  addEventListener(type: "popstate", listener: () => void): void;
};

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

function start(root: DomElement): void {
  const { location, history, localStorage } = window;
  const shell = new Shell({
    document,
    root,
    client: new Client((url, init) => fetch(url, init), localStorage),
    now: () => Date.now(),
    sleep,
    newId: () =>
      [...crypto.getRandomValues(new Uint8Array(16))]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join(""),
    setTitle: (title) => {
      document.title = title;
    },
    location,
    go: (href, replaces) => {
      if (replaces) history.replaceState(null, "", href);
      else history.pushState(null, "", href);
    },
    toStart: () => {
      document.getElementById("main")?.focus();
      window.scrollTo(0, 0);
    },
    keepFocus: () => {
      const { activeElement, body } = document;
      if (activeElement === null || activeElement === body) {
        document.getElementById("main")?.focus();
      }
    },
  });
  // A plain click on a link stays in the page. Anything else is the
  // browser's, a new tab for one.
  document.addEventListener("click", (event) => {
    const href = event.target?.closest?.("a")?.getAttribute("href");
    const isPlain =
      event.button === 0 &&
      !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
    if (!href?.startsWith("/") || !isPlain || event.defaultPrevented) return;
    event.preventDefault();
    history.pushState(null, "", href);
    void shell.moved();
  });
  document.addEventListener("visibilitychange", () => {
    shell.setVisible(!document.hidden);
  });
  window.addEventListener("popstate", () => {
    const { hash } = window.location;
    // A new link that is opened where a page was open changes the fragment
    // and loads nothing.
    if (hash.startsWith("#token=")) void shell.start();
    // The skip link changes it as well, and that is no other page.
    else if (hash !== "#main") void shell.moved();
  });
  setInterval(() => shell.tick(), TICK_MS);
  void shell.start();
}

const root = document.getElementById("app");
if (root) start(root);
