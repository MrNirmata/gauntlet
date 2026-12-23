// What a view returns: a description of elements and never markup. There is no
// way from a string to an element here, so text from a journal can only ever
// become text.

export type Attribute = string | number | boolean | undefined;

export type PageEvent = {
  readonly type: string;
  // The value of the field that the event is about.
  readonly value: string;
};

export type Element = {
  readonly tag: string;
  // Tells rows apart when the list around them changes.
  readonly key: string | undefined;
  readonly attributes: Readonly<Record<string, Attribute>>;
  readonly on: Readonly<Record<string, (event: PageEvent) => void>>;
  readonly children: readonly Child[];
};

export type Child = Element | string;
export type Loose = Child | number | undefined | false | readonly Loose[];

type Props = Readonly<Record<string, Attribute>> & {
  readonly key?: string;
};

export function h(
  tag: string,
  props?: Props | null,
  ...children: readonly Loose[]
): Element {
  const { key, ...attributes } = props ?? {};
  return { tag, key, attributes, on: {}, children: flat(children) };
}

export function on(
  element: Element,
  type: "click" | "input",
  handler: (event: PageEvent) => void,
): Element {
  return { ...element, on: { ...element.on, [type]: handler } };
}

export function flat(children: Loose): readonly Child[] {
  if (children === undefined || children === false) return [];
  if (typeof children === "number") return [String(children)];
  if (typeof children === "string") return children === "" ? [] : [children];
  if (isList(children)) return children.flatMap((child) => flat(child));
  return [children];
}

const isList = (value: Element | readonly Loose[]): value is readonly Loose[] =>
  Array.isArray(value);

// All of the text in it, as a reader hears it.
export function textOf(children: Loose): string {
  return flat(children)
    .map((child) =>
      typeof child === "string" ? child : textOf(child.children),
    )
    .join("");
}
