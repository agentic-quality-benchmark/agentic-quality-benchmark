/**
 * AQB Harness - Agentic Quality Benchmark
 *
 * Evaluation harness for measuring QE agent effectiveness.
 */

export * from './types.js';
export { matchFindings } from './matcher.js';
export type { MatcherConfig } from './matcher.js';
export { computeMetrics, computeDomainMetrics, computeDifficultyMetrics } from './metrics.js';
export type { MetricsInput } from './metrics.js';
export { bootstrapMetricsCI } from './statistics.js';
export type { ConfidenceInterval, MetricsWithCI, PerSampleResult, BootstrapOptions } from './statistics.js';
export { generateScorecard, formatScorecardMarkdown, formatScorecardJSON, buildPerSampleResults } from './scorecard.js';
export type { EvaluationData } from './scorecard.js';
