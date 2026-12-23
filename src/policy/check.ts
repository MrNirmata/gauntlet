import { isGauntletError, messageOf } from "../base/errors.ts";
import { type Json, setOwn } from "../base/json.ts";
import type {
  CompareExpr,
  Data,
  Expr,
  ObligationNode,
  RuleItem,
  TestItem,
} from "./ast.ts";
import type { Matcher } from "./automaton.ts";
import { readCallContext, readTestField, TEST_FIELDS } from "./context.ts";
import type { Loaded, Placed } from "./load.ts";
import type { CleanPath } from "./paths.ts";
import {
  didYouMean,
  type Report,
  type SourceFile,
  type Span,
} from "./source.ts";
import type { CallContext, Effect } from "./types.ts";
import { constantOf, type Let, NO_SCOPE, Typing } from "./typing.ts";
import type { Type } from "./values.ts";

export type CheckedRule = {
  readonly item: RuleItem;
  readonly file: SourceFile;
};

export type CheckedTest = {
  readonly item: TestItem;
  readonly file: SourceFile;
  readonly call: CallContext;
};

export type Fallback = {
  readonly effect: Effect;
  readonly reason?: string;
  // Absent when the policy does not say, and the default is deny.
  readonly span?: Span;
};

// A policy in which every name is known and every operand has a type its
// operator takes.
export type Program = {
  readonly name: string;
  readonly entry: SourceFile;
  readonly lets: ReadonlyMap<string, Let>;
  readonly rules: readonly CheckedRule[];
  readonly fallback: Fallback;
  readonly tests: readonly CheckedTest[];
  readonly types: ReadonlyMap<Expr, Type>;
  // For each comparison with constant patterns or roots, what they compile to.
  readonly matchers: ReadonlyMap<CompareExpr, readonly Matcher[]>;
  readonly roots: ReadonlyMap<CompareExpr, readonly CleanPath[]>;
};

export function check(loaded: Loaded, report: Report): Program {
  return new Checker(loaded, report).run();
}

class Checker extends Typing {
  run(): Program {
    const { entry, items } = this.loaded;
    const rules = new Map<string, CheckedRule>();
    let name: string | undefined;
    let fallback: Fallback | undefined;
    for (const placed of items) {
      const { item, file } = placed;
      this.file = file;
      switch (item.kind) {
        case "policy":
          if (!this.#onlyInEntry(placed, "names the policy")) break;
          if (name !== undefined) {
            this.error(item.span, "duplicate", "the policy has two names");
          }
          name ??= item.name.value;
          break;
        case "default":
          if (!this.#onlyInEntry(placed, "sets the default")) break;
          if (fallback) {
            this.error(item.span, "duplicate", "the policy has two defaults");
          }
          fallback ??= {
            effect: item.effect,
            span: item.span,
            ...(item.reason ? { reason: item.reason.value } : {}),
          };
          break;
        case "let": {
          const type = this.type(item.value, NO_SCOPE);
          if (!this.freeName(item.name, item.nameSpan, NO_SCOPE)) break;
          this.lets.set(item.name, {
            index: this.lets.size,
            name: item.name,
            nameSpan: item.nameSpan,
            file,
            own: placed.own,
            value: item.value,
            type,
            constant: constantOf(item.value, this.lets),
            depth: this.depth(item.value),
          });
          break;
        }
        case "rule": {
          if (rules.has(item.name)) {
            this.error(
              item.nameSpan,
              "duplicate",
              `there are two rules named ${item.name}`,
              "a decision names its rule, so each name is used once",
            );
          }
          this.#rule(item);
          if (!rules.has(item.name)) rules.set(item.name, { item, file });
        }
      }
    }
    const names = new Set(rules.keys());
    const tests = items.flatMap(({ item, file, own }) => {
      // The tests of an included file are about that file on its own.
      if (item.kind !== "test" || !own) return [];
      this.file = file;
      return this.#test(item, names);
    });
    return {
      name: name ?? entry.id.replace(/^.*[/\\]/, "").replace(/\.policy$/, ""),
      entry,
      lets: this.lets,
      rules: [...rules.values()],
      fallback: fallback ?? { effect: "deny" },
      tests,
      types: this.types,
      matchers: this.matchers,
      roots: this.roots,
    };
  }

  // Tests kept in a file beside the policy, against its rules.
  tests(rules: ReadonlySet<string>): CheckedTest[] {
    return this.loaded.items.flatMap(({ item, file }) => {
      this.file = file;
      if (item.kind === "test") return this.#test(item, rules);
      this.error(
        item.span,
        "only-tests",
        `a test file holds tests, and this is a ${item.kind}`,
      );
      return [];
    });
  }

  #onlyInEntry({ item, own }: Placed, what: string): boolean {
    if (own) return true;
    this.error(
      item.span,
      "not-in-include",
      `only the file that includes the others ${what}`,
    );
    return false;
  }

  #rule(item: RuleItem): void {
    if (item.when) {
      const { condition } = item.when;
      this.want(condition, ["bool"], NO_SCOPE, "a condition");
      this.depth(condition);
    }
    for (const node of item.obligations) {
      this.#obligation(node);
      if (item.effect.effect === "deny" && node.kind !== "log") {
        this.error(
          node.span,
          "useless-obligation",
          `${node.kind} on a deny rule has nothing to act on`,
          "a denied call does not run",
        );
      }
    }
  }

  #obligation(node: ObligationNode): void {
    const positive = (value: number, span: Span, what: string): void => {
      if (value <= 0) {
        this.error(span, "bad-value", `${what} is more than zero`);
      }
    };
    switch (node.kind) {
      case "limit":
        positive(node.count.value, node.count.span, "a limit");
        positive(node.window.ms, node.window.span, "a window");
        if (!Number.isInteger(node.count.value)) {
          this.error(
            node.count.span,
            "bad-value",
            "a limit counts whole calls",
          );
        }
        return;
      case "budget":
        this.want(node.amount, ["number"], NO_SCOPE, "an amount");
        positive(node.max.value, node.max.span, "a budget");
        return;
      case "redact":
        for (const pattern of node.patterns) {
          this.pattern(pattern.value, pattern, "~", false);
        }
        return;
      case "max-result":
        positive(node.size.bytes, node.size.span, "a size");
        return;
      case "timeout":
        positive(node.after.ms, node.after.span, "a timeout");
    }
  }

  // Tests.

  #test(item: TestItem, rules: ReadonlySet<string>): CheckedTest[] {
    const { by } = item.expect;
    if (
      by &&
      by.name !== "default" &&
      !rules.has(by.name) &&
      !this.loaded.broken.has(by.name)
    ) {
      this.error(
        by.span,
        "unknown-name",
        `there is no rule ${by.name}`,
        this.report.full ? undefined : didYouMean(by.name, rules),
      );
    }
    const fields: Record<string, unknown> = {};
    let ok = true;
    const fail = (span: Span, message: string, hint?: string): void => {
      ok = false;
      this.error(span, "bad-call-field", message, hint);
    };
    for (const field of item.call.fields) {
      const key = TEST_FIELDS.get(field.name);
      if (key === undefined) {
        fail(
          field.span,
          `a call has no ${field.name}`,
          didYouMean(field.name, TEST_FIELDS.keys()) ??
            `its fields are ${[...TEST_FIELDS.keys()].join(", ")}`,
        );
        continue;
      }
      if (Object.hasOwn(fields, key)) {
        fail(field.span, `${field.name} is there twice`);
        continue;
      }
      try {
        fields[key] = readTestField(field.name, dataValue(field.value));
      } catch (error) {
        if (!isGauntletError(error)) throw error;
        fail(field.value.span, messageOf(error));
      }
    }
    if (!ok) return [];
    try {
      return [
        { item, file: this.file, call: readCallContext(fields, "the call") },
      ];
    } catch (error) {
      if (!isGauntletError(error)) throw error;
      fail(item.call.span, messageOf(error));
      return [];
    }
  }
}

export function checkTests(
  loaded: Loaded,
  rules: ReadonlySet<string>,
  report: Report,
): CheckedTest[] {
  return new Checker(loaded, report).tests(rules);
}

function dataValue(data: Data): Json {
  switch (data.kind) {
    case "string":
    case "number":
    case "bool":
      return data.value;
    case "null":
      return null;
    case "items":
      return data.items.map(dataValue);
    case "fields": {
      const record: Record<string, Json> = {};
      for (const { name, value } of data.fields) {
        setOwn(record, name, dataValue(value));
      }
      return record;
    }
  }
}
