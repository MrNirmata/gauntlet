import { canonicalJson, type Json } from "../base/json.ts";
import type { Journal } from "../journal/types.ts";
import { evaluate } from "./checks.ts";
import { configDigest, type RiskConfig } from "./config.ts";
import { decodeEvent, type RiskEvent, toText } from "./events.ts";
import { panelDigest, type ReturnPanel } from "./returns.ts";
import { RiskModel } from "./var.ts";

export type ReplayDifference = {
  readonly seq: number;
  // Of the decision, or the digest that does not fit.
  readonly id: string;
  readonly what: string;
  readonly recorded: string;
  readonly recomputed: string;
};

export type ReplayReport = {
  readonly decisions: number;
  readonly approved: number;
  // How many there are. The list has the first ones.
  readonly differing: number;
  readonly differences: readonly ReplayDifference[];
};

const MAX_LISTED = 1000;

// Takes each recorded decision again with the inputs, the limits, and the
// history that were recorded, and compares every finding. The limits and the
// history come from their own records and not from the decision, and so does
// the state of the kill switch. A record of a decision that nothing backs is
// a difference as well.
export async function replayDecisions(
  journal: Journal,
  stream = "risk:main",
): Promise<ReplayReport> {
  let decisions = 0;
  let approved = 0;
  let differing = 0;
  const differences: ReplayDifference[] = [];
  let config: RiskConfig | undefined;
  let digest = "none";
  let killed: string | undefined;
  let history: { readonly digest: string; readonly model: Models } | undefined;

  for await (const record of journal.read({ stream })) {
    const event = decodeEvent(record);
    const compare = (
      id: string,
      what: string,
      recorded: Json | undefined,
      recomputed: Json | undefined,
    ): void => {
      const [was, is] = [recorded, recomputed].map((value) =>
        value === undefined ? "nothing" : canonicalJson(value),
      ) as [string, string];
      if (was === is) return;
      differing += 1;
      if (differences.length >= MAX_LISTED) return;
      const { seq } = record;
      differences.push({ seq, id, what, recorded: was, recomputed: is });
    };
    if (event.type === "limits-active") {
      ({ config, digest } = event);
      compare(digest, "digest of the limits", digest, configDigest(config));
    } else if (event.type === "history") {
      const { panel } = event;
      history = { digest: event.digest, model: new Models(panel) };
      compare(
        event.digest,
        "digest of the history",
        event.digest,
        panelDigest(panel),
      );
    } else if (event.type === "kill") {
      killed ??= event.reason;
    } else if (event.type === "release") {
      killed = undefined;
    } else if (event.type === "decision") {
      decisions += 1;
      if (event.approved) approved += 1;
      const { id, inputs } = event;
      compare(id, "limits in force", event.limitsDigest, digest);
      compare(id, "history in use", inputs.history, history?.digest);
      compare(id, "kill switch", inputs.killed, killed);
      if (config === undefined) continue;
      const again = evaluate(
        event.order,
        inputs,
        config,
        history?.model.at(config.settings.ewmaDecay),
      );
      compare(id, "approved", event.approved, again.approved);
      compareFindings(id, event, again.findings, compare);
    }
  }
  return { decisions, approved, differing, differences };
}

function compareFindings(
  id: string,
  event: Extract<RiskEvent, { type: "decision" }>,
  recomputed: Extract<RiskEvent, { type: "decision" }>["findings"],
  compare: (id: string, what: string, a?: Json, b?: Json) => void,
): void {
  const count = Math.max(event.findings.length, recomputed.length);
  for (let index = 0; index < count; index += 1) {
    const was = event.findings[index];
    const is = recomputed[index];
    compare(id, (was ?? is)?.check ?? "", was && toText(was), is && toText(is));
  }
}

// The model of one history. Its covariances take long, and the decay hardly
// ever changes.
class Models {
  readonly #panel: ReturnPanel;
  #model: RiskModel | undefined;
  #decay = 0;

  constructor(panel: ReturnPanel) {
    this.#panel = panel;
  }

  at(decay: number): RiskModel {
    if (this.#model === undefined || decay !== this.#decay) {
      this.#model = new RiskModel(this.#panel, decay);
      this.#decay = decay;
    }
    return this.#model;
  }
}
