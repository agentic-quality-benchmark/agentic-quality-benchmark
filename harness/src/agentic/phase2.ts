/**
 * AQB Agentic Evaluation — Phase 2: Learning Transfer Measurement
 *
 * Phase 2 measures whether an agent improves after seeing examples.
 * It runs the agent through a warmup set, then tests on a separate set
 * to measure learning transfer.
 *
 * Per ADR-007: Agent uses memory from warmup phase. Evaluate against
 * a held-out test set. Compute delta_recall = warm - cold.
 * If delta_recall < 0, the agent degrades with memory.
 */

import { toAdapterSample } from '../redact.js';
import type {
  AQBToolAdapter,
  CorpusSample,
  Finding,
  LearningTransferResult,
  Scorecard,
  MatchedFinding,
  UnmatchedFinding,
  MissedIssue,
} from '../types.js';
import { matchFindings } from '../matcher.js';
import { generateScorecard } from '../scorecard.js';
import type { EvaluationData } from '../scorecard.js';
import { runPhase1 } from './phase1.js';
import type { Phase1Result, PerSampleScore } from './phase1.js';

// ─── Configuration ──────────────────────────────────────────────────────────

export interface Phase2Config {
  /** Adapter instance to evaluate */
  adapter: AQBToolAdapter;
  /** Corpus samples to evaluate against */
  samples: CorpusSample[];
  /** Number of warmup samples (default: 10) */
  warmupCount?: number;
  /** Whether to shuffle before splitting (default: true) */
  shuffle?: boolean;
  /** Seed for reproducible shuffle (default: 42) */
  seed?: number;
  /** Per-sample timeout in ms (default: 60000) */
  timeout?: number;
}

// ─── Result Types ───────────────────────────────────────────────────────────

export interface WarmStartResult {
  scorecard: Scorecard;
  per_sample_scores: PerSampleScore[];
}

export interface LearningCurvePoint {
  samples_seen: number;
  cumulative_f1: number;
  cumulative_recall: number;
}

export interface Phase2Result {
  /** Phase 1 on test set (no warmup) — the control */
  cold_start: Phase1Result;
  /** Phase 2 on test set (after warmup) — the treatment */
  warm_start: WarmStartResult;
  /** Computed learning transfer metrics */
  learning_transfer: LearningTransferResult;
  /** Learning curve tracking performance over time */
  learning_curve: LearningCurvePoint[];
}

// ─── Seeded PRNG ────────────────────────────────────────────────────────────

/**
 * Simple seeded PRNG using a linear congruential generator.
 * Produces deterministic shuffles for reproducible splits.
 */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    // Mulberry32
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Fisher-Yates shuffle with seeded PRNG.
 */
function seededShuffle<T>(arr: T[], seed: number): T[] {
  const result = [...arr];
  const rng = seededRandom(seed);
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// ─── Timeout Helper ─────────────────────────────────────────────────────────

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${ms}ms`));
    }, ms);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// ─── Per-sample Evaluation ──────────────────────────────────────────────────

interface SampleEvalResult {
  sample: CorpusSample;
  findings: Finding[];
  true_positives: MatchedFinding[];
  false_positives: UnmatchedFinding[];
  false_negatives: MissedIssue[];
  latency_ms: number;
}

function computePerSampleScore(result: SampleEvalResult): PerSampleScore {
  const tp = result.true_positives.length;
  const fp = result.false_positives.length;
  const fn = result.false_negatives.length;

  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  return {
    sample_id: result.sample.id,
    domain: result.sample.domain,
    difficulty: result.sample.difficulty,
    precision,
    recall,
    f1,
    latency_ms: result.latency_ms,
  };
}

// ─── Evaluate a set of samples ──────────────────────────────────────────────

async function evaluateSamples(
  adapter: AQBToolAdapter,
  samples: CorpusSample[],
  timeout: number,
): Promise<SampleEvalResult[]> {
  const results: SampleEvalResult[] = [];

  for (const sample of samples) {
    const start = Date.now();
    try {
      const findings = await withTimeout(adapter.analyze(toAdapterSample(sample)), timeout);
      const latency = Date.now() - start;
      const matchResult = matchFindings(findings, sample);

      results.push({
        sample,
        findings,
        true_positives: matchResult.true_positives,
        false_positives: matchResult.false_positives,
        false_negatives: matchResult.false_negatives,
        latency_ms: latency,
      });
    } catch {
      const latency = Date.now() - start;
      results.push({
        sample,
        findings: [],
        true_positives: [],
        false_positives: [],
        false_negatives: sample.ground_truth.issues.map((gt) => ({
          ground_truth: gt,
          sample_id: sample.id,
          domain: sample.domain,
        })),
        latency_ms: latency,
      });
    }
  }

  return results;
}

// ─── Build scorecard from eval results ──────────────────────────────────────

function buildScorecardFromResults(
  adapter: AQBToolAdapter,
  samples: CorpusSample[],
  results: SampleEvalResult[],
): Scorecard {
  const allTP: MatchedFinding[] = [];
  const allFP: UnmatchedFinding[] = [];
  const allFN: MissedIssue[] = [];
  let totalLatency = 0;

  for (const r of results) {
    allTP.push(...r.true_positives);
    allFP.push(...r.false_positives);
    allFN.push(...r.false_negatives);
    totalLatency += r.latency_ms;
  }

  const evalData: EvaluationData = {
    tool_name: adapter.name,
    tool_version: adapter.version,
    corpus_version: 'v0.1',
    true_positives: allTP,
    false_positives: allFP,
    false_negatives: allFN,
    samples,
    total_latency_ms: totalLatency,
    token_cost_usd: 0,
  };

  return generateScorecard(evalData);
}

// ─── Learning Curve ─────────────────────────────────────────────────────────

function buildLearningCurve(
  warmupResults: SampleEvalResult[],
  testResults: SampleEvalResult[],
): LearningCurvePoint[] {
  const allResults = [...warmupResults, ...testResults];
  const points: LearningCurvePoint[] = [];

  let cumulativeTP = 0;
  let cumulativeFP = 0;
  let cumulativeFN = 0;

  for (let i = 0; i < allResults.length; i++) {
    const r = allResults[i];
    cumulativeTP += r.true_positives.length;
    cumulativeFP += r.false_positives.length;
    cumulativeFN += r.false_negatives.length;

    const precision = cumulativeTP + cumulativeFP > 0
      ? cumulativeTP / (cumulativeTP + cumulativeFP)
      : 0;
    const recall = cumulativeTP + cumulativeFN > 0
      ? cumulativeTP / (cumulativeTP + cumulativeFN)
      : 0;
    const f1 = precision + recall > 0
      ? (2 * precision * recall) / (precision + recall)
      : 0;

    points.push({
      samples_seen: i + 1,
      cumulative_f1: f1,
      cumulative_recall: recall,
    });
  }

  return points;
}

// ─── Phase 2 Runner ─────────────────────────────────────────────────────────

/**
 * Run Phase 2 (Learning Transfer) agentic evaluation.
 *
 * 1. Split corpus into warmup and test sets (seeded shuffle)
 * 2. Cold start: Run Phase 1 on test set only (no warmup)
 * 3. Warmup: Feed warmup samples to the adapter sequentially
 * 4. Warm start: Evaluate the SAME test set after warmup
 * 5. Compute learning transfer metrics
 * 6. Build learning curve over warmup + test
 *
 * @param config - Phase 2 configuration
 * @returns Phase 2 results with cold/warm comparison and learning transfer
 */
export async function runPhase2(config: Phase2Config): Promise<Phase2Result> {
  const warmupCount = config.warmupCount ?? 10;
  const shouldShuffle = config.shuffle ?? true;
  const seed = config.seed ?? 42;
  const timeout = config.timeout ?? 60_000;

  // 1. Split corpus into warmup and test sets
  let ordered = [...config.samples];
  if (shouldShuffle) {
    ordered = seededShuffle(ordered, seed);
  }

  // Clamp warmupCount to available samples
  const actualWarmup = Math.min(warmupCount, ordered.length);
  const warmupSamples = ordered.slice(0, actualWarmup);
  const testSamples = ordered.slice(actualWarmup);

  // 2. Cold start baseline: Run Phase 1 on test set only (no warmup)
  const coldStart = await runPhase1({
    adapter: config.adapter,
    samples: testSamples,
    timeout,
  });

  // 3. Warmup phase: Feed warmup samples to the adapter sequentially
  //    The adapter processes them but we track results for learning curve
  const warmupResults = await evaluateSamples(config.adapter, warmupSamples, timeout);

  // 4. Warm start: Evaluate the SAME test set after warmup
  const warmTestResults = await evaluateSamples(config.adapter, testSamples, timeout);
  const warmPerSample = warmTestResults.map((r) => computePerSampleScore(r));
  const warmScorecard = buildScorecardFromResults(config.adapter, testSamples, warmTestResults);

  const warmStart: WarmStartResult = {
    scorecard: warmScorecard,
    per_sample_scores: warmPerSample,
  };

  // 5. Compute learning transfer
  const coldRecall = coldStart.scorecard.aggregate.recall;
  const warmRecall = warmScorecard.aggregate.recall;
  const deltaRecall = warmRecall - coldRecall;
  const learningTransferScore = deltaRecall / Math.max(coldRecall, 0.01);

  // Count findings
  const coldFindings = coldStart.per_sample_scores.reduce((sum, s) => {
    // Total findings = TP + FP, approximated from precision and tp
    // precision = tp / (tp + fp), recall = tp / (tp + fn)
    // With the scorecard we have aggregate findings count
    return sum;
  }, 0);

  // Use scorecard data for finding counts
  const coldTP = coldStart.scorecard.aggregate.recall > 0 ? 1 : 0;
  const warmTP = warmScorecard.aggregate.recall > 0 ? 1 : 0;

  // Count actual findings from eval results
  let coldFindingCount = 0;
  let warmFindingCount = 0;
  for (const s of coldStart.per_sample_scores) {
    // Approximate: precision = tp / (tp+fp), we know tp from recall
    // Just count from the scores: if f1 > 0, there was at least 1 finding
    coldFindingCount += s.precision > 0 ? Math.round(s.recall / s.precision * (s.precision > 0 ? 1 : 0)) : 0;
  }
  for (const r of warmTestResults) {
    warmFindingCount += r.findings.length;
  }

  // More accurate: count directly from warm test results for warm,
  // and reconstruct cold from phase1 results
  // For cold findings, we need to sum across samples.
  // Phase1Result has per_sample_scores but not raw finding counts.
  // We'll estimate from the scorecard's precision and recall.
  const aggCold = coldStart.scorecard.aggregate;
  const aggWarm = warmScorecard.aggregate;

  // TP = recall * (TP + FN); precision = TP / (TP + FP)
  // So total findings = TP + FP = TP / precision (when precision > 0)
  // And TP = recall * total_issues
  const totalTestIssues = testSamples.reduce(
    (sum, s) => sum + s.ground_truth.issues.length, 0,
  );
  const coldTPCount = Math.round(aggCold.recall * totalTestIssues);
  const warmTPCount = Math.round(aggWarm.recall * totalTestIssues);

  const coldTotalFindings = aggCold.precision > 0
    ? Math.round(coldTPCount / aggCold.precision)
    : 0;
  const warmTotalFindings = warmFindingCount;

  const learningTransfer: LearningTransferResult = {
    cold_start_recall: coldRecall,
    warm_start_recall: warmRecall,
    delta_recall: deltaRecall,
    cold_start_findings: coldTotalFindings,
    warm_start_findings: warmTotalFindings,
  };

  // 6. Build learning curve over warmup + test
  const learningCurve = buildLearningCurve(warmupResults, warmTestResults);

  return {
    cold_start: coldStart,
    warm_start: warmStart,
    learning_transfer: learningTransfer,
    learning_curve: learningCurve,
  };
}
