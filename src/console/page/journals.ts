import type {
  JournalView,
  Page,
  RecordRow,
  RecordView,
  SourceInfo,
  VerifyView,
} from "../types.ts";
import {
  button,
  count,
  empty,
  facts,
  lasting,
  mono,
  note,
  outcome,
  pager,
  state,
  table,
  time,
  word,
} from "./format.ts";
import { link, type Params, type Ui, type View } from "./router.ts";
import { type Child, type Element, h, type Loose } from "./tree.ts";

function sourceState(info: SourceInfo): Element {
  if (info.state === "failed") return state("bad", "cannot be read");
  return info.state === "ready"
    ? state("good", "ready")
    : state("busy", `${count(info.indexed)} of ${count(info.records)} indexed`);
}

function journalsPage(rows: readonly SourceInfo[]): readonly Child[] {
  return [
    h("h1", {}, "Journals"),
    rows.length === 0
      ? empty(
          "There is no journal in the directories that this console looks at.",
          'gauntlet agent run agent.json "<task>"\ngauntlet console --state <directory>',
        )
      : table(
          "Journals",
          [
            { head: "Directory" },
            { head: "State" },
            { head: "Holds" },
            { head: "Records", number: true },
          ],
          rows.map((row) => ({
            key: row.id,
            cells: [
              h(
                "a",
                { href: link("/journal", { source: row.id }) },
                mono(row.dir),
              ),
              sourceState(row),
              row.holds.join(", "),
              count(row.records),
            ],
            more:
              row.problem === undefined
                ? undefined
                : note(
                    "bad",
                    row.problem,
                    ". Look closer with ",
                    mono(`gauntlet journal verify ${word(row.dir, "journal")}`),
                  ),
          })),
        ),
  ];
}

export const journals: View = {
  menu: "/journals",
  title: () => "Journals",
  async load(client) {
    const { rows } = await client.read<Page<SourceInfo>>("journals");
    return () => journalsPage(rows);
  },
  concerns: () => true,
};

function verified(view: VerifyView): Loose {
  const { ok, records, checkpoints, problems, after } = view;
  const missing =
    checkpoints.count === 0
      ? "There is no checkpoint. A chain that holds shows that nothing was changed in the middle. It does not show that nothing was cut off at the end, or that the whole was not written anew."
      : checkpoints.signaturesChecked
        ? undefined
        : "No public key was given, so nothing says who wrote the checkpoints. Start the console with --public-key.";
  return [
    note(
      ok ? "good" : "bad",
      ok
        ? state("good", "The chain holds")
        : state("bad", "It does not verify"),
      `, ${count(records)} records in ${lasting(view.ms)}, `,
      time(view.at),
    ),
    facts([
      ["Head then", `${view.head.seq}, ${view.head.hash}`],
      after > 0 ? ["Archived before", `record ${after + 1}`] : undefined,
      ["Segments", view.segments],
      [
        "Checkpoints",
        `${checkpoints.count}${checkpoints.lastSeq === undefined ? "" : `, the last at record ${checkpoints.lastSeq}`}${checkpoints.count > 0 ? `, signatures ${checkpoints.signaturesChecked ? "checked" : "not checked"}` : ""}`,
      ],
    ]),
    missing === undefined ? undefined : note("ask", missing),
    problems.length > 0
      ? table(
          "Problems",
          [{ head: "Record" }, { head: "Problem" }],
          problems.map((item, index) => ({
            key: String(index),
            cells: [item.seq, item.problem],
          })),
        )
      : undefined,
  ];
}

function recordTable({ rows, older }: Page<RecordRow>, params: Params): Loose {
  const { stream } = params;
  return [
    stream === undefined
      ? undefined
      : h(
          "p",
          {},
          "Only the stream ",
          mono(stream),
          ". ",
          h(
            "a",
            { href: link("/journal", { source: params.source }) },
            "Every stream",
          ),
        ),
    rows.length === 0
      ? h("p", { class: "soft" }, "No records.")
      : table(
          stream === undefined
            ? "Records, the newest first"
            : "Records of the stream, the oldest first",
          [
            { head: "Record" },
            { head: "Stream" },
            { head: "Type" },
            { head: "Version", number: true },
            { head: "Bytes", number: true },
            { head: "Time" },
          ],
          rows.map((row) => ({
            key: String(row.seq),
            cells: [
              h(
                "a",
                { href: link("/record", { source: row.source, seq: row.seq }) },
                row.seq,
              ),
              h(
                "a",
                {
                  href: link("/journal", {
                    source: row.source,
                    stream: row.stream,
                  }),
                },
                mono(row.stream),
              ),
              row.type,
              count(row.version),
              count(row.bytes),
              time(row.ts),
            ],
          })),
        ),
    pager(
      "/journal",
      params,
      older,
      stream === undefined ? ["Newest", "Older"] : ["First", "Next"],
    ),
  ];
}

function journalPage(
  data: JournalView,
  params: Params,
  ui: Ui,
): readonly Child[] {
  const { source, head, firstSeq } = data;
  const key = `verify ${source.id}`;
  const page: Loose = [
    h("h1", {}, "Journal ", mono(source.dir)),
    facts([
      ["Id", mono(data.journal)],
      ["Head", [`record ${count(head.seq)}, `, mono(head.hash)]],
      firstSeq > 1
        ? ["Starts at", `record ${firstSeq}. What came before is in an archive`]
        : undefined,
      ["Streams", count(data.streams)],
      ["Holds", source.holds.join(", ")],
    ]),
    h("h2", {}, "Verify"),
    h(
      "p",
      {},
      "Reads every record from the disk and holds each hash against the one before.",
    ),
    button("Verify now", () => ui.verify(key, source.id), {
      disabled: ui.outcome(key)?.state === "sending",
    }),
    // How it came out is below, with the numbers.
    ui.outcome(key)?.state === "done" ? undefined : outcome(ui, key),
    data.verified ? verified(data.verified) : undefined,
    h("h2", {}, "Records"),
    recordTable(data.records, params),
  ];
  return [h("div", { key: `journal ${source.id}` }, page)];
}

export const journal: View = {
  menu: "/journals",
  title: () => "Journal",
  async load(client, { source, stream, cursor }) {
    const data = await client.read<JournalView>("journal", {
      source,
      stream,
      cursor,
    });
    const params = {
      source: data.source.id,
      ...(stream === undefined ? {} : { stream }),
      ...(cursor === undefined ? {} : { cursor }),
    };
    return (ui) => journalPage(data, params, ui);
  },
  concerns: ({ source }, params) =>
    source === params.source && params.cursor === undefined,
};

function recordPage(data: RecordView): readonly Child[] {
  const { source, seq, stream } = data;
  return [
    h(
      "div",
      { key: `record ${source} ${seq}` },
      h("h1", {}, `Record ${seq}`),
      facts([
        ["Type", data.type],
        [
          "Stream",
          h("a", { href: link("/journal", { source, stream }) }, mono(stream)),
        ],
        ["Version in the stream", data.version],
        ["Time", time(data.ts)],
        data.key === undefined ? undefined : ["Key", mono(data.key)],
        ["Hash", mono(data.hash)],
        ["Hash before it", mono(data.prev)],
      ]),
      h("h2", {}, "Data"),
      h(
        "p",
        { class: "soft" },
        "What looks like a secret is taken out here. The hash is of the record as it is in the journal.",
      ),
      h(
        "pre",
        { tabindex: 0, role: "region", "aria-label": "Data" },
        data.data,
      ),
      h(
        "nav",
        { class: "pager", "aria-label": "Records" },
        seq > 1
          ? h(
              "a",
              { href: link("/record", { source, seq: seq - 1 }) },
              "Before",
            )
          : undefined,
        h("a", { href: link("/record", { source, seq: seq + 1 }) }, "After"),
      ),
    ),
  ];
}

export const record: View = {
  menu: "/journals",
  title: ({ seq }) => `Record ${seq ?? ""}`,
  async load(client, { source, seq }) {
    const data = await client.read<RecordView>("record", { source, seq });
    return () => recordPage(data);
  },
  concerns: () => false,
};
