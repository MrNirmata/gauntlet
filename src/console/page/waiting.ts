import type {
  Action,
  DeskRow,
  LockoutRow,
  Question,
  Waiting,
} from "../types.ts";
import {
  absentNote,
  button,
  decision,
  empty,
  facts,
  field,
  isBusy,
  mono,
  note,
  outcome,
  questionTitle,
  state,
  table,
  time,
  untilText,
} from "./format.ts";
import { link, type Ui, type View } from "./router.ts";
import { type Child, type Element, h, type Loose } from "./tree.ts";

// Everything a person reads before the button comes before the button: what
// runs, with all of its arguments, what it does, who asked for it, and why it
// was not allowed by itself.

const keyOf = (question: Question): string =>
  question.kind === "guard"
    ? `guard ${question.source} ${question.approval}`
    : question.kind === "approval"
      ? `approval ${question.source} ${question.approval}`
      : `doubt ${question.source} ${question.run} ${question.call} ${question.attempt}`;

const EFFECTS: Readonly<Record<string, string>> = {
  read: "read: it changes nothing",
  write: "write: it changes something",
  destructive: "destructive: it can lose something for good",
  spend: "spend: it costs money",
  unknown: "unknown: nobody said what it does",
};

const NOT_YET =
  "not on record yet. The gateway writes it down when it stops waiting for you";

const TAINTED =
  "Yes. Text that a third party could have written was read before this call. It may be what asked for it";

function callOf(question: Question): Loose {
  const isGuard = question.kind === "guard";
  const label = isGuard
    ? "The whole call, as gauntlet guard approve prints it"
    : "Arguments, in full";
  return [
    h("h3", {}, label),
    h(
      "pre",
      { class: "args", tabindex: 0, role: "region", "aria-label": label },
      question.args,
    ),
    isGuard && question.withheld
      ? note(
          "bad",
          "A part of this call is not shown. It is sent with the rest, so you cannot see all of what you approve. The lines that begin with hidden name each part and its size",
        )
      : undefined,
    question.redacted
      ? note(
          "bad",
          "Something in the call looked like a secret and is not shown. The call has it, so what you see is not all of what you approve",
        )
      : undefined,
  ];
}

export function questionCard(question: Question, ui: Ui): Element {
  const key = keyOf(question);
  const { kind, source } = question;
  const tainted = question.tainted;
  return h(
    "section",
    { class: "question", key, "aria-label": questionTitle(question) },
    h("h2", {}, questionTitle(question)),
    facts([
      ["Tool", mono(question.tool)],
      kind === "guard" ? ["Server", mono(question.server)] : undefined,
      kind === "guard"
        ? ["Session", mono(question.session)]
        : [
            "Run",
            [
              h(
                "a",
                { href: link("/run", { source, id: question.run }) },
                mono(question.run),
              ),
              `, call ${question.call}, agent ${question.agent}`,
            ],
          ],
      ["For", question.principal],
      [
        "Effect",
        question.effect === undefined
          ? NOT_YET
          : (EFFECTS[question.effect] ?? question.effect),
      ],
      [
        "After untrusted content",
        tainted === undefined
          ? "not recorded"
          : tainted
            ? state("ask", TAINTED)
            : "No",
      ],
      ["Asked", time(question.askedAt)],
      kind === "doubt"
        ? undefined
        : [
            "Expires",
            [time(question.until), `, ${untilText(question.until, ui.now)}`],
          ],
    ]),
    kind === "guard" && question.args === "" ? undefined : callOf(question),
    kind === "doubt"
      ? [
          h("h3", {}, "Why nobody knows"),
          h("p", {}, question.why),
          h(
            "p",
            {},
            `Attempt ${question.attempt} was started and no answer is on record. Look at the system that ${question.tool} works on, and then say what you found.`,
          ),
        ]
      : [
          h("h3", {}, "Why it waits"),
          kind === "guard"
            ? facts([
                [
                  "Rule",
                  question.rule === undefined ? NOT_YET : mono(question.rule),
                ],
                ["Reason", question.reason],
              ])
            : question.decision
              ? decision(question.decision)
              : h("p", {}, "No decision is on record."),
        ],
    question.blocked === undefined
      ? answers(question, key, ui)
      : note("bad", `It cannot be answered here: ${question.blocked}.`),
    outcome(ui, key),
  );
}

function answers(question: Question, key: string, ui: Ui): Loose {
  const disabled = isBusy(ui, key);
  const { source } = question;
  const what =
    question.kind === "guard"
      ? `${question.tool} on ${question.server}`
      : `${question.tool}, call ${question.call} of ${question.run}`;
  const send = (action: Action): void => ui.act(key, what, action);
  // What is in the field when the button is pressed, and not when it was
  // drawn.
  const written = (name: "note" | "text"): Record<string, string> => {
    const text = ui.draft(key).trim();
    return text === "" ? {} : { [name]: text };
  };
  if (question.kind === "doubt") {
    const { run, call, attempt } = question;
    const settle = (verdict: "happened" | "not-happened") => (): void =>
      send({
        kind: "settle",
        source,
        run,
        call,
        attempt,
        verdict,
        ...written("text"),
      });
    return [
      field(ui, key, "The result, if it happened. The model reads it"),
      h(
        "div",
        { class: "buttons" },
        button("It happened", settle("happened"), { disabled }),
        button("It did not happen, run it again", settle("not-happened"), {
          disabled,
        }),
      ),
    ];
  }
  if (question.kind === "guard") {
    const { approval, digest } = question;
    return h(
      "div",
      { class: "buttons" },
      button(
        "Approve this call",
        () => send({ kind: "guard-approve", source, approval, digest }),
        { disabled, class: "main" },
      ),
      button(
        "Deny",
        () => send({ kind: "guard-deny", source, approval, digest }),
        { disabled },
      ),
    );
  }
  const { run, approval, digest } = question;
  const answer = (kind: "approve" | "deny") => (): void =>
    send({ kind, source, run, approval, digest, ...written("note") });
  return [
    field(ui, key, "Note, if you want one. The model reads it when you deny"),
    h(
      "div",
      { class: "buttons" },
      button("Approve this call", answer("approve"), {
        disabled,
        class: "main",
      }),
      button("Deny", answer("deny"), { disabled }),
    ),
  ];
}

export function killNote(desk: DeskRow): Loose {
  const { kill, problem } = desk;
  return [
    kill.engaged
      ? note(
          "bad",
          state("bad", "Kill switch engaged"),
          ` by ${kill.by ?? "nobody"}: ${kill.reason ?? ""}`,
        )
      : undefined,
    kill.requested
      ? note(
          "ask",
          state("ask", "Kill switch requested"),
          ` by ${kill.requested.by}: ${kill.requested.reason}. No desk has picked the request up yet, so ${kill.engaged ? "it is still there" : "orders can still go out"}.`,
        )
      : undefined,
    problem === undefined
      ? undefined
      : note("bad", `The stream cannot be read on: ${problem}`),
  ];
}

// The name of a principal is text from outside, so it is not put into a line
// that somebody will paste into a shell.
export function lockedOut(rows: readonly LockoutRow[]): Element | undefined {
  if (rows.length === 0) return undefined;
  return h(
    "section",
    { class: "question", key: "locked out" },
    h("h2", {}, "Locked out"),
    note(
      "bad",
      state("bad", "Every call of these principals is refused"),
      ". A planted secret was in a call of theirs, so something read what it should not have. A restart does not change it.",
    ),
    table(
      "Locked out at a gateway, the newest first",
      [
        { head: "Principal" },
        { head: "Since" },
        { head: "By session" },
        { head: "State of the gateway" },
      ],
      rows.map(({ principal, session, at, stateDir }) => ({
        key: `${stateDir} ${principal} ${session}`,
        cells: [mono(principal), time(at), mono(session), mono(stateDir)],
      })),
    ),
    h(
      "p",
      {},
      "Find out how the secret got into the call. The console cannot lift a lockout. The command line can:",
    ),
    h("pre", {}, "gauntlet guard unlock <principal> --yes --state-dir <dir>"),
  );
}

function waitingPage(data: Waiting, ui: Ui): readonly Child[] {
  const { questions, desks, more, absent, lockouts } = data;
  const page: Loose = [
    h("h1", {}, "Waiting for you"),
    ...desks.map((desk) =>
      h(
        "section",
        { class: "question", key: `desk ${desk.source} ${desk.name}` },
        h(
          "h2",
          {},
          h(
            "a",
            { href: link("/desk", { source: desk.source, name: desk.name }) },
            `Desk ${desk.name}`,
          ),
        ),
        killNote(desk),
      ),
    ),
    lockedOut(lockouts),
    ...questions.map((question) => questionCard(question, ui)),
    ...(more > 0 ? [note("ask", `About ${more} more wait after these.`)] : []),
    ...(questions.length === 0
      ? [
          empty(
            "No call waits for an answer. A call comes here when the policy says ask, or when it was cut off and nobody knows whether it happened.",
            'gauntlet agent run agent.json "<task>"\ngauntlet console demo',
          ),
        ]
      : []),
    absentNote(absent),
  ];
  return [h("div", {}, page)];
}

export const waiting: View = {
  menu: "/",
  title: () => "Waiting for you",
  async load(client) {
    const data = await client.read<Waiting>("waiting");
    return (ui) => waitingPage(data, ui);
  },
  concerns: ({ stream }) => /^(?:run|approval|risk|guard):/.test(stream),
};
