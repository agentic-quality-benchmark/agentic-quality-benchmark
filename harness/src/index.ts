/**
 * AQB Harness - Agentic Quality Benchmark
 *
 * Evaluation harness for measuring QE agent effectiveness.
 */

export * from './types.js';
export { toAdapterSample, opaqueSampleId, presentedDomain } from './redact.js';
export { matchFindings, computeCategoryScore } from './matcher.js';
export {
  blindGuess,
  measureBlindHitRates,
  computeGuessNeutral,
  formatGuessNeutralLine,
} from './guess-score.js';
export type { GuessNeutralScore, BlindHitRate, GuessOptions, GuessStrategy } from './guess-score.js';
export { BlindGuessAdapter } from './adapters/blind-adapter.js';
export { DOMAIN_ISSUE_TYPES, issueTypesFor } from './issue-types.js';
export type { MatcherConfig } from './matcher.js';
export { CWE_TAXONOMY, CATEGORY_TO_CWE, resolveAliases, categoriesMatch } from './cwe-taxonomy.js';
export { normalizeCategory, categoryCompatibility } from './category-normalizer.js';
export { computeMetrics, computeDomainMetrics, computeDifficultyMetrics, computeLanguageMetrics, computeCostMetrics } from './metrics.js';
export type { MetricsInput, LanguageMetrics, CostMetrics } from './metrics.js';
export { bootstrapMetricsCI } from './statistics.js';
export type { ConfidenceInterval, MetricsWithCI, PerSampleResult, BootstrapOptions } from './statistics.js';
export { generateScorecard, formatScorecardMarkdown, formatScorecardJSON, buildPerSampleResults } from './scorecard.js';
export type { EvaluationData } from './scorecard.js';
export { runEvaluation } from './runner.js';
export { computeCoverage, formatCoverage } from './coverage.js';
export type { ScorecardCoverage, CoverageContext } from './coverage.js';
export { loadCorpusManifest } from './corpus/loader.js';
export type { CorpusManifest } from './corpus/loader.js';
export type { RunnerConfig, RunProgress, RunResult } from './runner.js';
export { RunnerEventEmitter } from './events.js';
export type {
  RunnerEvent,
  RunStartEvent,
  RunCompleteEvent,
  RunErrorEvent,
  SampleStartEvent,
  SampleCompleteEvent,
  SampleErrorEvent,
  MatchCompleteEvent,
  AdapterLifecycleEvent,
} from './events.js';
export { runPhase1, scoreExplanation } from './agentic/phase1.js';
export type { Phase1Config, Phase1Result } from './agentic/phase1.js';
export * from './leaderboard/index.js';
export * from './evals/index.js';
export { describeConditions, compareConditions, graderDigest, formatConditionsLine } from './conditions.js';
export type { RunConditions, ConditionsInput, ConditionsComparison } from './conditions.js';
