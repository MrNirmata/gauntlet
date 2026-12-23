import type { Done, Notice, Status, VerifyView } from "../types.ts";
import { ApiError, type Client } from "./api.ts";
import { desk, desks, order } from "./desk.ts";
import { type DomDocument, type DomElement, Mount } from "./dom.ts";
import { evals, evaluation } from "./evals.ts";
import { count, note, state } from "./format.ts";
import { guard } from "./guard.ts";
import { journal, journals, record } from "./journals.ts";
import { research, study, trials } from "./research.ts";
import {
  type Outcome,
  type Params,
  paramsOf,
  type Rendered,
  type Ui,
  type View,
} from "./router.ts";
import { run, runs } from "./runs.ts";
import { Follower } from "./stream.ts";
import { type Child, h, type Loose, on } from "./tree.ts";
import { waiting } from "./waiting.ts";

const VIEWS: ReadonlyMap<string, View> = new Map([
  ["/", waiting],
  ["/runs", runs],
  ["/run", run],
  ["/guard", guard],
  ["/evals", evals],
  ["/eval", evaluation],
  ["/research", research],
  ["/study", study],
  ["/trials", trials],
  ["/desks", desks],
  ["/desk", desk],
  ["/order", order],
  ["/journals", journals],
  ["/journal", journal],
  ["/record", record],
]);

const MENU: readonly (readonly [string, string])[] = [
  ["/", "Waiting"],
  ["/runs", "Runs"],
  ["/guard", "Guard"],
  ["/evals", "Evals"],
  ["/research", "Research"],
  ["/desks", "Desks"],
  ["/journals", "Journals"],
];

// Records come in bursts. The view is loaded once for all of them.
const SETTLE_MS = 250;
// An index is asked about this often while it is made.
const INDEX_MS = 1000;
// So that "in 4 min" stays true.
export const TICK_MS = 15_000;

export type World = {
  readonly document: DomDocument;
  readonly root: DomElement;
  readonly client: Client;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  // Letters and digits that nobody sent before.
  newId(): string;
  setTitle(title: string): void;
  // Where the page is, and how it goes somewhere else without a new load.
  readonly location: {
    readonly pathname: string;
    readonly search: string;
    readonly hash: string;
  };
  go(href: string, replaces: boolean): void;
  // To the start of a page that is new.
  toStart(): void;
  // The control that had the focus can be gone after an action. Without this
  // the keyboard would start again at the top of the window.
  keepFocus(): void;
};

type Shown =
  | { readonly kind: "loading" }
  | { readonly kind: "view"; readonly render: Rendered }
  | { readonly kind: "error"; readonly error: ApiError };

export class Shell {
  readonly #world: World;
  readonly #mount: Mount;
  readonly #follower: Follower;
  readonly #drafts = new Map<string, string>();
  readonly #outcomes = new Map<string, Outcome>();
  #shown: Shown = { kind: "loading" };
  #status: Status | undefined;
  #isLive = false;
  #isSignedOut = false;
  // Said aloud by a screen reader.
  #said = "";
  // What was done last. The thing it was about has left the page by then.
  #did: string | undefined;
  // Of the load whose answer counts.
  #turn = 0;
  #isSettling = false;

  constructor(world: World) {
    this.#world = world;
    this.#mount = new Mount(world.document, world.root);
    this.#follower = new Follower(
      world.client,
      {
        record: (notice) => this.#heard(notice),
        reset: () => this.#soon(),
        live: (isLive) => {
          this.#isLive = isLive;
          this.#draw();
        },
        refused: () => this.#signOut(),
      },
      (ms, signal) => world.sleep(ms, signal),
    );
  }

  // The token leaves the address bar before anything else happens. Called again
  // when another link is opened in the same page.
  async start(): Promise<void> {
    const { location, client } = this.#world;
    const [, token] = /^#token=([0-9a-f]+)$/.exec(location.hash) ?? [];
    if (token !== undefined) {
      this.#world.go(`${location.pathname}${location.search}`, true);
      try {
        await client.login(token);
      } catch (error) {
        // A link that is opened a second time in the same browser is no
        // reason to turn away somebody who is signed in.
        if (!client.hasKey) {
          this.#shown = { kind: "error", error: asApiError(error) };
          this.#isSignedOut = true;
          this.#draw();
          return;
        }
      }
    }
    if (!client.hasKey) {
      this.#signOut();
      return;
    }
    this.#isSignedOut = false;
    this.#follower.start();
    await this.load();
  }

  // A page nobody looks at needs no feed. It goes on where it stopped.
  setVisible(isVisible: boolean): void {
    if (this.#isSignedOut) return;
    if (isVisible) this.#follower.start();
    else this.#follower.stop();
  }

  tick(): void {
    if (this.#shown.kind === "view") this.#draw();
  }

  stop(): void {
    this.#follower.stop();
    this.#turn += 1;
  }

  // Another page of the console, by a link or by the way back.
  async moved(): Promise<void> {
    this.#shown = { kind: "loading" };
    this.#said = "";
    this.#outcomes.clear();
    this.#did = undefined;
    this.#draw();
    this.#world.toStart();
    await this.load();
  }

  async load(): Promise<void> {
    if (this.#isSignedOut) return;
    this.#turn += 1;
    const turn = this.#turn;
    const { client } = this.#world;
    const { view, params } = this.#here();
    this.#world.setTitle(`${view?.title(params) ?? "Not found"} - gauntlet`);
    try {
      const [status, render] = await Promise.all([
        client.read<Status>("status"),
        view?.load(client, params),
      ]);
      if (turn !== this.#turn) return;
      this.#greet(status);
      this.#shown = render
        ? { kind: "view", render }
        : {
            kind: "error",
            error: new ApiError({
              code: "not-found",
              error: "There is no such page",
            }),
          };
    } catch (error) {
      if (turn !== this.#turn) return;
      const known = asApiError(error);
      if (known.failure.code === "signed-out") {
        this.#signOut();
        return;
      }
      this.#shown = { kind: "error", error: known };
      if (known.failure.code === "indexing") this.#later(INDEX_MS);
    }
    this.#draw();
  }

  #here(): { readonly view: View | undefined; readonly params: Params } {
    const { pathname, search } = this.#world.location;
    return { view: VIEWS.get(pathname), params: paramsOf(search) };
  }

  // Says aloud what a person should hear of without looking.
  #greet(status: Status): void {
    const before = this.#status;
    this.#status = status;
    if (!before) return;
    if (status.stopped > before.stopped)
      this.#said = "A kill switch was engaged";
    else if (status.waiting !== before.waiting) {
      this.#said =
        status.waiting === 0
          ? "Nothing waits for you"
          : `${status.waiting} ${status.waiting === 1 ? "thing waits" : "things wait"} for you`;
    }
  }

  #heard(notice: Notice): void {
    const { view, params } = this.#here();
    // The number in the menu is about every journal.
    const counts =
      /^(?:run|approval|risk):/.test(notice.stream) &&
      !notice.type.startsWith("lease.");
    if (counts || view?.concerns(notice, params)) this.#soon();
  }

  #soon(): void {
    if (this.#isSettling) return;
    this.#isSettling = true;
    this.#later(SETTLE_MS);
  }

  #later(ms: number): void {
    void this.#world.sleep(ms).then(() => {
      this.#isSettling = false;
      return this.load();
    });
  }

  #signOut(): void {
    this.#follower.stop();
    this.#isSignedOut = true;
    this.#shown = {
      kind: "error",
      error: new ApiError({
        code: "signed-out",
        error:
          "Not signed in. Open the link that gauntlet console printed on the terminal. It works once. For a new one, stop the console and start it again",
      }),
    };
    this.#draw();
  }

  async #leave(): Promise<void> {
    await this.#world.client.logout().catch(() => {});
    this.#signOut();
  }

  #ui(): Ui {
    return {
      now: this.#world.now(),
      by: this.#status?.by ?? "",
      draft: (key) => this.#drafts.get(key) ?? "",
      setDraft: (key, text) => {
        this.#drafts.set(key, text);
        this.#draw();
      },
      outcome: (key) => this.#outcomes.get(key),
      act: (key, what, action) => {
        void this.#send(key, async (client) => {
          const { done } = await client.write<Done>("act", {
            id: this.#world.newId(),
            action,
          });
          this.#did = `${done}: ${what}`;
          return this.#did;
        });
      },
      verify: (key, source) => {
        void this.#send(key, async (client) => {
          const { ok } = await client.write<VerifyView>("verify", { source });
          return ok ? "The chain holds" : "It does not verify";
        });
      },
    };
  }

  // Once for a key, until it failed. The server does the same id once, so
  // even a request that the network repeats is one action.
  async #send(
    key: string,
    write: (client: Client) => Promise<string>,
  ): Promise<void> {
    if (this.#outcomes.get(key)?.state === "sending") return;
    this.#outcomes.set(key, { state: "sending", text: "Sending" });
    this.#draw();
    try {
      const text = await write(this.#world.client);
      this.#outcomes.set(key, { state: "done", text });
      this.#drafts.delete(key);
      this.#said = text;
    } catch (error) {
      const { message } = asApiError(error);
      this.#outcomes.set(key, { state: "failed", text: message });
      this.#said = `Not done: ${message}`;
    }
    this.#draw();
    await this.load();
    this.#world.keepFocus();
  }

  #draw(): void {
    this.#mount.render([
      h("a", { class: "skip", href: "#main" }, "Skip to the content"),
      this.#header(),
      h(
        "div",
        { class: "said", role: "status", "aria-live": "polite" },
        this.#said,
      ),
      h("main", { id: "main", tabindex: -1 }, this.#content()),
    ]);
  }

  #header(): Child {
    const { view } = this.#here();
    const status = this.#status;
    return h(
      "header",
      {},
      h("strong", { class: "name" }, "gauntlet"),
      h(
        "nav",
        { "aria-label": "Views" },
        h(
          "ul",
          {},
          MENU.map(([href, text]) =>
            h(
              "li",
              { key: href },
              h(
                "a",
                {
                  href,
                  "aria-current": view?.menu === href ? "page" : undefined,
                },
                text,
                href === "/" && status && status.waiting > 0
                  ? h("span", { class: "count" }, ` ${count(status.waiting)}`)
                  : undefined,
              ),
            ),
          ),
        ),
      ),
      h(
        "div",
        { class: "who" },
        this.#isSignedOut
          ? state("plain", "signed out")
          : this.#isLive
            ? state("good", "live")
            : state("ask", "not live"),
        status ? h("span", {}, `as ${status.by}, times in UTC`) : undefined,
        this.#isSignedOut
          ? undefined
          : on(h("button", { type: "button" }, "Sign out"), "click", () => {
              void this.#leave();
            }),
      ),
    );
  }

  #content(): Loose {
    const status = this.#status;
    const banner =
      status?.demo && !this.#isSignedOut
        ? h(
            "p",
            { class: "note ask", key: "demo" },
            state("ask", "Demo"),
            ". gauntlet console demo made these journals with a scripted model and a simulated exchange. No model was asked and no market was traded.",
          )
        : undefined;
    const shown = this.#shown;
    switch (shown.kind) {
      case "loading":
        return [banner, h("p", { class: "soft", key: "loading" }, "Loading.")];
      case "error":
        return [banner, this.#error(shown.error)];
      case "view":
        return [
          banner,
          this.#did === undefined
            ? undefined
            : h(
                "p",
                { class: "note good", key: "did" },
                state("good", this.#did),
              ),
          shown.render(this.#ui()),
        ];
    }
  }

  #error({ failure }: ApiError): Loose {
    const { code, error, progress } = failure;
    if (progress) {
      return h(
        "div",
        { key: "error" },
        h("h1", {}, "The journal is being indexed"),
        h(
          "p",
          {},
          `${count(progress.done)} of ${count(progress.total)} records. The page goes on by itself.`,
        ),
      );
    }
    const isOut = code === "signed-out";
    return h(
      "div",
      { key: "error" },
      h("h1", {}, isOut ? "Signed out" : "This cannot be shown"),
      note(isOut ? "ask" : "bad", `${error}.`),
      isOut
        ? undefined
        : on(h("button", { type: "button" }, "Try again"), "click", () => {
            void this.moved();
          }),
    );
  }
}

function asApiError(error: unknown): ApiError {
  return error instanceof ApiError
    ? error
    : new ApiError({
        code: "internal",
        error:
          "The page broke while it made sense of the answer. Load it again, and look at the console of the browser",
      });
}
