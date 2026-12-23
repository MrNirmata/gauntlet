import { decoders as d, decode } from "../base/decode.ts";
import { digest } from "../base/json.ts";
import { runStudy, type StudyOptions } from "./study.ts";
import { claimedLedger, type TrialLedger } from "./trials.ts";
import type { EvidenceBundle } from "./types.ts";

const bundleDecoder = d.object({
  id: d.string({ min: 1 }),
  strategy: d.string({ min: 1 }),
  params: d.record(d.number()),
  dataset: d.object({
    name: d.string(),
    source: d.string(),
    symbols: d.array(d.string()),
    intervalMs: d.integer({ min: 1 }),
    from: d.integer(),
    to: d.integer(),
    rows: d.integer({ min: 0 }),
    files: d.record(d.string()),
    fetchedAt: d.optional(d.integer()),
  }),
  trials: d.integer({ min: 1 }),
  seed: d.integer({ min: 0 }),
  costs: d.object({
    takerFee: d.number(),
    makerFee: d.number(),
    halfSpread: d.number(),
    impact: d.number(),
    funding: d.boolean,
  }),
  metrics: d.record(d.number()),
  gates: d.array(
    d.object({
      gate: d.string({ min: 1 }),
      passed: d.boolean,
      observed: d.union(d.number(), d.string()),
      required: d.string(),
      why: d.string(),
    }),
    { min: 1 },
  ),
  passed: d.boolean,
  createdAt: d.integer(),
  digest: d.string(),
});

export function readBundle(value: unknown): EvidenceBundle {
  return decode(bundleDecoder, value);
}

export type BundleCheck = {
  readonly ok: boolean;
  readonly problems: readonly string[];
};

const MAX_PROBLEMS = 50;

// Runs the study again from the data and compares everything in its bundles.
// The number of trials and of holdout openings cannot come from the data.
// Without a ledger they are taken as the bundles give them, and with one they
// are checked too.
export async function verifyBundles(
  bundles: readonly EvidenceBundle[],
  options: Omit<StudyOptions, "ledger"> & { readonly ledger?: TrialLedger },
): Promise<BundleCheck[]> {
  const largest = (read: (bundle: EvidenceBundle) => number): number =>
    Math.max(1, ...bundles.map(read));
  const ledger =
    options.ledger ??
    claimedLedger({
      count: largest((bundle) => bundle.trials),
      opening: largest((bundle) => bundle.metrics.holdoutOpening ?? 0),
    });
  const study = await runStudy({ ...options, ledger });
  return bundles.map((bundle) => {
    const { digest: claimed, ...body } = bundle;
    const problems: string[] = [];
    if (digest(body) !== claimed) {
      problems.push("the bundle does not match its own digest");
    }
    const again = study.bundles.find(
      (item) => item.strategy === bundle.strategy,
    );
    if (again) compare("", bundle, again, problems);
    else problems.push(`the study has no strategy ${bundle.strategy}`);
    return {
      ok: problems.length === 0,
      problems: problems.slice(0, MAX_PROBLEMS),
    };
  });
}

export async function verifyBundle(
  bundle: EvidenceBundle,
  options: Parameters<typeof verifyBundles>[1],
): Promise<BundleCheck> {
  const [check] = await verifyBundles([bundle], options);
  return check as BundleCheck;
}

function compare(
  path: string,
  claimed: unknown,
  found: unknown,
  problems: string[],
): void {
  if (
    typeof claimed === "object" &&
    typeof found === "object" &&
    claimed !== null &&
    found !== null
  ) {
    const names = new Set([...Object.keys(claimed), ...Object.keys(found)]);
    for (const name of names) {
      if (path === "" && name === "digest") continue;
      compare(
        path === "" ? name : `${path}.${name}`,
        (claimed as Record<string, unknown>)[name],
        (found as Record<string, unknown>)[name],
        problems,
      );
    }
    return;
  }
  if (!Object.is(claimed, found)) {
    problems.push(
      `${path}: the bundle says ${JSON.stringify(claimed)} and the data says ${JSON.stringify(found)}`,
    );
  }
}
