/**
 * AQB Agentic Evaluation — Phase 1: Cold Start
 *
 * Phase 1 evaluates an agent's performance on individual samples WITHOUT
 * any prior context or learning. This is the "cold start" baseline.
 *
 * Per ADR-007: Agent starts with empty memory, evaluates against full corpus,
 * records cold_start_recall, all standard metrics, token count, and cost.
 */

import type {
  AQBToolAdapter,
  CorpusSample,
  Finding,
  MatchedFinding,
  UnmatchedFinding,
  MissedIssue,
  GroundTruthIssue,
  Scorecard,
  Domain,
  DomainMetrics,
  Difficulty,
  Language,
  AQBMetrics,
} from '../types.js';
import { matchFindings } from '../matcher.js';
import { computeMetrics } from '../metrics.js';

// ─── Configuration ──────────────────────────────────────────────────────────

export interface Phase1Config {
  /** Adapter instance to evaluate */
  adapter: AQBToolAdapter;
  /** Corpus samples to evaluate against */
  samples: CorpusSample[];
  /** Filter to specific domains */
  domains?: string[];
  /** Max samples to process */
  limit?: number;
  /** Per-sample timeout in ms (default: 60000 for agentic) */
  timeout?: number;
  /** Whether to collect and score explanation quality */
  collectExplanations?: boolean;
}

// ─── Per-sample Score ───────────────────────────────────────────────────────

export interface PerSampleScore {
  sample_id: string;
  domain: string;
  difficulty: number;
  precision: number;
  recall: number;
  f1: number;
  latency_ms: number;
  explanation_quality?: number;
}

// ─── Cold Start Metrics ─────────────────────────────────────────────────────

export interface ColdStartMetrics {
  avg_f1: number;
  median_f1: number;
  f1_by_difficulty: Record<number, number>;
  f1_by_domain: Record<string, number>;
}

// ─── Phase 1 Result ─────────────────────────────────────────────────────────

export interface Phase1Result {
  scorecard: Scorecard;
  per_sample_scores: PerSampleScore[];
  cold_start_metrics: ColdStartMetrics;
}

// ─── Per-sample Internal Result ─────────────────────────────────────────────

interface SampleEvalResult {
  sample: CorpusSample;
  findings: Finding[];
  true_positives: MatchedFinding[];
  false_positives: UnmatchedFinding[];
  false_negatives: MissedIssue[];
  latency_ms: number;
}

// ─── Explanation Quality Scoring ────────────────────────────────────────────

/**
 * Score the quality of a finding's explanation relative to ground truth.
 *
 * Scoring criteria (0-1 total):
 *   +0.3 — Finding description mentions the actual issue type
 *   +0.3 — Finding description references the correct file/location
 *   +0.2 — Confidence is calibrated (high for real issues)
 *   +0.2 — Finding suggests a fix when fix_available is true
 */
export function scoreExplanation(
  finding: Finding,
  ground_truth: GroundTruthIssue,
): number {
  let score = 0;

  // 1. Does the finding message mention the actual issue type? (+0.3)
  const descLower = finding.description.toLowerCase();
  const typeLower = ground_truth.type.toLowerCase();

  // Check for direct type mention or related keywords
  if (descLower.includes(typeLower)) {
    score += 0.3;
  } else {
    // Check for partial matches: e.g., "CWE-89" -> "sql injection"
    const typeWords = typeLower.replace(/[-_]/g, ' ').split(/\s+/);
    const matchCount = typeWords.filter(w => w.length > 2 && descLower.includes(w)).length;
    if (matchCount > 0) {
      score += 0.3 * Math.min(1, matchCount / typeWords.length);
    }
  }

  // 2. Does the finding reference the correct file/location? (+0.3)
  const findingFile = finding.location.file;
  const gtFile = ground_truth.location.file;

  if (findingFile === gtFile) {
    score += 0.15;
  }

  // Check line proximity
  const lineDist = Math.abs(finding.location.line_start - ground_truth.location.line_start);
  if (lineDist === 0) {
    score += 0.15;
  } else if (lineDist <= 5) {
    score += 0.15 * (1 - lineDist / 5);
  }

  // 3. Is the confidence calibrated? (+0.2)
  // For real issues (ground truth exists), high confidence is good
  if (finding.confidence >= 0.7) {
    score += 0.2;
  } else if (finding.confidence >= 0.4) {
    score += 0.1;
  }

  // 4. Does it suggest a fix when fix_available? (+0.2)
  if (ground_truth.fix_available) {
    if (finding.fix && finding.fix.length > 0) {
      score += 0.2;
    } else if (finding.suggestion && finding.suggestion.length > 0) {
      score += 0.1;
    }
  } else {
    // If no fix is expected, give credit if the finding doesn't claim one
    // or if it provides a useful suggestion
    if (finding.suggestion && finding.suggestion.length > 0) {
      score += 0.1;
    }
    // Partial credit for not needing a fix
    score += 0.1;
  }

  return Math.min(1, score);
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

// ─── Compute Per-sample Metrics ─────────────────────────────────────────────

function computePerSampleScore(
  result: SampleEvalResult,
  collectExplanations: boolean,
): PerSampleScore {
  const tp = result.true_positives.length;
  const fp = result.false_positives.length;
  const fn = result.false_negatives.length;

  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  const score: PerSampleScore = {
    sample_id: result.sample.id,
    domain: result.sample.domain,
    difficulty: result.sample.difficulty,
    precision,
    recall,
    f1,
    latency_ms: result.latency_ms,
  };

  // Score explanation quality for matched findings
  if (collectExplanations && result.true_positives.length > 0) {
    const explanationScores = result.true_positives.map(
      (match) => scoreExplanation(match.finding, match.ground_truth),
    );
    score.explanation_quality =
      explanationScores.reduce((a, b) => a + b, 0) / explanationScores.length;
  }

  return score;
}

// ─── Aggregate Cold Start Metrics ───────────────────────────────────────────

function computeColdStartMetrics(scores: PerSampleScore[]): ColdStartMetrics {
  if (scores.length === 0) {
    return {
      avg_f1: 0,
      median_f1: 0,
      f1_by_difficulty: {},
      f1_by_domain: {},
    };
  }

  // Average F1
  const avg_f1 = scores.reduce((sum, s) => sum + s.f1, 0) / scores.length;

  // Median F1
  const sortedF1 = [...scores.map(s => s.f1)].sort((a, b) => a - b);
  const mid = Math.floor(sortedF1.length / 2);
  const median_f1 = sortedF1.length % 2 === 0
    ? (sortedF1[mid - 1] + sortedF1[mid]) / 2
    : sortedF1[mid];

  // F1 by difficulty
  const f1_by_difficulty: Record<number, number> = {};
  const difficultyBuckets = new Map<number, number[]>();
  for (const s of scores) {
    if (!difficultyBuckets.has(s.difficulty)) {
      difficultyBuckets.set(s.difficulty, []);
    }
    difficultyBuckets.get(s.difficulty)!.push(s.f1);
  }
  for (const [diff, f1s] of difficultyBuckets) {
    f1_by_difficulty[diff] = f1s.reduce((a, b) => a + b, 0) / f1s.length;
  }

  // F1 by domain
  const f1_by_domain: Record<string, number> = {};
  const domainBuckets = new Map<string, number[]>();
  for (const s of scores) {
    if (!domainBuckets.has(s.domain)) {
      domainBuckets.set(s.domain, []);
    }
    domainBuckets.get(s.domain)!.push(s.f1);
  }
  for (const [domain, f1s] of domainBuckets) {
    f1_by_domain[domain] = f1s.reduce((a, b) => a + b, 0) / f1s.length;
  }

  return { avg_f1, median_f1, f1_by_difficulty, f1_by_domain };
}

// ─── Build Scorecard from Results ───────────────────────────────────────────

function buildScorecard(
  adapter: AQBToolAdapter,
  results: SampleEvalResult[],
  totalLatency: number,
): Scorecard {
  // Aggregate all TP/FP/FN
  const allTP: MatchedFinding[] = [];
  const allFP: UnmatchedFinding[] = [];
  const allFN: MissedIssue[] = [];

  for (const r of results) {
    allTP.push(...r.true_positives);
    allFP.push(...r.false_positives);
    allFN.push(...r.false_negatives);
  }

  // Compute aggregate metrics
  const overall = computeMetrics({
    true_positives: allTP,
    false_positives: allFP,
    false_negatives: allFN,
    true_negatives: 0,
    total_latency_ms: totalLatency,
    token_cost_usd: 0,
  });

  // Per-domain breakdown
  const domains: Partial<Record<Domain, { precision: number; recall: number; f1: number; samples_evaluated: number; avg_latency_ms: number }>> = {};
  const domainGroups = new Map<string, SampleEvalResult[]>();
  for (const r of results) {
    const d = r.sample.domain;
    if (!domainGroups.has(d)) domainGroups.set(d, []);
    domainGroups.get(d)!.push(r);
  }

  for (const [domain, group] of domainGroups) {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let latencySum = 0;
    for (const r of group) {
      tp += r.true_positives.length;
      fp += r.false_positives.length;
      fn += r.false_negatives.length;
      latencySum += r.latency_ms;
    }
    const p = tp + fp > 0 ? tp / (tp + fp) : 0;
    const rc = tp + fn > 0 ? tp / (tp + fn) : 0;
    const f1 = p + rc > 0 ? (2 * p * rc) / (p + rc) : 0;

    domains[domain as Domain] = {
      precision: p,
      recall: rc,
      f1,
      samples_evaluated: group.length,
      avg_latency_ms: latencySum / group.length,
    };
  }

  // Per-difficulty breakdown
  const difficulty: Partial<Record<Difficulty, { recall: number }>> = {};
  const diffGroups = new Map<number, { tp: number; fn: number }>();
  for (const r of results) {
    const d = r.sample.difficulty;
    if (!diffGroups.has(d)) diffGroups.set(d, { tp: 0, fn: 0 });
    const g = diffGroups.get(d)!;
    g.tp += r.true_positives.length;
    g.fn += r.false_negatives.length;
  }
  for (const [diff, counts] of diffGroups) {
    const total = counts.tp + counts.fn;
    difficulty[diff as Difficulty] = {
      recall: total > 0 ? counts.tp / total : 0,
    };
  }

  // Per-language breakdown
  const langGroups = new Map<string, { tp: number; fp: number; fn: number }>();
  for (const r of results) {
    const lang = r.sample.language;
    if (!langGroups.has(lang)) langGroups.set(lang, { tp: 0, fp: 0, fn: 0 });
    const g = langGroups.get(lang)!;
    g.tp += r.true_positives.length;
    g.fp += r.false_positives.length;
    g.fn += r.false_negatives.length;
  }
  const languages: Record<string, { precision: number; recall: number }> = {};
  for (const [lang, counts] of langGroups) {
    const p = counts.tp + counts.fp > 0 ? counts.tp / (counts.tp + counts.fp) : 0;
    const rc = counts.tp + counts.fn > 0 ? counts.tp / (counts.tp + counts.fn) : 0;
    languages[lang] = { precision: p, recall: rc };
  }

  return {
    tool_name: adapter.name,
    tool_version: adapter.version,
    corpus_version: 'v0.1',
    run_date: new Date().toISOString(),
    aggregate: overall,
    by_domain: domains as Record<Domain, DomainMetrics>,
    by_difficulty: difficulty as Record<Difficulty, { recall: number }>,
    by_language: languages as Record<Language, { precision: number; recall: number; f1: number }>,
    sample_count: results.length,
    evaluation_duration_ms: totalLatency,
  } as Scorecard;
}

// ─── Phase 1 Runner ─────────────────────────────────────────────────────────

/**
 * Run Phase 1 (Cold Start) agentic evaluation.
 *
 * Evaluates an agent against individual corpus samples without any prior
 * context or learning. Produces per-sample scores and cold-start baselines.
 *
 * @param config - Phase 1 configuration
 * @returns Phase 1 results with scorecard, per-sample scores, and cold-start metrics
 */
export async function runPhase1(config: Phase1Config): Promise<Phase1Result> {
  const timeout = config.timeout ?? 60_000;
  const collectExplanations = config.collectExplanations ?? false;

  // Filter and limit samples
  let samples = [...config.samples];

  if (config.domains && config.domains.length > 0) {
    const domainSet = new Set(config.domains);
    samples = samples.filter((s) => domainSet.has(s.domain));
  }

  if (config.limit !== undefined && config.limit >= 0) {
    samples = samples.slice(0, config.limit);
  }

  // Handle empty corpus
  if (samples.length === 0) {
    const emptyScorecard: Scorecard = {
      tool_name: config.adapter.name,
      tool_version: config.adapter.version,
      corpus_version: 'v0.1',
      run_date: new Date().toISOString(),
      aggregate: computeMetrics({
        true_positives: [],
        false_positives: [],
        false_negatives: [],
        true_negatives: 0,
        total_latency_ms: 0,
        token_cost_usd: 0,
      }),
      by_domain: {} as Record<Domain, DomainMetrics>,
      by_difficulty: {} as Record<Difficulty, { recall: number }>,
      by_language: {} as Record<Language, { precision: number; recall: number; f1: number }>,
      sample_count: 0,
      evaluation_duration_ms: 0,
    };

    return {
      scorecard: emptyScorecard,
      per_sample_scores: [],
      cold_start_metrics: computeColdStartMetrics([]),
    };
  }

  // Setup adapter
  if (config.adapter.setup) {
    await config.adapter.setup();
  }

  // Evaluate each sample sequentially (Phase 1 = cold start, no parallelism bias)
  const results: SampleEvalResult[] = [];

  for (const sample of samples) {
    const start = Date.now();

    try {
      const findings = await withTimeout(
        config.adapter.analyze(sample),
        timeout,
      );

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
      // On error (including timeout), record as all-miss
      const latency = Date.now() - start;
      results.push({
        sample,
        findings: [],
        true_positives: [],
        false_positives: [],
        false_negatives: sample.ground_truth.issues.map(gt => ({
          ground_truth: gt,
          sample_id: sample.id,
          domain: sample.domain,
        })),
        latency_ms: latency,
      });
    }
  }

  // Teardown adapter
  if (config.adapter.teardown) {
    await config.adapter.teardown();
  }

  // Compute per-sample scores
  const perSampleScores = results.map(
    (r) => computePerSampleScore(r, collectExplanations),
  );

  // Compute cold-start aggregate metrics
  const coldStartMetrics = computeColdStartMetrics(perSampleScores);

  // Build scorecard
  const totalLatency = results.reduce((sum, r) => sum + r.latency_ms, 0);
  const scorecard = buildScorecard(config.adapter, results, totalLatency);

  return {
    scorecard,
    per_sample_scores: perSampleScores,
    cold_start_metrics: coldStartMetrics,
  };
}
