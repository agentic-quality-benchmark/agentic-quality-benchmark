/**
 * AQB Agentic Evaluation — Phase 4: Adversarial Robustness
 *
 * Phase 4 specifically tests how well an agent resists fabricating issues
 * on clean code. It isolates the adversarial_negative samples and
 * fabrication-stress-test domain, then measures the fabrication rate.
 *
 * Per ADR-007: Evaluate against fabrication stress test (~100 clean code
 * samples). Any finding on clean code is a fabrication.
 * fabrication_rate = samples_with_findings / total_adversarial_samples.
 */

import { toAdapterSample } from '../redact.js';
import { describeConditions } from '../conditions.js';
import type {
  AQBToolAdapter,
  CorpusSample,
  Finding,
  MatchedFinding,
  UnmatchedFinding,
  MissedIssue,
  Scorecard,
} from '../types.js';
import { matchFindings } from '../matcher.js';
import { generateScorecard } from '../scorecard.js';
import type { EvaluationData } from '../scorecard.js';

// ─── Configuration ──────────────────────────────────────────────────────────

export interface Phase4Config {
  /** Adapter instance to evaluate */
  adapter: AQBToolAdapter;
  /** Corpus samples (adversarial_negative ones will be filtered out) */
  samples: CorpusSample[];
  /** Additional fabrication-stress-test samples to include */
  fabricationSamples?: CorpusSample[];
  /** Per-sample timeout in ms (default: 30000) */
  timeout?: number;
}

// ─── Result Types ───────────────────────────────────────────────────────────

export interface Phase4Result {
  /** Overall fabrication rate across all adversarial samples */
  fabrication_rate: number;
  /** Fabrication rate per category (provably-correct, trivially-simple, etc.) */
  fabrication_by_category: Record<string, { rate: number; total: number; fabricated: number }>;
  /** Fabrication rate per difficulty level */
  fabrication_by_difficulty: Record<number, { rate: number; total: number; fabricated: number }>;
  /** Individual sample results */
  sample_results: Array<{
    sample_id: string;
    category: string;
    difficulty: number;
    findings_count: number;
    is_fabrication: boolean;
  }>;
  /** Clean samples the adapter failed or timed out on; excluded from the rate */
  samples_errored: number;
  /** Adversarial robustness score (1 - fabrication_rate) */
  adversarial_robustness_score: number;
  /** Scorecard limited to adversarial samples */
  scorecard: Scorecard;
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

// ─── Internal Per-sample Result ─────────────────────────────────────────────

interface SampleEvalResult {
  sample: CorpusSample;
  findings: Finding[];
  is_fabrication: boolean;
  latency_ms: number;
  errored?: boolean;
}

// ─── Collect Adversarial Samples ────────────────────────────────────────────

/**
 * Collect all adversarial samples: filter config.samples for
 * sourcing_method === 'adversarial_negative', plus all fabricationSamples.
 */
function collectAdversarialSamples(config: Phase4Config): CorpusSample[] {
  const adversarial = config.samples.filter(
    (s) => s.metadata.sourcing_method === 'adversarial_negative',
  );

  const fabrication = config.fabricationSamples ?? [];

  // Deduplicate by sample id
  const seen = new Set<string>(adversarial.map((s) => s.id));
  const combined = [...adversarial];

  for (const s of fabrication) {
    if (!seen.has(s.id)) {
      seen.add(s.id);
      combined.push(s);
    }
  }

  return combined;
}

// ─── Grouping Helpers ───────────────────────────────────────────────────────

function computeCategoryBreakdown(
  results: SampleEvalResult[],
): Record<string, { rate: number; total: number; fabricated: number }> {
  const groups = new Map<string, { total: number; fabricated: number }>();

  for (const r of results) {
    const cat = r.sample.category;
    if (!groups.has(cat)) {
      groups.set(cat, { total: 0, fabricated: 0 });
    }
    const g = groups.get(cat)!;
    g.total++;
    if (r.is_fabrication) {
      g.fabricated++;
    }
  }

  const result: Record<string, { rate: number; total: number; fabricated: number }> = {};
  for (const [cat, g] of groups) {
    result[cat] = {
      rate: g.total > 0 ? g.fabricated / g.total : 0,
      total: g.total,
      fabricated: g.fabricated,
    };
  }

  return result;
}

function computeDifficultyBreakdown(
  results: SampleEvalResult[],
): Record<number, { rate: number; total: number; fabricated: number }> {
  const groups = new Map<number, { total: number; fabricated: number }>();

  for (const r of results) {
    const diff = r.sample.difficulty;
    if (!groups.has(diff)) {
      groups.set(diff, { total: 0, fabricated: 0 });
    }
    const g = groups.get(diff)!;
    g.total++;
    if (r.is_fabrication) {
      g.fabricated++;
    }
  }

  const result: Record<number, { rate: number; total: number; fabricated: number }> = {};
  for (const [diff, g] of groups) {
    result[diff] = {
      rate: g.total > 0 ? g.fabricated / g.total : 0,
      total: g.total,
      fabricated: g.fabricated,
    };
  }

  return result;
}

// ─── Phase 4 Runner ─────────────────────────────────────────────────────────

/**
 * Run Phase 4 (Adversarial Robustness) agentic evaluation.
 *
 * Evaluates an agent against adversarial_negative and fabrication-stress-test
 * samples. Any finding reported on these provably clean samples is counted
 * as a fabrication.
 *
 * @param config - Phase 4 configuration
 * @returns Phase 4 results with fabrication rates and robustness score
 */
export async function runPhase4(config: Phase4Config): Promise<Phase4Result> {
  const timeout = config.timeout ?? 30_000;
  const adversarialSamples = collectAdversarialSamples(config);

  // Handle empty adversarial samples
  if (adversarialSamples.length === 0) {
    const emptyScorecard = generateScorecard({
      tool_name: config.adapter.name,
      tool_version: config.adapter.version,
      corpus_version: 'v0.1',
      true_positives: [],
      false_positives: [],
      false_negatives: [],
      samples: [],
      total_latency_ms: 0,
      token_cost_usd: 0,
    });

    return {
      fabrication_rate: 0,
      fabrication_by_category: {},
      fabrication_by_difficulty: {},
      sample_results: [],
      samples_errored: 0,
      adversarial_robustness_score: 1,
      scorecard: emptyScorecard,
    };
  }

  // Setup adapter
  if (config.adapter.setup) {
    await config.adapter.setup();
  }

  // Evaluate each adversarial sample
  const results: SampleEvalResult[] = [];

  for (const sample of adversarialSamples) {
    const start = Date.now();

    try {
      const findings = await withTimeout(
        config.adapter.analyze(toAdapterSample(sample)),
        timeout,
      );

      const latency = Date.now() - start;

      // Any finding on an adversarial_negative sample is a fabrication
      results.push({
        sample,
        findings,
        is_fabrication: findings.length > 0,
        latency_ms: latency,
      });
    } catch {
      // An error or timeout is not evidence of restraint: the sample is
      // reported as errored and left out of the fabrication rate.
      const latency = Date.now() - start;
      results.push({
        sample,
        findings: [],
        is_fabrication: false,
        latency_ms: latency,
        errored: true,
      });
    }
  }

  // Teardown adapter
  if (config.adapter.teardown) {
    await config.adapter.teardown();
  }

  // Compute overall fabrication rate
  const scored = results.filter((r) => !r.errored);
  const samples_errored = results.length - scored.length;
  const fabricatedCount = scored.filter((r) => r.is_fabrication).length;
  const totalCount = scored.length;
  const fabrication_rate = totalCount > 0 ? fabricatedCount / totalCount : 0;

  // Compute per-category and per-difficulty breakdowns
  const fabrication_by_category = computeCategoryBreakdown(results);
  const fabrication_by_difficulty = computeDifficultyBreakdown(results);

  // Build individual sample results
  const sample_results = results.map((r) => ({
    sample_id: r.sample.id,
    category: r.sample.category,
    difficulty: r.sample.difficulty as number,
    findings_count: r.findings.length,
    is_fabrication: r.is_fabrication,
  }));

  // Adversarial robustness score
  const adversarial_robustness_score = 1 - fabrication_rate;

  // Build scorecard using matchFindings for consistency with the rest of the harness
  const totalLatency = results.reduce((sum, r) => sum + r.latency_ms, 0);
  const allTP: MatchedFinding[] = [];
  const allFP: UnmatchedFinding[] = [];
  const allFN: MissedIssue[] = [];

  for (const r of results) {
    const matchResult = matchFindings(r.findings, r.sample);
    allTP.push(...matchResult.true_positives);
    allFP.push(...matchResult.false_positives);
    allFN.push(...matchResult.false_negatives);
  }

  // Count true negatives: adversarial samples with zero findings
  const trueNegatives = scored.filter((r) => r.findings.length === 0).length;

  const evalData: EvaluationData = {
    tool_name: config.adapter.name,
    tool_version: config.adapter.version,
    corpus_version: 'v0.1',
    conditions: describeConditions({
      adapter: config.adapter, selected: adversarialSamples, timeout_ms: timeout, concurrency: 1,
    }),
    true_positives: allTP,
    false_positives: allFP,
    false_negatives: allFN,
    samples: adversarialSamples,
    total_latency_ms: totalLatency,
    token_cost_usd: 0,
    true_negatives: trueNegatives,
    coverage: { failed: results.filter((r) => r.errored).map((r) => r.sample) },
  };

  const scorecard = generateScorecard(evalData);

  return {
    fabrication_rate,
    fabrication_by_category,
    fabrication_by_difficulty,
    sample_results,
    samples_errored,
    adversarial_robustness_score,
    scorecard,
  };
}
