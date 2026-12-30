/**
 * AQB Scorecard Generator
 *
 * Aggregates evaluation results into a structured scorecard
 * with per-domain, per-difficulty, and per-language breakdowns,
 * including bootstrap confidence intervals.
 */

import type {
  Scorecard,
  DomainMetrics,
  Domain,
  Difficulty,
  Language,
  MatchedFinding,
  UnmatchedFinding,
  MissedIssue,
  CorpusSample,
  AgenticMetrics,
} from './types.js';
import { formatConditionsLine } from './conditions.js';
import type { RunConditions } from './conditions.js';
import { computeMetrics, computeDomainMetrics, computeLanguageMetrics } from './metrics.js';
import { computeCoverage, formatCoverage } from './coverage.js';
import type { CoverageContext } from './coverage.js';
import { bootstrapMetricsCI } from './statistics.js';
import { formatGuessNeutralLine } from './guess-score.js';
import type { MetricsWithCI, PerSampleResult } from './statistics.js';

// ─── Types ─────────────────────────────────────────────────────────────────

export interface EvaluationData {
  tool_name: string;
  tool_version: string;
  corpus_version: string;
  /** What the tool was given in this run */
  conditions?: RunConditions;
  true_positives: MatchedFinding[];
  false_positives: UnmatchedFinding[];
  false_negatives: MissedIssue[];
  samples: CorpusSample[];
  total_latency_ms: number;
  token_cost_usd: number;
  /** Count of adversarial_negative samples with zero findings (default: 0) */
  true_negatives?: number;
  /** Wall-clock duration of the evaluation run (if different from total_latency_ms) */
  wall_clock_duration_ms?: number;
  agentic?: AgenticMetrics;
  /** Corpus, manifest and failures, so the scorecard can say what it missed */
  coverage?: CoverageContext;
  /** Enable bootstrap CI computation (default: false — adds ~50ms) */
  computeCI?: boolean;
}

// ─── Scorecard Generation ──────────────────────────────────────────────────

/**
 * Generate a complete scorecard from evaluation data.
 *
 * Aggregates metrics, computes per-domain/difficulty/language breakdowns,
 * and produces bootstrap confidence intervals.
 */
export function generateScorecard(data: EvaluationData): Scorecard {
  // 1. Aggregate metrics
  const aggregate = computeMetrics({
    true_positives: data.true_positives,
    false_positives: data.false_positives,
    false_negatives: data.false_negatives,
    true_negatives: data.true_negatives ?? 0,
    total_latency_ms: data.total_latency_ms,
    token_cost_usd: data.token_cost_usd,
  });

  // 2. Per-domain breakdown
  const by_domain = computeDomainBreakdown(data);

  // Errored samples carry misses, so the breakdowns that look samples up by
  // id must know them. `data.samples` stays the answered ones.
  const answeredIds = new Set(data.samples.map((s) => s.id));
  const errored = (data.coverage?.failed ?? []).filter((s) => !answeredIds.has(s.id));
  const attempted: EvaluationData = { ...data, samples: [...data.samples, ...errored] };

  // 3. Per-difficulty breakdown
  const by_difficulty = computeDifficultyBreakdown(attempted);

  // 4. Per-language breakdown
  const by_language = computeLanguageBreakdown(attempted);

  // 5. Bootstrap CI (if requested)
  let confidence_intervals: MetricsWithCI | undefined;
  if (data.computeCI) {
    const perSample = buildPerSampleResults(attempted);
    confidence_intervals = bootstrapMetricsCI(perSample, { seed: 42 });
  }

  // 6. Assemble scorecard
  return {
    tool_name: data.tool_name,
    tool_version: data.tool_version,
    corpus_version: data.corpus_version,
    conditions: data.conditions,
    run_date: new Date().toISOString(),
    aggregate,
    by_domain,
    by_difficulty,
    by_language,
    agentic: data.agentic,
    sample_count: data.samples.length,
    coverage: computeCoverage(data.samples, data.coverage),
    evaluation_duration_ms: data.wall_clock_duration_ms ?? data.total_latency_ms,
    confidence_intervals,
  };
}

// ─── Per-domain Breakdown ──────────────────────────────────────────────────

function computeDomainBreakdown(
  data: EvaluationData,
): Record<Domain, DomainMetrics> {
  // Build domain latency and sample count maps from samples
  const domainLatencies: Record<string, number[]> = {};
  const domainSampleCounts: Record<string, number> = {};

  for (const sample of data.samples) {
    if (!domainSampleCounts[sample.domain]) {
      domainSampleCounts[sample.domain] = 0;
      domainLatencies[sample.domain] = [];
    }
    domainSampleCounts[sample.domain]++;
  }

  // Distribute total latency evenly across samples per domain as an approximation
  const totalSamples = data.samples.length;
  if (totalSamples > 0) {
    const perSampleLatency = data.total_latency_ms / totalSamples;
    for (const domain of Object.keys(domainSampleCounts)) {
      const count = domainSampleCounts[domain];
      domainLatencies[domain] = Array(count).fill(perSampleLatency);
    }
  }

  return computeDomainMetrics(
    data.true_positives,
    data.false_positives,
    data.false_negatives,
    domainLatencies as Record<Domain, number[]>,
    domainSampleCounts as Record<Domain, number>,
  );
}

// ─── Per-difficulty Breakdown ──────────────────────────────────────────────

function computeDifficultyBreakdown(
  data: EvaluationData,
): Record<Difficulty, { recall: number }> {
  // Build a map from sample_id -> difficulty
  const sampleDifficultyMap = new Map<string, Difficulty>();
  for (const sample of data.samples) {
    sampleDifficultyMap.set(sample.id, sample.difficulty);
  }

  const counts: Record<number, { total: number }> = {
    1: { total: 0 }, 2: { total: 0 }, 3: { total: 0 }, 4: { total: 0 }, 5: { total: 0 },
  };

  // Count all ground truth issues per difficulty
  for (const sample of data.samples) {
    counts[sample.difficulty].total += sample.ground_truth.issues.length;
  }

  // Unearned share per difficulty: a missed issue loses all of it, a partial
  // match loses 1 - match_score.
  const lost: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const fn of data.false_negatives) {
    lost[sampleDifficultyMap.get(fn.sample_id) ?? 3]++;
  }
  const findingSampleMap = buildFindingSampleMap(data);
  for (const match of data.true_positives) {
    const sampleId = match.sample_id ?? findingSampleMap.get(match.finding.id);
    lost[sampleDifficultyMap.get(sampleId ?? '') ?? 3] += 1 - match.match_score;
  }

  return {
    1: { recall: counts[1].total > 0 ? (counts[1].total - lost[1]) / counts[1].total : 0 },
    2: { recall: counts[2].total > 0 ? (counts[2].total - lost[2]) / counts[2].total : 0 },
    3: { recall: counts[3].total > 0 ? (counts[3].total - lost[3]) / counts[3].total : 0 },
    4: { recall: counts[4].total > 0 ? (counts[4].total - lost[4]) / counts[4].total : 0 },
    5: { recall: counts[5].total > 0 ? (counts[5].total - lost[5]) / counts[5].total : 0 },
  } as Record<Difficulty, { recall: number }>;
}

// ─── Per-language Breakdown ────────────────────────────────────────────────

function computeLanguageBreakdown(
  data: EvaluationData,
): Record<Language, { precision: number; recall: number; f1: number }> {
  // Build sample/finding → language map for computeLanguageMetrics
  const sampleLanguageMap = new Map<string, string>();
  for (const sample of data.samples) {
    sampleLanguageMap.set(sample.id, sample.language);
  }
  // Also map finding IDs to their sample's language via file path matching
  // without ever overwriting an existing sample.id entry
  const findingSampleMap = buildFindingSampleMap(data);
  for (const [findingId, sampleId] of findingSampleMap) {
    const lang = sampleLanguageMap.get(sampleId);
    if (lang && !sampleLanguageMap.has(findingId)) sampleLanguageMap.set(findingId, lang);
  }

  // Delegate to canonical computeLanguageMetrics from metrics.ts
  const langMetrics = computeLanguageMetrics(
    data.true_positives,
    data.false_positives,
    data.false_negatives,
    sampleLanguageMap,
  );

  const result: Record<string, { precision: number; recall: number; f1: number }> = {};
  for (const [lang, m] of Object.entries(langMetrics)) {
    result[lang] = { precision: m.precision, recall: m.recall, f1: m.f1 };
  }
  return result as Record<Language, { precision: number; recall: number; f1: number }>;
}

/**
 * Build a map from finding ID to sample ID by matching finding file paths
 * against sample file paths. Falls back to domain matching if file paths
 * don't match.
 */
function buildFindingSampleMap(data: EvaluationData): Map<string, string> {
  const map = new Map<string, string>();

  // Build file path -> sample id index
  const fileToSample = new Map<string, string>();
  for (const sample of data.samples) {
    for (const file of sample.files) {
      fileToSample.set(normalizePath(file.path), sample.id);
    }
  }

  const allFindings = [
    ...data.true_positives.map(m => m.finding),
    ...data.false_positives.map(fp => fp.finding),
  ];

  for (const finding of allFindings) {
    const normalizedPath = normalizePath(finding.location.file);
    const sampleId = fileToSample.get(normalizedPath);
    if (sampleId) {
      map.set(finding.id, sampleId);
    }
  }

  return map;
}

function normalizePath(p: string): string {
  return p.replace(/^\.\//, '').replace(/\\/g, '/');
}

// ─── Per-sample Results for Bootstrap ──────────────────────────────────────

/**
 * Build per-sample results for bootstrap CI computation.
 */
export function buildPerSampleResults(data: EvaluationData): PerSampleResult[] {
  const findingSampleMap = buildFindingSampleMap(data);
  const sampleResults = new Map<string, PerSampleResult>();

  // Initialize all samples
  for (const sample of data.samples) {
    sampleResults.set(sample.id, {
      tp: 0,
      credit: 0,
      fp: 0,
      fn: 0,
      fabrications: 0,
      total_findings: 0,
      is_clean: sample.metadata.sourcing_method === 'adversarial_negative',
    });
  }

  // Count TPs per sample
  for (const match of data.true_positives) {
    const sampleId = match.sample_id ?? findingSampleMap.get(match.finding.id);
    if (sampleId && sampleResults.has(sampleId)) {
      const r = sampleResults.get(sampleId)!;
      r.tp++;
      r.credit = (r.credit ?? 0) + match.match_score;
      r.total_findings++;
    }
  }

  // Count FPs per sample
  for (const fp of data.false_positives) {
    const sampleId = fp.sample_id ?? findingSampleMap.get(fp.finding.id);
    if (sampleId && sampleResults.has(sampleId)) {
      const r = sampleResults.get(sampleId)!;
      r.fp++;
      r.total_findings++;
      if (fp.reason === 'fabrication') {
        r.fabrications++;
      }
    }
  }

  // Count FNs per sample
  for (const fn of data.false_negatives) {
    if (sampleResults.has(fn.sample_id)) {
      sampleResults.get(fn.sample_id)!.fn++;
    }
  }

  return Array.from(sampleResults.values());
}

// ─── Markdown Formatter ────────────────────────────────────────────────────

/**
 * Format a scorecard as a human-readable markdown table.
 */
export function formatScorecardMarkdown(scorecard: Scorecard): string {
  const lines: string[] = [];

  lines.push(`# AQB Scorecard: ${scorecard.tool_name} v${scorecard.tool_version}`);
  lines.push('');
  lines.push(`- **Corpus**: ${scorecard.corpus_version}`);
  if (scorecard.conditions) lines.push(`- ${formatConditionsLine(scorecard.conditions)}`);
  lines.push(`- **Run Date**: ${scorecard.run_date}`);
  lines.push(`- **Samples**: ${scorecard.sample_count}`);
  lines.push(`- **Duration**: ${scorecard.evaluation_duration_ms}ms`);
  lines.push('');

  lines.push('## Coverage');
  lines.push('');
  lines.push('```');
  lines.push(formatCoverage(scorecard.coverage));
  lines.push('```');
  lines.push('');

  // Aggregate metrics
  lines.push('## Aggregate Metrics');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('|--------|-------|');
  lines.push(`| Precision | ${fmt(scorecard.aggregate.precision)} |`);
  lines.push(`| Recall | ${fmt(scorecard.aggregate.recall)} |`);
  lines.push(`| F1 | ${fmt(scorecard.aggregate.f1)} |`);
  lines.push(`| FPR | ${fmt(scorecard.aggregate.false_positive_rate)} |`);
  lines.push(`| Fabrication Rate | ${fmt(scorecard.aggregate.fabrication_rate)} |`);
  lines.push(`| Clean Samples Evaluated | ${scorecard.aggregate.clean_samples_evaluated} |`);
  lines.push(`| Unsupported Finding Rate | ${fmt(scorecard.aggregate.unsupported_finding_rate)} |`);
  lines.push(`| Severity-Weighted Recall | ${fmt(scorecard.aggregate.severity_weighted_recall)} |`);
  lines.push(`| Cost (USD) | $${scorecard.aggregate.token_cost_usd.toFixed(2)} |`);
  lines.push(`| Findings/Dollar | ${fmt(scorecard.aggregate.findings_per_dollar)} |`);
  lines.push('');
  if (scorecard.guess_neutral) {
    lines.push(formatGuessNeutralLine(scorecard.guess_neutral));
    lines.push('');
  }

  // Per-domain table
  const domains = Object.keys(scorecard.by_domain) as Domain[];
  if (domains.length > 0) {
    lines.push('## By Domain');
    lines.push('');
    lines.push('| Domain | Precision | Recall | F1 | Samples |');
    lines.push('|--------|-----------|--------|----|---------|');
    for (const domain of domains) {
      const m = scorecard.by_domain[domain];
      lines.push(
        `| ${domain} | ${fmt(m.precision)} | ${fmt(m.recall)} | ${fmt(m.f1)} | ${m.samples_evaluated} |`,
      );
    }
    lines.push('');
  }

  // Per-difficulty table
  lines.push('## By Difficulty');
  lines.push('');
  lines.push('| Difficulty | Recall |');
  lines.push('|------------|--------|');
  for (const d of [1, 2, 3, 4, 5] as Difficulty[]) {
    const entry = scorecard.by_difficulty[d];
    if (entry) {
      lines.push(`| ${d} | ${fmt(entry.recall)} |`);
    }
  }
  lines.push('');

  // Per-language table
  const languages = Object.keys(scorecard.by_language) as Language[];
  if (languages.length > 0) {
    lines.push('## By Language');
    lines.push('');
    lines.push('| Language | Precision | Recall | F1 |');
    lines.push('|----------|-----------|--------|----|');
    for (const lang of languages) {
      const m = scorecard.by_language[lang];
      lines.push(`| ${lang} | ${fmt(m.precision)} | ${fmt(m.recall)} | ${fmt(m.f1)} |`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

// ─── JSON Formatter ────────────────────────────────────────────────────────

/**
 * Format a scorecard as pretty-printed JSON for programmatic use.
 */
export function formatScorecardJSON(scorecard: Scorecard): string {
  return JSON.stringify(scorecard, null, 2);
}

// ─── Utilities ─────────────────────────────────────────────────────────────

/** Format a number as a percentage string with 1 decimal. */
function fmt(n: number): string {
  if (!isFinite(n)) return 'Inf';
  return `${(n * 100).toFixed(1)}%`;
}
