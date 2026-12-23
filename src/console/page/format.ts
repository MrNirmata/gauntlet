import type { Block, DecisionInfo, Estimate, Question } from "../types.ts";
import { link, type Ui } from "./router.ts";
import { type Element, h, type Loose, on } from "./tree.ts";

// How one value looks, wherever it is shown.

// A word of a command that a person will copy. Names and directories come from
// a journal, so a shell must not read anything into them. One with a character
// that does not show, or that a command would take for an option, is not put
// into a command at all.
export function word(text: string, what: string): string {
  if (text === "" || /^-|[\p{C}\p{Zl}\p{Zp}]/u.test(text)) return `<${what}>`;
  if (/^[\w@%+=:,./-]+$/.test(text)) return text;
  return `'${text.replaceAll("'", "'\\''")}'`;
}

const two = (value: number): string => String(value).padStart(2, "0");

// UTC, as the risk day and the command line have it. The head of the page says
// so once.
export function timeText(t: number): string {
  const date = new Date(t);
  if (Number.isNaN(date.getTime())) return "no time";
  return `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())}`;
}

export function time(t: number): Element {
  const text = timeText(t);
  return text === "no time"
    ? h("span", {}, text)
    : h("time", { datetime: new Date(t).toISOString() }, text);
}

export function lasting(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60)
    return `${minutes} min ${Math.floor((ms % 60_000) / 1000)} s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

export function untilText(t: number, now: number): string {
  return t > now
    ? `in ${lasting(t - now)}`
    : `${lasting(now - t)} ago, so nobody can answer it any more`;
}

export const count = (value: number): string =>
  String(Math.round(value)).replace(/\B(?=(?:\d{3})+$)/g, ",");

// Digits of a decimal string in threes. The number is never changed.
export function amount(text: string): string {
  const [, sign = "", whole = "", rest = ""] =
    /^(-?)(\d+)(\.\d+)?$/.exec(text) ?? [];
  if (whole === "") return text;
  return `${sign}${whole.replace(/\B(?=(?:\d{3})+$)/g, ",")}${rest}`;
}

// The same to the cent, for a sum that is looked at and not worked with. The
// record has every digit.
export function cents(text: string): string {
  return amount(Number(text).toFixed(2));
}

export function money(costUsd: number | null | undefined): string {
  if (costUsd === undefined) return "";
  return costUsd === null ? "not known" : `$${costUsd.toFixed(4)}`;
}

export const percent = (share: number, digits = 1): string =>
  `${(share * 100).toFixed(digits)}%`;

export function interval({ value, low, high, level }: Estimate): string {
  return `${percent(value)}, ${percent(level, 0)} interval ${percent(low)} to ${percent(high)}`;
}

// Good news, bad news, something that wants a person, something at work, and
// the rest. Each has a shape besides its colour, and the word is always there.
export type Tone = "good" | "bad" | "ask" | "busy" | "plain";

const SHAPES: Readonly<Record<Tone, () => Element>> = {
  good: () => h("path", { d: "M2 6.5 5 9.5 10 3" }),
  bad: () => h("path", { d: "M2.5 2.5 9.5 9.5 M9.5 2.5 2.5 9.5" }),
  ask: () => h("path", { d: "M6 1.5 11 10.5 1 10.5Z" }),
  busy: () => h("circle", { cx: 6, cy: 6, r: 4, class: "solid" }),
  plain: () => h("circle", { cx: 6, cy: 6, r: 3.5 }),
};

export function state(tone: Tone, word: string): Element {
  return h(
    "span",
    { class: `state ${tone}` },
    h("svg", { viewBox: "0 0 12 12", "aria-hidden": "true" }, SHAPES[tone]()),
    word,
  );
}

const TONES: Readonly<Record<string, Tone>> = {
  completed: "good",
  failed: "bad",
  cancelled: "plain",
  waiting: "ask",
  running: "busy",
  queued: "plain",
  unknown: "bad",
};

export const runState = (status: string): Element =>
  state(TONES[status] ?? "plain", status);

export const mono = (text: string): Element => h("code", {}, text);

export type Column = {
  readonly head: string;
  // Numbers stand at the right, under each other.
  readonly number?: boolean;
};

type Row = {
  readonly key: string;
  readonly cells: readonly Loose[];
  // Below the row, over its whole width.
  readonly more?: Loose;
};

// The first cell of a row is its heading. The region scrolls by itself, so a
// wide table never widens the page, and it takes the focus so that the keys
// can scroll it.
export function table(
  caption: string,
  columns: readonly Column[],
  rows: readonly Row[],
): Element {
  const cellOf = (cell: Loose, index: number): Element => {
    const column = columns[index];
    const props = {
      class: column?.number ? "number" : undefined,
    };
    return index === 0
      ? h("th", { ...props, scope: "row" }, cell)
      : h("td", props, cell);
  };
  return h(
    "div",
    { class: "scroll", role: "region", "aria-label": caption, tabindex: 0 },
    h(
      "table",
      {},
      h("caption", {}, caption),
      h(
        "thead",
        {},
        h(
          "tr",
          {},
          columns.map(({ head, number }) =>
            h(
              "th",
              { scope: "col", class: number ? "number" : undefined },
              head,
            ),
          ),
        ),
      ),
      h(
        "tbody",
        {},
        rows.flatMap(({ key, cells, more }) => [
          h("tr", { key }, cells.map(cellOf)),
          more
            ? h(
                "tr",
                { key: `${key} more`, class: "more" },
                h("td", { colspan: columns.length }, more),
              )
            : undefined,
        ]),
      ),
    ),
  );
}

export function facts(
  items: readonly (readonly [string, Loose] | undefined)[],
): Element {
  return h(
    "dl",
    { class: "facts" },
    items.map((item) => {
      if (!item) return undefined;
      const [name, value] = item;
      return h("div", { key: name }, h("dt", {}, name), h("dd", {}, value));
    }),
  );
}

export function note(tone: Tone, ...text: readonly Loose[]): Element {
  return h("p", { class: `note ${tone}` }, ...text);
}

// Nothing to show, and what puts something here.
export function empty(what: string, command: string): Element {
  return h("div", { class: "empty" }, h("p", {}, what), h("pre", {}, command));
}

export function absentNote(absent: readonly string[] | undefined): Loose {
  return (absent ?? []).map((text) =>
    h("p", { class: "note bad", key: text }, `Not in this list: ${text}`),
  );
}

export function pager(
  path: string,
  params: Readonly<Record<string, string | undefined>>,
  older: string | undefined,
  words: readonly [string, string] = ["Newest", "Older"],
): Loose {
  const { cursor, ...rest } = params;
  if (cursor === undefined && older === undefined) return undefined;
  return h(
    "nav",
    { class: "pager", "aria-label": "Pages" },
    cursor === undefined
      ? undefined
      : h("a", { href: link(path, rest) }, words[0]),
    older === undefined
      ? undefined
      : h("a", { href: link(path, { ...rest, cursor: older }) }, words[1]),
  );
}

// Text of a model, a tool, or a person, as it was written.
export function block(
  { label, text, cut }: Block,
  record: { readonly source: string; readonly seq: number } | undefined,
): Element {
  return h(
    "div",
    { class: "block" },
    h("div", { class: "label" }, label),
    h("pre", { tabindex: 0, role: "region", "aria-label": label }, text),
    cut > 0
      ? h(
          "p",
          { class: "soft" },
          `${count(cut)} more characters. `,
          record
            ? h("a", { href: link("/record", record) }, "Read the whole record")
            : undefined,
        )
      : undefined,
  );
}

export function decision(info: DecisionInfo): Element {
  return facts([
    ["Rule", info.rule === undefined ? "none, the default" : mono(info.rule)],
    ["Reason", info.reason],
    info.matched.length > 1
      ? ["Also matched", mono(info.matched.join(", "))]
      : undefined,
    info.obligations.length > 0
      ? ["With it", info.obligations.join("; ")]
      : undefined,
    ["Policy", mono(info.policy)],
  ]);
}

export function button(
  text: string,
  press: () => void,
  more: { readonly class?: string; readonly disabled?: boolean } = {},
): Element {
  return on(h("button", { type: "button", ...more }, text), "click", press);
}

export function field(
  ui: Ui,
  key: string,
  label: string,
  maxlength = 2000,
): Element {
  const id = `f-${key.replace(/[^\w-]/g, "-")}`;
  return h(
    "div",
    { class: "field" },
    h("label", { for: id }, label),
    on(h("input", { id, type: "text", maxlength }), "input", ({ value }) =>
      ui.setDraft(key, value),
    ),
  );
}

export function outcome(ui: Ui, key: string): Loose {
  const known = ui.outcome(key);
  if (!known) return undefined;
  const tone = { sending: "busy", done: "good", failed: "bad" } as const;
  return h("p", { class: "outcome" }, state(tone[known.state], known.text));
}

export const isBusy = (ui: Ui, key: string): boolean => {
  const known = ui.outcome(key);
  return known?.state === "sending" || known?.state === "done";
};

export function questionTitle(question: Question): string {
  switch (question.kind) {
    case "approval":
      return `Run ${question.tool}?`;
    case "doubt":
      return `Did ${question.tool} happen?`;
    case "guard":
      return `Let ${question.tool} on ${question.server} run?`;
  }
}
