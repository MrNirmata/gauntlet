import type { Clock } from "../base/clock.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { digest } from "../base/json.ts";
import type { Journal } from "../journal/index.ts";
import { YEAR_MS } from "../market/index.ts";
import { type EvidenceBundle, readBundle } from "../research/index.ts";
import { subjectOf } from "./config.ts";
import {
  type DeskEvent,
  deskStream,
  encodeDeskEvent,
  type StageCause,
} from "./events.ts";
import { type DeskState, readDeskState } from "./state.ts";
import {
  type DeskConfig,
  type Expectation,
  type Problem,
  STAGES,
  type Stage,
} from "./types.ts";

type StageEvent = Extract<DeskEvent, { readonly type: "stage" }>;

const MAX_PERSON = 80;
const MAX_REASON = 500;
// What the software here signs with.
const NOT_PEOPLE = ["desk", "risk", "agent", "strategy", "system", "nobody"];

function plain(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll(/[\s._-]+/g, "");
}

// A name is a claim and not a proof. What can be checked is that there is one
// and that it is not the desk's own.
export function requireDeskPerson(name: string, config: DeskConfig): string {
  if (
    name.length > MAX_PERSON ||
    !/^[\p{L}\p{N}][\p{L}\p{N} ._@+-]*$/u.test(name)
  ) {
    throw new GauntletError(
      "invalid-argument",
      `this needs the name of a person, 1 to ${MAX_PERSON} letters, digits, spaces, or ._@+-`,
    );
  }
  const own = [...NOT_PEOPLE, config.name, config.strategy.name].map(plain);
  if (own.includes(plain(name))) {
    throw new GauntletError("denied", `${name} is not a person`);
  }
  return name;
}

export function requireReason(reason: string): string {
  const text = reason.trim();
  if (text.length > 0 && text.length <= MAX_REASON) return text;
  throw new GauntletError(
    "invalid-argument",
    `a change of stage needs a reason of 1 to ${MAX_REASON} characters`,
  );
}

export function datasetDigestOf(
  bundle: Pick<EvidenceBundle, "dataset">,
): string {
  return digest(bundle.dataset.files);
}

type Evidence = {
  readonly problems: readonly Problem[];
  readonly bundle?: EvidenceBundle;
};

// Everything that is wrong with the evidence for this strategy, now. The
// digest is worked out from what the bundle says. That it says the truth is
// for `gauntlet research verify`, which runs the study again.
export function checkEvidence(
  value: unknown,
  config: DeskConfig,
  now: number,
): Evidence {
  let bundle: EvidenceBundle;
  try {
    bundle = readBundle(value);
  } catch (error) {
    return {
      // A message over several lines is one line here.
      problems: [
        {
          check: "evidence",
          detail: messageOf(error).replace(/\n\s*/g, " "),
        },
      ],
    };
  }
  const problems: Problem[] = [];
  const say = (
    check: string,
    detail: string,
    observed?: string,
    limit?: string,
  ): void => {
    problems.push({
      check,
      detail,
      ...(observed === undefined ? {} : { observed }),
      ...(limit === undefined ? {} : { limit }),
    });
  };
  const { digest: claimed, ...body } = bundle;
  const found = digest(body);
  if (found !== claimed) {
    say("digest", "the bundle is not the one that was sealed", found, claimed);
  }
  const failed = bundle.gates.filter((gate) => !gate.passed);
  if (!bundle.passed || failed.length > 0) {
    const names = failed.map((gate) => gate.gate).join(", ");
    say("passed", `the study did not pass${names ? `: ${names}` : ""}`);
  }
  const { strategy, dataset } = config;
  if (bundle.strategy !== strategy.name) {
    say(
      "strategy",
      "the evidence is for another strategy",
      bundle.strategy,
      strategy.name,
    );
  }
  if (digest(bundle.params) !== digest(strategy.params)) {
    say(
      "parameters",
      "the evidence is for other parameters",
      JSON.stringify(bundle.params),
      JSON.stringify(strategy.params),
    );
  }
  const data = datasetDigestOf(bundle);
  if (data !== dataset) {
    say("dataset", "the evidence is from other data", data, dataset);
  }
  const age = now - bundle.createdAt;
  const { maxEvidenceAgeMs } = config.promotion;
  if (!(age >= 0 && age <= maxEvidenceAgeMs)) {
    say(
      "age",
      age < 0 ? "the evidence is from the future" : "the evidence is too old",
      String(age),
      String(maxEvidenceAgeMs),
    );
  }
  if (!Number.isFinite(bundle.metrics.returnPerYear)) {
    say("metrics", "the evidence has no returnPerYear to compare with");
  }
  return { problems, bundle };
}

export function expectationOf(bundle: EvidenceBundle): Expectation {
  const yearly = bundle.metrics.returnPerYear ?? Number.NaN;
  return {
    costs: bundle.costs,
    returnPerBar: (yearly * bundle.dataset.intervalMs) / YEAR_MS,
  };
}

// What shadow has to show before anything is sent.
export function checkShadow(
  state: DeskState,
  config: DeskConfig,
  now: number,
): readonly Problem[] {
  const { minShadowMs, minShadowBars, maxDivergence } = config.promotion;
  const problems: Problem[] = [];
  const time = now - state.since;
  if (!(time >= minShadowMs)) {
    problems.push({
      check: "shadow-time",
      detail: "not long enough in shadow, in ms",
      observed: String(time),
      limit: String(minShadowMs),
    });
  }
  const bars = state.drift?.bars ?? 0;
  if (bars < minShadowBars) {
    problems.push({
      check: "shadow-bars",
      detail: "too few bars with an outcome in shadow",
      observed: String(bars),
      limit: String(minShadowBars),
    });
  }
  const divergence = state.drift?.divergence;
  if (divergence === undefined || divergence > maxDivergence) {
    problems.push({
      check: "divergence",
      detail: "mean distance between observed and expected return of a bar",
      observed: divergence === undefined ? "none" : String(divergence),
      limit: String(maxDivergence),
    });
  }
  return problems;
}

export type StageChange = {
  readonly from: Stage;
  readonly to: Stage;
  readonly changed: boolean;
  readonly problems: readonly Problem[];
};

export type StageRequest = {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly config: DeskConfig;
  readonly by: string;
  readonly reason: string;
};

// One stage up, and never past what the evidence covers. A request that is
// turned down is in the journal too, with all that was wrong with it.
export async function promote(
  request: StageRequest & { readonly evidence: unknown },
): Promise<StageChange> {
  const { journal, clock, config } = request;
  const by = requireDeskPerson(request.by, config);
  const reason = requireReason(request.reason);
  const stream = deskStream(config.name);
  const version = journal.version(stream);
  const state = await readDeskState(journal, stream, config);
  const now = clock.now();
  const subject = subjectOf(config);
  // A stage that was given to something else is no stage of this.
  const holds = state.subject === undefined || state.subject === subject;
  const from = holds ? state.stage : "research";
  const to = STAGES[STAGES.indexOf(from) + 1];
  if (to === undefined) {
    throw new GauntletError("denied", "there is nothing above paper");
  }
  const { problems: found, bundle } = checkEvidence(
    request.evidence,
    config,
    now,
  );
  const problems = [...found];
  if (state.mode === "replay") {
    problems.push({
      check: "replay",
      detail: "the stream is of a replay, and what happened in it is no proof",
    });
  }
  if (to === "paper") problems.push(...checkShadow(state, config, now));
  if (problems.length > 0 || bundle === undefined) {
    const refused: DeskEvent = {
      type: "promotion-refused",
      t: now,
      to,
      by,
      problems,
    };
    await journal.append([encodeDeskEvent(stream, refused)], {
      expectedVersion: version,
    });
    return { from, to, changed: false, problems };
  }
  const event: StageEvent = {
    type: "stage",
    t: now,
    from,
    to,
    cause: "person",
    by,
    reason,
    subject,
    evidence: { id: bundle.id, digest: bundle.digest },
    expectation: expectationOf(bundle),
  };
  // Somebody else who moved it in the meantime makes this a conflict.
  await journal.append([encodeDeskEvent(stream, event)], {
    expectedVersion: version,
  });
  return { from, to, changed: true, problems: [] };
}

// Down needs a person and a reason, and no evidence.
export async function demote(
  request: StageRequest & { readonly to: Stage },
): Promise<StageChange> {
  const { journal, clock, config, to } = request;
  const by = requireDeskPerson(request.by, config);
  const reason = requireReason(request.reason);
  const stream = deskStream(config.name);
  const version = journal.version(stream);
  const state = await readDeskState(journal, stream, config);
  if (STAGES.indexOf(to) >= STAGES.indexOf(state.stage)) {
    throw new GauntletError(
      "invalid-argument",
      `the desk is at ${state.stage}, and ${to} is not below it`,
    );
  }
  const event = stageDown(state, to, {
    t: clock.now(),
    cause: "person",
    by,
    reason,
  });
  await journal.append([encodeDeskEvent(stream, event)], {
    expectedVersion: version,
  });
  return { from: state.stage, to, changed: true, problems: [] };
}

export function stageDown(
  state: DeskState,
  to: Stage,
  why: {
    readonly t: number;
    readonly cause: StageCause;
    readonly by: string;
    readonly reason: string;
  } & Partial<Pick<StageEvent, "statistic" | "killedAt" | "subject">>,
): StageEvent {
  return {
    type: "stage",
    from: state.stage,
    to,
    subject: state.subject ?? "",
    ...why,
  };
}
