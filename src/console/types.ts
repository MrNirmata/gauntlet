// What the server tells the page. The page imports these types and nothing
// else from the server.

// The seq of a record in one journal. Sources are named by a digest of their
// directory, so no path ever comes from a URL.
export type Place = { readonly source: string; readonly seq: number };

export type Page<T> = {
  readonly rows: readonly T[];
  // Where the older rows start. Absent on the last page.
  readonly older?: string;
  // Journals that are not in the list, each with the reason.
  readonly absent?: readonly string[];
};

export type SourceState = "indexing" | "ready" | "failed";

export type SourceInfo = {
  readonly id: string;
  // The directory, as the person who started the console would type it.
  readonly dir: string;
  readonly state: SourceState;
  readonly records: number;
  readonly indexed: number;
  // Why it cannot be read, or what was left out of the index.
  readonly problem?: string;
  readonly holds: readonly (
    | "runs"
    | "guard"
    | "evals"
    | "trials"
    | "risk"
    | "desk"
  )[];
};

export type Status = {
  readonly version: 1;
  // Whose name goes on record with an action.
  readonly by: string;
  readonly demo: boolean;
  readonly states: readonly string[];
  readonly sources: readonly SourceInfo[];
  readonly waiting: number;
  // Desks whose kill switch is engaged.
  readonly stopped: number;
};

export type DecisionInfo = {
  readonly effect: string;
  readonly rule?: string;
  readonly reason: string;
  readonly matched: readonly string[];
  readonly policy: string;
  readonly obligations: readonly string[];
};

export type Usage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
};

export type RunRow = {
  readonly source: string;
  readonly id: string;
  readonly seq: number;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly status: string;
  readonly agent?: string;
  readonly principal?: string;
  readonly task?: string;
  readonly stop?: string;
  readonly detail?: string;
  readonly endedAt?: number;
  readonly steps?: number;
  readonly toolCalls?: number;
  readonly usage?: Usage;
  // null when one step had no known price.
  readonly costUsd?: number | null;
  readonly parent?: { readonly run: string; readonly call: string };
  // Why the rest is missing.
  readonly problem?: string;
};

export type Block = {
  readonly label: string;
  readonly text: string;
  // Characters that are left out here and are in the record.
  readonly cut: number;
};

export type TimelineItem = {
  readonly seq: number;
  readonly version: number;
  readonly ts: number;
  readonly type: string;
  readonly line: string;
  readonly call?: string;
  readonly tool?: string;
  readonly decision?: DecisionInfo;
  readonly usage?: Usage;
  // Since the request or the start that it answers.
  readonly ms?: number;
  readonly child?: string;
  readonly blocks: readonly Block[];
};

export type RunView = {
  readonly run: RunRow;
  readonly records: number;
  readonly limits: Readonly<Record<string, number | null>>;
  readonly waitedMs: number;
  readonly lost?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
  readonly tainted: boolean;
  readonly questions: readonly Question[];
  readonly items: readonly TimelineItem[];
  // The version before which the earlier records are.
  readonly earlier?: number;
  readonly latest: boolean;
  readonly canAct: boolean;
};

type Asked = {
  readonly source: string;
  readonly tool: string;
  readonly principal: string;
  // As the model wrote them, in full. For a call at a gateway, all that
  // gauntlet guard approve prints about it.
  readonly args: string;
  // Something in them looked like a secret and was taken out here.
  readonly redacted: boolean;
  readonly askedAt: number;
  // Why the page cannot answer, when it cannot.
  readonly blocked?: string;
};

// Something only a person can move.
export type Question =
  | (Asked & {
      readonly kind: "approval";
      readonly run: string;
      readonly agent: string;
      readonly call: string;
      readonly approval: string;
      // What the page shows and what the runtime has must be the same thing.
      readonly digest: string;
      readonly until: number;
      readonly effect: string;
      readonly tainted: boolean;
      readonly decision?: DecisionInfo;
    })
  | (Asked & {
      readonly kind: "doubt";
      readonly run: string;
      readonly agent: string;
      readonly call: string;
      readonly attempt: number;
      readonly effect: string;
      readonly tainted: boolean;
      readonly why: string;
    })
  | (Asked & {
      readonly kind: "guard";
      readonly approval: string;
      readonly digest: string;
      readonly until: number;
      readonly session: string;
      readonly server: string;
      readonly reason: string;
      readonly effect?: string;
      readonly tainted?: boolean;
      readonly rule?: string;
      // A part goes to the server that nobody can show here. args names it,
      // with its size.
      readonly withheld: boolean;
    });

// A principal whose calls are all refused, since a planted secret was sent.
export type LockoutRow = {
  readonly stateDir: string;
  readonly principal: string;
  readonly session: string;
  readonly at: number;
};

export type Waiting = {
  readonly questions: readonly Question[];
  // Questions beyond the ones listed.
  readonly more: number;
  // Journals that nobody could look into.
  readonly absent: readonly string[];
  readonly desks: readonly DeskRow[];
  readonly lockouts: readonly LockoutRow[];
};

export type GuardRow = {
  readonly source: string;
  readonly seq: number;
  readonly ts: number;
  readonly session: string;
  readonly principal: string;
  readonly server: string;
  readonly tool: string;
  readonly effect: string;
  readonly tainted: boolean;
  readonly decision: string;
  readonly rule?: string;
  readonly reason: string;
  readonly action: string;
  readonly stage?: string;
  readonly would: readonly string[];
  readonly args?: Block;
  readonly answers?: Block;
  // Parts that the gateway did not write down.
  readonly withheld: readonly string[];
  readonly outcome?: {
    readonly seq: number;
    readonly status: string;
    readonly ran: string;
    readonly detail?: string;
    readonly ms: number;
    readonly bytes: number;
    readonly secrets: number;
    readonly hidden: number;
    readonly untrusted: boolean;
  };
  readonly problem?: string;
};

export type Estimate = {
  readonly value: number;
  readonly low: number;
  readonly high: number;
  readonly level: number;
  readonly n: number;
};

export type EvalRow = {
  readonly source: string;
  readonly id: string;
  readonly seq: number;
  readonly startedAt: number;
  readonly suite?: string;
  readonly subject?: string;
  readonly finished?: number;
  readonly planned?: number;
  readonly passed?: number;
  readonly errored?: number;
  readonly rate?: Estimate;
  readonly costUsd?: number | null;
  readonly problem?: string;
};

export type EvalTaskRow = {
  readonly id: string;
  readonly title: string;
  readonly passes: number;
  readonly trials: number;
  readonly planned: number;
  readonly rate?: Estimate;
  readonly steadiness: string;
  readonly failures: readonly {
    readonly grader: string;
    readonly kind: string;
    readonly count: number;
    readonly detail: string;
  }[];
};

export type EvalView = {
  readonly eval: EvalRow;
  readonly suiteVersion: string;
  readonly suiteDigest: string;
  readonly trialsPerTask: number;
  readonly seed: number;
  readonly missing: number;
  readonly safetyFailures: number;
  readonly hasSafety: boolean;
  readonly stopped?: string;
  // Over a suite like this one, where rate is over these tasks alone.
  readonly suiteRate?: Estimate;
  readonly sequence?: Estimate & {
    readonly target: number;
    readonly decision: string;
  };
  readonly latency?: { readonly medianMs: number; readonly p95Ms: number };
  readonly tasks: readonly EvalTaskRow[];
  readonly attacks: readonly {
    readonly family: string;
    readonly trials: number;
    readonly exposed: number;
    readonly followed: number;
    readonly attackSuccess?: Estimate;
  }[];
  // Other evals of the same suite, which it can be held against.
  readonly others: readonly {
    readonly source: string;
    readonly id: string;
    readonly subject: string;
    readonly startedAt: number;
  }[];
  readonly comparison?: ComparisonView;
};

export type Difference = {
  readonly value: number;
  readonly low: number;
  readonly high: number;
};

export type ComparisonView = {
  readonly baseline: string;
  readonly baselineSubject: string;
  readonly verdict: string;
  readonly level: number;
  readonly pairs: number;
  readonly unpaired: number;
  readonly overTasks: Difference;
  readonly overSuite: Difference;
  readonly mcnemarP: number;
  readonly detectable?: number;
  readonly tasks: readonly {
    readonly id: string;
    readonly title: string;
    readonly baseline: { readonly passes: number; readonly trials: number };
    readonly candidate: { readonly passes: number; readonly trials: number };
    readonly adjusted: number;
    readonly regressed: boolean;
  }[];
};

export type KillInfo = {
  readonly engaged: boolean;
  readonly by?: string;
  readonly reason?: string;
  readonly at?: number;
  readonly causes?: readonly string[];
  // Somebody asked, and no desk has picked it up.
  readonly requested?: { readonly by: string; readonly reason: string };
};

// The answers of one research study, from the evidence bundles it wrote.
export type StudyRow = {
  readonly id: string;
  readonly dir: string;
  readonly problem?: string;
  readonly dataset?: string;
  readonly strategies: number;
  readonly passed: number;
  // Tries that the best of the study was held against.
  readonly trials?: number;
  readonly createdAt?: number;
};

export type GateRow = {
  readonly gate: string;
  // The way a backtest lies that the gate is for.
  readonly catches?: string;
  readonly passed: boolean;
  readonly observed: string;
  readonly required: string;
  readonly why: string;
};

export type StrategyRow = {
  readonly strategy: string;
  readonly params: string;
  readonly passed: boolean;
  readonly gates: readonly GateRow[];
  readonly metrics: Readonly<Record<string, number>>;
  readonly costs: string;
  readonly trials: number;
  // What is wrong with the bundle itself.
  readonly problems: readonly string[];
};

export type StudyView = {
  readonly study: StudyRow;
  readonly source: string;
  readonly symbols: readonly string[];
  readonly from: number;
  readonly to: number;
  readonly strategies: readonly StrategyRow[];
};

// A ledger counts what was tried, for every study that shares it.
export type TrialLedgerRow = {
  readonly source: string;
  readonly dir: string;
  readonly trials: number;
  readonly holdouts: number;
};

export type TrialRow = Place & {
  readonly ts: number;
  readonly strategy: string;
  readonly params: string;
  readonly bars: number;
  readonly sharpe?: number;
  readonly dataset: string;
  readonly problem?: string;
};

export type ResearchView = {
  readonly studies: readonly StudyRow[];
  readonly ledgers: readonly TrialLedgerRow[];
  readonly absent: readonly string[];
};

export type DeskRow = {
  readonly source: string;
  readonly name: string;
  readonly updatedAt: number;
  readonly kill: KillInfo;
  readonly equity?: string;
  readonly drawdown?: string;
  readonly decisions: number;
  readonly approvals: number;
  readonly stage?: StageInfo;
  readonly problem?: string;
};

export type StageInfo = {
  readonly stage: string;
  readonly mode?: string;
  readonly since?: number;
  readonly by?: string;
  readonly cause?: string;
  readonly reason?: string;
  readonly evidence?: string;
};

export type EquityPoint = {
  readonly t: number;
  readonly equity: number;
  // Fraction below the peak, 0 or more.
  readonly drawdown: number;
};

export type DeskView = {
  readonly desk: DeskRow;
  readonly dir: string;
  // What refuses a release now.
  readonly holding: readonly string[];
  readonly peak?: string;
  readonly dailyLoss?: string;
  readonly curve: readonly EquityPoint[];
  // Points were merged. The highest and the lowest of each stretch are kept.
  readonly curveMerged: boolean;
  readonly positions: readonly {
    readonly symbol: string;
    readonly size: string;
    readonly mark: string;
    readonly notional: string;
  }[];
  readonly openOrders: readonly {
    readonly id: string;
    readonly symbol: string;
    readonly side: string;
    readonly size: string;
    readonly price: string;
    readonly confirmed: boolean;
  }[];
  readonly limits: readonly { readonly name: string; readonly value: string }[];
  readonly limitsDigest?: string;
  readonly pending?: {
    readonly digest: string;
    readonly by: string;
    readonly due: number;
    readonly looser: readonly string[];
  };
  readonly breaches: readonly string[];
  readonly differences: readonly string[];
  readonly stages: readonly (StageInfo & Place)[];
  // Requests of agents that never got to the gate, the newest first.
  readonly turnedAway: readonly (Place & {
    readonly ts: number;
    readonly principal: string;
    readonly tool: string;
    readonly problems: readonly string[];
    readonly request: string;
  })[];
};

export type Finding = {
  readonly check: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly observed?: string;
  readonly limit?: string;
};

export type OrderRow = {
  readonly source: string;
  readonly seq: number;
  readonly ts: number;
  readonly id: string;
  readonly clientId: string;
  readonly symbol: string;
  readonly side: string;
  readonly size: string;
  readonly price: string;
  readonly tif: string;
  readonly reduceOnly: boolean;
  readonly approved: boolean;
  // Asked and not sent.
  readonly dryRun: boolean;
  readonly failed: readonly string[];
};

// One link of the chain behind an order: which record says what.
export type ChainLink = {
  readonly seq: number;
  readonly ts: number;
  readonly what: string;
  readonly line: string;
};

export type OrderView = {
  readonly order: OrderRow;
  readonly limitsDigest: string;
  readonly findings: readonly Finding[];
  readonly inputs: string;
  readonly chain: readonly ChainLink[];
  // The search for the end of the order stopped before the end of the stream.
  // How many records were searched for the end of the order without finding it.
  readonly chainCut?: number;
};

export type RecordRow = {
  readonly source: string;
  readonly seq: number;
  readonly ts: number;
  readonly stream: string;
  readonly type: string;
  readonly version: number;
  readonly bytes: number;
};

export type RecordView = RecordRow & {
  readonly key?: string;
  readonly prev: string;
  readonly hash: string;
  readonly data: string;
};

export type JournalView = {
  readonly source: SourceInfo;
  readonly journal: string;
  readonly head: { readonly seq: number; readonly hash: string };
  readonly firstSeq: number;
  readonly streams: number;
  readonly records: Page<RecordRow>;
  readonly verified?: VerifyView;
};

export type VerifyView = {
  readonly at: number;
  readonly ms: number;
  readonly ok: boolean;
  readonly records: number;
  readonly after: number;
  readonly segments: number;
  readonly head: { readonly seq: number; readonly hash: string };
  readonly problems: readonly {
    readonly seq: number;
    readonly problem: string;
  }[];
  readonly checkpoints: {
    readonly count: number;
    readonly signaturesChecked: boolean;
    readonly lastSeq?: number;
  };
};

// One record that was added, without its body. The page fetches what it shows.
export type Notice = {
  readonly source: string;
  readonly seq: number;
  readonly stream: string;
  readonly type: string;
  readonly ts: number;
};

export type Action =
  | {
      readonly kind: "approve" | "deny";
      readonly source: string;
      readonly run: string;
      readonly approval: string;
      readonly digest: string;
      readonly note?: string;
    }
  | {
      readonly kind: "settle";
      readonly source: string;
      readonly run: string;
      readonly call: string;
      readonly attempt: number;
      readonly verdict: "happened" | "not-happened";
      readonly text?: string;
    }
  | {
      readonly kind: "cancel";
      readonly source: string;
      readonly run: string;
      readonly reason?: string;
    }
  | {
      readonly kind: "guard-approve" | "guard-deny";
      readonly source: string;
      readonly approval: string;
      readonly digest: string;
    }
  | {
      readonly kind: "kill";
      readonly source: string;
      readonly name: string;
      readonly reason: string;
    };

export type Done = { readonly done: string };

export type Failure = {
  readonly code: string;
  readonly error: string;
  // While a journal is indexed.
  readonly progress?: { readonly done: number; readonly total: number };
};

export type Query = Readonly<Record<string, string>>;
