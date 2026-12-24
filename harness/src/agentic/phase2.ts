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
import { describeConditions } from '../conditions.js';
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
import { creditOf } from '../metrics.js';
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
  /**
   * A second instance of the tool with no memory, used for the cold run.
   * Takes precedence over `adapter.resetMemory`.
   */
  coldAdapter?: AQBToolAdapter;
}

/**
 * How the cold and warm runs were kept apart.
 *
 *   paired-fresh-instance  cold run on a separate instance with no memory;
 *                          both runs use the same test set
 *   paired-reset           memory reset before the cold run and again before
 *                          warm-up; both runs use the same test set
 *   disjoint-sets          the tool cannot be reset, so the cold run uses a
 *                          control set the warm run never sees. The two sets
 *                          hold different samples, so part of any difference
 *                          is the samples, not the learning.
 */
export type Phase2Design = 'paired-fresh-instance' | 'paired-reset' | 'disjoint-sets';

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
  /** How cold and warm runs were separated */
  design: Phase2Design;
  /** Set when the design limits what delta_recall can be taken to mean */
  caveat?: string;
  /** Samples used for the cold run */
  cold_sample_ids: string[];
  /** Samples used for the warm run */
  test_sample_ids: string[];
  /** Samples used for warm-up */
  warmup_sample_ids: string[];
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
  errored?: boolean;
}

function computePerSampleScore(result: SampleEvalResult): PerSampleScore {
  const tp = result.true_positives.length;
  const fp = result.false_positives.length;
  const fn = result.false_negatives.length;

  const credit = creditOf(result.true_positives);
  const precision = tp + fp > 0 ? credit / (tp + fp) : 0;
  const recall = tp + fn > 0 ? credit / (tp + fn) : 0;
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
        errored: true,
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
  timeout: number,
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
    conditions: describeConditions({ adapter, selected: samples, timeout_ms: timeout, concurrency: 1 }),
    true_positives: allTP,
    false_positives: allFP,
    false_negatives: allFN,
    samples,
    total_latency_ms: totalLatency,
    token_cost_usd: 0,
    coverage: { failed: results.filter((r) => r.errored).map((r) => r.sample) },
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
  let cumulativeCredit = 0;
  let cumulativeFP = 0;
  let cumulativeFN = 0;

  for (let i = 0; i < allResults.length; i++) {
    const r = allResults[i];
    cumulativeTP += r.true_positives.length;
    cumulativeCredit += creditOf(r.true_positives);
    cumulativeFP += r.false_positives.length;
    cumulativeFN += r.false_negatives.length;

    const precision = cumulativeTP + cumulativeFP > 0
      ? cumulativeCredit / (cumulativeTP + cumulativeFP)
      : 0;
    const recall = cumulativeTP + cumulativeFN > 0
      ? cumulativeCredit / (cumulativeTP + cumulativeFN)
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
 * The question is whether memory from warm-up samples improves recall on
 * samples the tool has not seen. The warm run must therefore never score
 * samples that the same memory already met in the cold run.
 *
 * 1. Split the corpus into warm-up and the rest (seeded shuffle)
 * 2. Choose a design (see Phase2Design) and run the cold baseline
 * 3. Warm up, then run the warm test
 * 4. Compute learning transfer and the learning curve
 */
export async function runPhase2(config: Phase2Config): Promise<Phase2Result> {
  const warmupCount = config.warmupCount ?? 10;
  const shouldShuffle = config.shuffle ?? true;
  const seed = config.seed ?? 42;
  const timeout = config.timeout ?? 60_000;

  // 1. Split corpus into warmup and the rest
  let ordered = [...config.samples];
  if (shouldShuffle) {
    ordered = seededShuffle(ordered, seed);
  }

  const actualWarmup = Math.min(warmupCount, ordered.length);
  const warmupSamples = ordered.slice(0, actualWarmup);
  const rest = ordered.slice(actualWarmup);

  // 2. Choose the design
  const adapter = config.adapter;
  let design: Phase2Design;
  let coldSamples: CorpusSample[];
  let testSamples: CorpusSample[];
  let caveat: string | undefined;

  if (config.coldAdapter) {
    design = 'paired-fresh-instance';
    coldSamples = rest;
    testSamples = rest;
  } else if (adapter.resetMemory) {
    design = 'paired-reset';
    coldSamples = rest;
    testSamples = rest;
  } else {
    design = 'disjoint-sets';
    // Alternate so both halves get a similar mix when the input is ordered
    coldSamples = rest.filter((_, i) => i % 2 === 0);
    testSamples = rest.filter((_, i) => i % 2 === 1);
    caveat =
      'The adapter has no resetMemory() and no coldAdapter was given, so the cold run used a ' +
      'separate control set. Cold and warm recall come from different samples; delta_recall ' +
      'includes that difference.';
  }

  // Count cold findings as they are produced
  let coldFindingCount = 0;
  const coldBase = config.coldAdapter ?? adapter;
  const countingCold: AQBToolAdapter = {
    name: coldBase.name,
    version: coldBase.version,
    ...(coldBase.declareResources && { declareResources: () => coldBase.declareResources!() }),
    analyze: async (sample) => {
      const findings = await coldBase.analyze(sample);
      coldFindingCount += findings.length;
      return findings;
    },
    ...(coldBase.setup && { setup: () => coldBase.setup!() }),
    ...(coldBase.teardown && { teardown: () => coldBase.teardown!() }),
  };

  // Cold baseline: no warmup, and no memory of anything
  if (design === 'paired-reset') await adapter.resetMemory!();
  const coldStart = await runPhase1({
    adapter: countingCold,
    samples: coldSamples,
    timeout,
  });

  // Forget the test samples the cold run just showed the tool
  if (design === 'paired-reset') await adapter.resetMemory!();

  // 3. Warmup, then the warm test
  const warmupResults = await evaluateSamples(adapter, warmupSamples, timeout);
  const warmTestResults = await evaluateSamples(adapter, testSamples, timeout);
  const warmPerSample = warmTestResults.map((r) => computePerSampleScore(r));
  const warmScorecard = buildScorecardFromResults(adapter, testSamples, warmTestResults, timeout);

  const warmStart: WarmStartResult = {
    scorecard: warmScorecard,
    per_sample_scores: warmPerSample,
  };

  // 4. Compute learning transfer
  const coldRecall = coldStart.scorecard.aggregate.recall;
  const warmRecall = warmScorecard.aggregate.recall;
  const deltaRecall = warmRecall - coldRecall;
  const warmFindingCount = warmTestResults.reduce((sum, r) => sum + r.findings.length, 0);

  const learningTransfer: LearningTransferResult = {
    cold_start_recall: coldRecall,
    warm_start_recall: warmRecall,
    delta_recall: deltaRecall,
    cold_start_findings: coldFindingCount,
    warm_start_findings: warmFindingCount,
  };

  const learningCurve = buildLearningCurve(warmupResults, warmTestResults);

  return {
    cold_start: coldStart,
    warm_start: warmStart,
    learning_transfer: learningTransfer,
    learning_curve: learningCurve,
    design,
    ...(caveat && { caveat }),
    cold_sample_ids: coldSamples.map((x) => x.id),
    test_sample_ids: testSamples.map((x) => x.id),
    warmup_sample_ids: warmupSamples.map((x) => x.id),
  };
}
