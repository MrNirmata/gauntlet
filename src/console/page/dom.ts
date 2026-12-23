import { printable } from "../../text.ts";
import type { Attribute, Child, Element, PageEvent } from "./tree.ts";

// Puts a tree on the screen, and changes only what differs from the one
// before, so a live update takes neither the focus nor a half-written reason
// away. This is the one place that touches the document. It knows
// createElement and text nodes, and nothing that reads markup.

export type DomNode = { textContent: string | null };
export type DomElement = DomNode & {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  insertBefore(node: DomNode, before: DomNode | null): unknown;
  removeChild(node: DomNode): unknown;
  addEventListener(type: string, listener: (event: DomEvent) => void): void;
};
export type DomEvent = {
  readonly type: string;
  readonly currentTarget: unknown;
};
export type DomDocument = {
  createElement(tag: string): DomElement;
  createElementNS(namespace: string, tag: string): DomElement;
  createTextNode(text: string): DomNode;
};

const SVG = "http://www.w3.org/2000/svg";
const SVG_TAGS = new Set(
  "svg g path line rect circle polyline text".split(" "),
);
const TAGS = new Set(
  "a button caption code dd details div dl dt footer h1 h2 h3 header input label li main nav ol p pre section span strong summary table tbody td textarea th thead time tr ul".split(
    " ",
  ),
);
const ATTRIBUTES = new Set(
  "class colspan cx cy d datetime disabled for height href id maxlength open placeholder points r role rows scope tabindex text-anchor title type viewBox width x x1 x2 y y1 y2".split(
    " ",
  ),
);

// Characters that take up no room, or look like a space and are none. They are
// letters or marks to Unicode, so printable leaves them.
const HOLLOW = /\p{DI}|\u2800|(?! )\p{Zs}/gu;

// Text as it goes on the screen. A character that reorders, hides, or moves
// what is around it is shown as its number. Line breaks and tabs stay: an
// element that is not a pre makes one space of them.
export function visible(text: string): string {
  return text
    .split(/([\n\t])/)
    .map((part) => (part === "\n" || part === "\t" ? part : printable(part)))
    .join("")
    .replace(HOLLOW, (char) => {
      const hex = (char.codePointAt(0) ?? 0).toString(16);
      return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
    });
}

type Live = {
  child: Child;
  readonly node: DomNode;
  // Undefined for text.
  readonly parts: Live[] | undefined;
};

export class Mount {
  readonly #document: DomDocument;
  readonly #root: DomElement;
  #live: Live[] = [];
  readonly #handlers = new WeakMap<object, Element["on"]>();

  constructor(document: DomDocument, root: DomElement) {
    this.#document = document;
    this.#root = root;
    root.textContent = "";
  }

  render(children: readonly Child[]): void {
    this.#live = this.#children(this.#root, this.#live, children);
  }

  #children(
    parent: DomElement,
    before: readonly Live[],
    after: readonly Child[],
  ): Live[] {
    const keyed = new Map<string, Live>();
    const plain: Live[] = [];
    for (const live of before) {
      const key = keyOf(live.child);
      if (key === undefined) plain.push(live);
      else keyed.set(key, live);
    }
    const kept = new Set<Live>();
    const next = after.map((child): Live => {
      const key = keyOf(child);
      const old =
        key === undefined
          ? plain.find(
              (live) => !kept.has(live) && isSameKind(live.child, child),
            )
          : keyed.get(key);
      if (!old || kept.has(old) || !isSameKind(old.child, child)) {
        return this.#create(child);
      }
      kept.add(old);
      this.#update(old, child);
      return old;
    });
    // First what goes, so that what stays is in its place already and is not
    // moved. A node that is moved loses the focus.
    for (const live of before) {
      if (!kept.has(live)) parent.removeChild(live.node);
    }
    const stay = before.filter((live) => kept.has(live));
    let at = 0;
    for (const live of next) {
      if (stay[at] === live) {
        at += 1;
        continue;
      }
      const index = stay.indexOf(live, at);
      if (index !== -1) stay.splice(index, 1);
      parent.insertBefore(live.node, stay[at]?.node ?? null);
    }
    return next;
  }

  #create(child: Child): Live {
    if (typeof child === "string") {
      const node = this.#document.createTextNode(visible(child));
      return { child, node, parts: undefined };
    }
    const { tag, attributes, children } = child;
    const isSvg = SVG_TAGS.has(tag);
    if (!isSvg && !TAGS.has(tag)) throw new Error(`no element ${tag}`);
    const node = isSvg
      ? this.#document.createElementNS(SVG, tag)
      : this.#document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) {
      setAttribute(node, name, value);
    }
    this.#listen(node, child);
    return { child, node, parts: this.#children(node, [], children) };
  }

  #update(live: Live, child: Child): void {
    const { child: old, node } = live;
    if (typeof child === "string" || typeof old === "string") {
      if (child !== old) node.textContent = visible(child as string);
      live.child = child;
      return;
    }
    const element = node as DomElement;
    for (const name of Object.keys(old.attributes)) {
      if (child.attributes[name] === undefined) element.removeAttribute(name);
    }
    for (const [name, value] of Object.entries(child.attributes)) {
      if (old.attributes[name] !== value) setAttribute(element, name, value);
    }
    this.#listen(element, child);
    const parts = this.#children(element, live.parts ?? [], child.children);
    live.parts?.splice(0, live.parts.length, ...parts);
    live.child = child;
  }

  // One listener for each type for the life of the element, which looks up
  // what it has to do now.
  #listen(node: DomElement, { on }: Element): void {
    const known = this.#handlers.get(node);
    this.#handlers.set(node, on);
    for (const type of Object.keys(on)) {
      if (known && Object.hasOwn(known, type)) continue;
      node.addEventListener(type, (event) => {
        const { value } = event.currentTarget as { value?: unknown };
        const told: PageEvent = {
          type,
          value: typeof value === "string" ? value : "",
        };
        this.#handlers.get(node)?.[type]?.(told);
      });
    }
  }
}

function keyOf(child: Child): string | undefined {
  return typeof child === "string" ? undefined : child.key;
}

function isSameKind(a: Child, b: Child): boolean {
  if (typeof a === "string" || typeof b === "string")
    return typeof a === typeof b;
  // A listener is never taken off, so an element that had one is not reused
  // for one that has none.
  return (
    a.tag === b.tag && Object.keys(a.on).join() === Object.keys(b.on).join()
  );
}

function setAttribute(node: DomElement, name: string, value: Attribute): void {
  if (!ATTRIBUTES.has(name) && !/^aria-[a-z]+$/.test(name)) {
    throw new Error(`no attribute ${name}`);
  }
  if (value === undefined || value === false) {
    node.removeAttribute(name);
    return;
  }
  // The only links are to pages of the console. //host is another host.
  if (name === "href" && !/^(?:#|\/(?!\/))/.test(String(value))) {
    throw new Error("a link leads out of the console");
  }
  node.setAttribute(name, value === true ? "" : visible(String(value)));
}
