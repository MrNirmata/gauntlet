export {
  type Backtest,
  backtest,
  DEFAULT_EXECUTION,
  type Execution,
  equityCurve,
  scaleCosts,
} from "./backtest.ts";
export {
  type Calibration,
  calibrate,
  driftScenario,
  momentumScenario,
  noiseScenario,
  SCENARIOS,
  type Scenario,
} from "./calibration.ts";
export { type SelectionPaths, selectionPaths } from "./crossval.ts";
export { type Grid, type GridSymbol, gridOf, knownAt } from "./data.ts";
export {
  type DecideOptions,
  decideTargets,
  type StrategySource,
  type TargetTable,
} from "./decide.ts";
export * from "./features.ts";
export {
  loadStudyData,
  openStudy,
  readBundles,
  type StudyFolder,
  writeResults,
} from "./folder.ts";
export {
  compareForecasts,
  type ForecastOptions,
  type ForecastRow,
} from "./forecasts.ts";
export {
  type Candidate,
  DEFAULT_GATES,
  GATES,
  type Gate,
  type GateConfig,
  judge,
} from "./gates.ts";
export {
  type BarrierLabels,
  horizonLabels,
  type Labels,
  type TripleBarrierOptions,
  tripleBarrierLabels,
  uniquenessWeights,
} from "./labels.ts";
export {
  featureLeakage,
  type Leak,
  type LeakageReport,
  labelLeakage,
  strategyLeakage,
} from "./leakage.ts";
export { catchMistake, type Mistake, mistakes } from "./mistakes.ts";
export { BoostedTrees, type BoostingOptions } from "./models/boosting.ts";
export { GaussianHmm, type HmmOptions } from "./models/hmm.ts";
export { KalmanFilter, type KalmanStep } from "./models/kalman.ts";
export {
  type ElasticNetOptions,
  fitElasticNet,
  fitRidge,
  LinearModel,
  type Sample,
} from "./models/linear.ts";
export {
  IsotonicCalibration,
  LogisticModel,
  PlattCalibration,
} from "./models/logistic.ts";
export {
  againstNaive,
  type BenchmarkResult,
  qlike,
  type SavedModel,
} from "./models/model.ts";
export {
  EwmaVariance,
  GarchVariance,
  type HarOptions,
  HarVariance,
  type VarianceModel,
} from "./models/volatility.ts";
export {
  comparable,
  compareEngines,
  type Reconciliation,
  replayThroughVenue,
} from "./reconcile.ts";
export { reportMarkdown } from "./report.ts";
export { parseSpec, readSpec, type StudySpec, specDigest } from "./spec.ts";
export {
  combinatorialPurged,
  type Fold,
  purgedKFold,
  walkForward,
} from "./splits.ts";
export { findStrategy, STRATEGIES } from "./strategies.ts";
export {
  runStudy,
  type StudyOptions,
  type StudyResult,
  studyLeakage,
} from "./study.ts";
export {
  type HoldoutLook,
  recordedLedger,
  type Trial,
  type TrialLedger,
  trialLedger,
} from "./trials.ts";
export type * from "./types.ts";
export type { Universe } from "./universe.ts";
export {
  type BundleCheck,
  readBundle,
  verifyBundle,
  verifyBundles,
} from "./verify.ts";
export { GridView } from "./view.ts";
