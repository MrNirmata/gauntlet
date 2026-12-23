import type {
  Comment,
  Data,
  Expr,
  Item,
  ObligationNode,
  PolicyFile,
  Segment,
  StringLiteral,
  Trivia,
} from "./ast.ts";
import { parse } from "./parser.ts";
import type { Report, SourceFile } from "./source.ts";

const WIDTH = 80;
const INDENT = 2;
const PLAIN_WORD = /^[A-Za-z_][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)*$/;

// A layout in the style of Wadler: a group goes on one line when it fits, and
// breaks at all of its own line breaks when it does not. The output depends on
// the tree alone, which is what makes formatting twice the same as once.
type Doc =
  | string
  | readonly Doc[]
  // A break, or this text when the group is on one line.
  | { readonly kind: "line"; readonly flat: string }
  | { readonly kind: "nest"; readonly doc: Doc }
  | { readonly kind: "group"; readonly doc: Doc }
  // Only written when the group breaks.
  | { readonly kind: "broken"; readonly text: string };

type Work = {
  readonly doc: Doc;
  readonly indent: number;
  readonly flat: boolean;
};

const LINE: Doc = { kind: "line", flat: " " };
const EDGE: Doc = { kind: "line", flat: "" };
const nest = (doc: Doc): Doc => ({ kind: "nest", doc });
const group = (doc: Doc): Doc => ({ kind: "group", doc });

function isList(doc: Doc): doc is readonly Doc[] {
  return Array.isArray(doc);
}

function layout(
  doc: Doc,
  indent: number,
  column: number,
  width: number,
): string {
  let out = "";
  let at = column;
  const work: Work[] = [{ doc, indent, flat: false }];
  for (;;) {
    const next = work.pop();
    if (next === undefined) return out;
    const { doc: item, indent: depth, flat } = next;
    if (typeof item === "string") {
      out += item;
      at += item.length;
    } else if (isList(item)) {
      for (let index = item.length - 1; index >= 0; index -= 1) {
        work.push({ doc: item[index] as Doc, indent: depth, flat });
      }
    } else if (item.kind === "line") {
      if (flat) {
        out += item.flat;
        at += item.flat.length;
      } else {
        out += `\n${" ".repeat(depth)}`;
        at = depth;
      }
    } else if (item.kind === "broken") {
      if (!flat) {
        out += item.text;
        at += item.text.length;
      }
    } else if (item.kind === "nest") {
      work.push({ doc: item.doc, indent: depth + INDENT, flat });
    } else {
      const fits = flat || fitsIn(item.doc, work, width - at);
      work.push({ doc: item.doc, indent: depth, flat: fits });
    }
  }
}

// Whether the group on one line, and what follows it up to the next break,
// stays inside the width.
function fitsIn(doc: Doc, rest: readonly Work[], room: number): boolean {
  let left = room;
  let restIndex = rest.length;
  const work: { doc: Doc; flat: boolean }[] = [{ doc, flat: true }];
  while (left >= 0) {
    const next = work.pop();
    if (next === undefined) {
      restIndex -= 1;
      const more = rest[restIndex];
      if (more === undefined) return true;
      work.push({ doc: more.doc, flat: more.flat });
      continue;
    }
    const { doc: item, flat } = next;
    if (typeof item === "string") {
      left -= item.length;
    } else if (isList(item)) {
      for (let index = item.length - 1; index >= 0; index -= 1) {
        work.push({ doc: item[index] as Doc, flat });
      }
    } else if (item.kind === "line") {
      if (!flat) return true;
      left -= item.flat.length;
    } else if (item.kind === "broken") {
      if (!flat) left -= item.text.length;
    } else {
      work.push({ doc: item.doc, flat });
    }
  }
  return false;
}

export function quote(value: string): string {
  let out = "";
  for (const char of value) {
    if (char === "\\" || char === '"') out += `\\${char}`;
    else if (char === "\n") out += "\\n";
    else if (char === "\r") out += "\\r";
    else if (char === "\t") out += "\\t";
    else if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(char)) {
      out += `\\u{${(char.codePointAt(0) as number).toString(16)}}`;
    } else out += char;
  }
  return `"${out}"`;
}

function stringText(node: StringLiteral): string {
  return node.raw ? `'${node.value}'` : quote(node.value);
}

export function segmentsText(path: readonly Segment[]): string {
  return path
    .map((segment) => {
      if (segment.kind === "index") return `[${segment.index}]`;
      return PLAIN_WORD.test(segment.name)
        ? `.${segment.name}`
        : `[${quote(segment.name)}]`;
    })
    .join("");
}

function bracketed(open: string, items: readonly Doc[], close: string): Doc {
  if (items.length === 0) return `${open}${close}`;
  const edge = open === "{" ? LINE : EDGE;
  const inner = items.flatMap((item, index) =>
    index === 0 ? [item] : [",", LINE, item],
  );
  return group([
    open,
    nest([edge, inner]),
    { kind: "broken", text: "," },
    edge,
    close,
  ]);
}

// The grammar's levels, loosest first. An operand looser than its place gets
// parentheses.
const LEVEL = {
  or: 0,
  and: 1,
  not: 2,
  compare: 3,
  sum: 4,
  product: 5,
  negate: 6,
  fallback: 7,
  atom: 8,
} as const;

function levelOf(expr: Expr): number {
  switch (expr.kind) {
    case "logic":
      return LEVEL[expr.op];
    case "not":
    case "compare":
    case "negate":
    case "fallback":
      return LEVEL[expr.kind];
    case "arith":
      return expr.op === "+" || expr.op === "-" ? LEVEL.sum : LEVEL.product;
    default:
      return LEVEL.atom;
  }
}

function exprDoc(expr: Expr, level: number): Doc {
  const doc = bareDoc(expr);
  return levelOf(expr) < level ? group(["(", doc, ")"]) : doc;
}

function bareDoc(expr: Expr): Doc {
  switch (expr.kind) {
    case "string":
      return stringText(expr);
    case "number":
    case "duration":
    case "size":
    case "time":
      return expr.text;
    case "bool":
      return String(expr.value);
    case "null":
      return "null";
    case "name":
      return expr.name;
    case "list":
      return bracketed(
        "[",
        expr.items.map((item) => exprDoc(item, LEVEL.or)),
        "]",
      );
    case "access":
      return [exprDoc(expr.base, LEVEL.atom), segmentsText(expr.path)];
    case "call":
      return [
        expr.name,
        bracketed(
          "(",
          expr.args.map((item) => exprDoc(item, LEVEL.or)),
          ")",
        ),
      ];
    case "quantifier":
      return [
        expr.op,
        group([
          "(",
          nest([
            EDGE,
            `${expr.variable} in `,
            exprDoc(expr.list, LEVEL.or),
            ",",
            LINE,
            exprDoc(expr.body, LEVEL.or),
          ]),
          EDGE,
          ")",
        ]),
      ];
    case "not":
      return ["not ", exprDoc(expr.value, LEVEL.not)];
    case "negate":
      return ["-", exprDoc(expr.value, LEVEL.negate)];
    case "logic": {
      const [first, ...others] = expr.items.map((item) =>
        exprDoc(item, LEVEL[expr.op] + 1),
      );
      return group([
        first ?? "",
        nest(others.map((item): Doc => [LINE, `${expr.op} `, item])),
      ]);
    }
    case "compare":
      return [
        exprDoc(expr.left, LEVEL.sum),
        ` ${expr.op} `,
        exprDoc(expr.right, LEVEL.sum),
        expr.ignoreCase ? " ignoring case" : "",
      ];
    case "arith": {
      const own = levelOf(expr);
      return [
        exprDoc(expr.left, own),
        ` ${expr.op} `,
        exprDoc(expr.right, own + 1),
      ];
    }
    case "fallback":
      return [
        exprDoc(expr.value, LEVEL.atom),
        " ?? ",
        // A minus sign after ?? can only start the right side.
        exprDoc(
          expr.otherwise,
          expr.otherwise.kind === "negate" ? LEVEL.negate : LEVEL.fallback,
        ),
      ];
  }
}

// On one line, for a message.
export function exprText(expr: Expr): string {
  return layout(group(bareDoc(expr)), 0, 0, Number.POSITIVE_INFINITY);
}

function dataDoc(data: Data): Doc {
  switch (data.kind) {
    case "string":
      return stringText(data);
    case "number":
      return data.text;
    case "bool":
      return String(data.value);
    case "null":
      return "null";
    case "items":
      return bracketed("[", data.items.map(dataDoc), "]");
    case "fields":
      return bracketed(
        "{",
        data.fields.map((field) => fieldDoc(field.name, field.value)),
        "}",
      );
  }
}

function fieldDoc(name: string, value: Data): Doc {
  return [PLAIN_WORD.test(name) ? name : quote(name), ": ", dataDoc(value)];
}

function obligationDoc(node: ObligationNode): Doc {
  switch (node.kind) {
    case "limit":
      return `limit ${node.count.text} per ${node.window.text} by ${node.per}`;
    case "budget":
      return [
        `budget ${stringText(node.name)} `,
        exprDoc(node.amount, LEVEL.or),
        ` max ${node.max.text}`,
      ];
    case "redact":
      return group([
        "redact ",
        nest(
          node.patterns.map(
            (pattern, index): Doc =>
              index === 0
                ? stringText(pattern)
                : [",", LINE, stringText(pattern)],
          ),
        ),
      ]);
    case "max-result":
      return `max-result ${node.size.text}`;
    case "timeout":
      return `timeout ${node.after.text}`;
    case "log":
      return `log ${node.level}`;
  }
}

class Writer {
  readonly #lines: string[] = [];

  text(): string {
    return this.#lines.length === 0 ? "" : `${this.#lines.join("\n")}\n`;
  }

  blank(): void {
    if (this.#lines.length > 0) this.#lines.push("");
  }

  comments(
    comments: readonly Comment[],
    indent: number,
    blanks: boolean,
  ): void {
    comments.forEach((comment, index) => {
      if (blanks && index > 0 && comment.blankBefore) this.blank();
      this.#lines.push(`${" ".repeat(indent)}${comment.text}`);
    });
  }

  // One line-shaped thing with the comments it owns.
  line(doc: Doc, trivia: Trivia, indent: number, blanks = false): void {
    this.comments(trivia.leading, indent, blanks);
    if (blanks && trivia.leading.length > 0 && trivia.blankBefore) this.blank();
    const pad = " ".repeat(indent);
    this.#lines.push(`${pad}${layout(doc, indent, indent, WIDTH)}`);
    this.#trail(trivia);
  }

  open(text: string, trivia: Trivia, indent: number, blanks = false): void {
    const { trailing: _, ...before } = trivia;
    this.line(text, before, indent, blanks);
  }

  close(dangling: readonly Comment[], trivia: Trivia, indent: number): void {
    this.comments(dangling, indent + INDENT, false);
    this.#lines.push(`${" ".repeat(indent)}}`);
    this.#trail(trivia);
  }

  #trail(trivia: Trivia): void {
    if (trivia.trailing === undefined) return;
    this.#lines.push(`${this.#lines.pop() ?? ""} ${trivia.trailing}`);
  }
}

// undefined when the text does not parse. What is wrong with it is in the
// report.
export function formatSource(
  file: SourceFile,
  report: Report,
): string | undefined {
  const parsed = parse(file, report);
  return report.errors > 0 ? undefined : formatPolicy(parsed.file);
}

export function formatPolicy(file: PolicyFile): string {
  const out = new Writer();
  let previous: Item | undefined;
  const isBlock = (item: Item): boolean =>
    item.kind === "rule" || item.kind === "test";
  for (const item of file.items) {
    const { leading, blankBefore } = item.trivia;
    const apart = leading[0]?.blankBefore ?? blankBefore;
    if (previous && (apart || isBlock(item) || isBlock(previous))) out.blank();
    writeItem(out, item);
    previous = item;
  }
  if (file.dangling[0]?.blankBefore || (previous && isBlock(previous))) {
    if (file.dangling.length > 0) out.blank();
  }
  out.comments(file.dangling, 0, true);
  return out.text();
}

function writeItem(out: Writer, item: Item): void {
  switch (item.kind) {
    case "policy":
      out.line(`policy ${stringText(item.name)}`, item.trivia, 0, true);
      return;
    case "include":
      out.line(`include ${stringText(item.path)}`, item.trivia, 0, true);
      return;
    case "let":
      out.line(
        [`let ${item.name} = `, exprDoc(item.value, LEVEL.or)],
        item.trivia,
        0,
        true,
      );
      return;
    case "default":
      out.line(
        `default ${item.effect}${item.reason ? ` ${stringText(item.reason)}` : ""}`,
        item.trivia,
        0,
        true,
      );
      return;
    case "rule": {
      out.open(`rule ${item.name} {`, item.trivia, 0, true);
      if (item.when) {
        out.line(
          ["when ", exprDoc(item.when.condition, LEVEL.or)],
          item.when.trivia,
          INDENT,
        );
      }
      const { effect, reason, trivia } = item.effect;
      out.line(
        `${effect}${reason ? ` ${stringText(reason)}` : ""}`,
        trivia,
        INDENT,
      );
      for (const node of item.obligations) {
        out.line(obligationDoc(node), node.trivia, INDENT);
      }
      out.close(item.dangling, item.trivia, 0);
      return;
    }
    case "test": {
      out.open(`test ${quote(item.name)} {`, item.trivia, 0, true);
      out.open("call {", item.call.trivia, INDENT);
      for (const field of item.call.fields) {
        out.line(fieldDoc(field.name, field.value), field.trivia, INDENT * 2);
      }
      out.close(item.call.dangling, item.call.trivia, INDENT);
      const { effect, by, trivia } = item.expect;
      out.line(`expect ${effect}${by ? ` by ${by.name}` : ""}`, trivia, INDENT);
      out.close(item.dangling, item.trivia, 0);
    }
  }
}
