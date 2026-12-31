/**
 * AQB Metrics Calculator
 *
 * Computes precision, recall, F1, fabrication rate, and other metrics
 * from matched findings.
 */

import type {
  AQBMetrics,
  DomainMetrics,
  Domain,
  Difficulty,
  MatchedFinding,
  UnmatchedFinding,
  MissedIssue,
} from './types.js';

// ─── Language Metrics ──────────────────────────────────────────────────────

export interface LanguageMetrics {
  language: string;
  precision: number;
  recall: number;
  f1: number;
  samples_evaluated: number;
  total_findings: number;
}

// ─── Cost Metrics ──────────────────────────────────────────────────────────

export interface CostMetrics {
  total_token_cost_usd: number;
  total_latency_ms: number;
  findings_per_dollar: number;
  findings_per_second: number;
  cost_per_sample: number;
  latency_per_sample_ms: number;
  cost_per_true_positive: number;
  tokens_per_finding: number;
}

export interface MetricsInput {
  true_positives: MatchedFinding[];
  false_positives: UnmatchedFinding[];
  false_negatives: MissedIssue[];
  true_negatives: number;
  total_latency_ms: number;
  token_cost_usd: number;
}

/**
 * The share of true positives earned by a set of matches: a partial match adds
 * only its match_score (ADR-005). Denominators still count one whole finding
 * and one whole issue per match, so the unearned part is not forgiven.
 */
export function creditOf(matches: MatchedFinding[]): number {
  return matches.reduce((sum, m) => sum + m.match_score, 0);
}

/**
 * Compute aggregate AQB metrics from matching results.
 */
export function computeMetrics(input: MetricsInput): AQBMetrics {
  const scoreWeightedTP = creditOf(input.true_positives);
  const matched = input.true_positives.length;
  const fp = input.false_positives.length;
  const fn = input.false_negatives.length;
  const tn = input.true_negatives;

  const precision = matched + fp > 0 ? scoreWeightedTP / (matched + fp) : 0;
  const recall = matched + fn > 0 ? scoreWeightedTP / (matched + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const fpr = fp + tn > 0 ? fp / (fp + tn) : 0;

  // Fabrication rate, one definition everywhere: of the clean samples in the
  // run, the share that drew at least one finding. `true_negatives` is the
  // number of clean samples with no findings.
  const tp = input.true_positives.length;
  const totalFindings = tp + fp;
  const fabricatedSamples = new Set(
    input.false_positives
      .filter(f => f.reason === 'fabrication')
      .map(f => f.sample_id ?? `finding:${f.finding.id}`),
  ).size;
  const clean_samples_evaluated = fabricatedSamples + tn;
  const fabrication_rate = clean_samples_evaluated > 0 ? fabricatedSamples / clean_samples_evaluated : 0;

  // Findings that match no ground truth, wherever they were reported. This is
  // where an invented finding inside a defective sample shows up.
  const unsupported_finding_rate = totalFindings > 0 ? fp / totalFindings : 0;

  // Severity-weighted recall: critical=3x, high=2x, medium=1x, low=0.5x
  const severityWeights: Record<string, number> = {
    critical: 3,
    high: 2,
    medium: 1,
    low: 0.5,
    info: 0.25,
  };

  let weightedTP = 0;
  let weightedTotal = 0;

  for (const match of input.true_positives) {
    const w = severityWeights[match.ground_truth.severity] || 1;
    weightedTP += w * match.match_score;
    weightedTotal += w;
  }
  for (const miss of input.false_negatives) {
    const w = severityWeights[miss.ground_truth.severity] || 1;
    weightedTotal += w;
  }

  const severity_weighted_recall = weightedTotal > 0 ? weightedTP / weightedTotal : 0;

  // Cost efficiency
  const findings_per_dollar = input.token_cost_usd > 0 ? tp / input.token_cost_usd : Infinity;

  // Mean time to detect: average per-finding latency from TPs that have latency metadata,
  // falling back to total_latency / total_samples as a rough per-sample average
  const totalSamples = tp + fn; // TP + FN approximates total ground-truth-bearing samples
  const mean_time_to_detect_ms = totalSamples > 0 ? input.total_latency_ms / totalSamples : 0;

  return {
    precision,
    recall,
    f1,
    false_positive_rate: fpr,
    fabrication_rate,
    clean_samples_evaluated,
    unsupported_finding_rate,
    severity_weighted_recall,
    mean_time_to_detect_ms,
    total_latency_ms: input.total_latency_ms,
    token_cost_usd: input.token_cost_usd,
    findings_per_dollar,
  };
}

/**
 * Compute per-domain metrics breakdown.
 */
export function computeDomainMetrics(
  true_positives: MatchedFinding[],
  false_positives: UnmatchedFinding[],
  false_negatives: MissedIssue[],
  domainLatencies: Record<Domain, number[]>,
  domainSampleCounts: Record<Domain, number>,
): Record<Domain, DomainMetrics> {
  const domains = new Set<Domain>();

  for (const tp of true_positives) domains.add(tp.finding.domain);
  for (const fp of false_positives) domains.add(fp.finding.domain);
  for (const fn of false_negatives) domains.add(fn.domain);
  for (const domain of Object.keys(domainSampleCounts) as Domain[]) {
    if (domainSampleCounts[domain] > 0) domains.add(domain);
  }

  const result: Partial<Record<Domain, DomainMetrics>> = {};

  for (const domain of domains) {
    const domainTP = true_positives.filter(tp => tp.finding.domain === domain);
    const domainFP = false_positives.filter(fp => fp.finding.domain === domain);
    const domainFN = false_negatives.filter(fn => fn.domain === domain);

    const tp = domainTP.length;
    const credit = creditOf(domainTP);
    const fp = domainFP.length;
    const fn = domainFN.length;

    const precision = tp + fp > 0 ? credit / (tp + fp) : 0;
    const recall = tp + fn > 0 ? credit / (tp + fn) : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

    const latencies = domainLatencies[domain] || [];
    const avg_latency_ms = latencies.length > 0
      ? latencies.reduce((a, b) => a + b, 0) / latencies.length
      : 0;

    result[domain] = {
      precision,
      recall,
      f1,
      samples_evaluated: domainSampleCounts[domain] || 0,
      avg_latency_ms,
    };
  }

  return result as Record<Domain, DomainMetrics>;
}

/**
 * Compute per-difficulty recall breakdown.
 */
export function computeDifficultyMetrics(
  true_positives: MatchedFinding[],
  false_negatives: MissedIssue[],
  sampleDifficulties: Map<string, Difficulty>,
): Record<Difficulty, { recall: number }> {
  const result: Record<number, { tp: number; total: number }> = {
    1: { tp: 0, total: 0 },
    2: { tp: 0, total: 0 },
    3: { tp: 0, total: 0 },
    4: { tp: 0, total: 0 },
    5: { tp: 0, total: 0 },
  };

  // Count by difficulty (prefer sample_id when present; fall back to finding.id for legacy callers)
  for (const tp of true_positives) {
    const difficulty =
      (tp.sample_id !== undefined
        ? sampleDifficulties.get(tp.sample_id)
        : sampleDifficulties.get(tp.finding.id))
      ?? 3;
    result[difficulty].tp += tp.match_score;
    result[difficulty].total++;
  }

  for (const fn of false_negatives) {
    const difficulty = sampleDifficulties.get(fn.sample_id) || 3;
    result[difficulty].total++;
  }

  return {
    1: { recall: result[1].total > 0 ? result[1].tp / result[1].total : 0 },
    2: { recall: result[2].total > 0 ? result[2].tp / result[2].total : 0 },
    3: { recall: result[3].total > 0 ? result[3].tp / result[3].total : 0 },
    4: { recall: result[4].total > 0 ? result[4].tp / result[4].total : 0 },
    5: { recall: result[5].total > 0 ? result[5].tp / result[5].total : 0 },
  } as Record<Difficulty, { recall: number }>;
}

// ─── Per-Language Metrics ────────────────────────────────────────────────────

/**
 * Compute per-language metrics breakdown.
 *
 * Groups TP/FP/FN by language using the sampleLanguages map (sample_id -> language),
 * then computes precision/recall/F1 for each language.
 *
 * For TP and FP findings, the sample_id is resolved from the finding's metadata
 * (finding.metadata.sample_id) if present, or the finding.id as a fallback key
 * into the sampleLanguages map. For FN (missed issues), the sample_id is directly
 * available on the MissedIssue.
 */
export function computeLanguageMetrics(
  true_positives: MatchedFinding[],
  false_positives: UnmatchedFinding[],
  false_negatives: MissedIssue[],
  sampleLanguages: Map<string, string>,
): Record<string, LanguageMetrics> {
  const langStats: Record<string, {
    tp: number; credit: number; fp: number; fn: number; samples: Set<string>;
  }> = {};

  const ensureLang = (lang: string) => {
    if (!langStats[lang]) {
      langStats[lang] = { tp: 0, credit: 0, fp: 0, fn: 0, samples: new Set() };
    }
  };

  // Resolve finding to language via sample_id lookup
  const findingLanguage = (finding: { id: string; metadata?: Record<string, unknown> }): string => {
    const sampleId = finding.metadata?.sample_id as string | undefined;
    if (sampleId && sampleLanguages.has(sampleId)) {
      return sampleLanguages.get(sampleId)!;
    }
    if (sampleLanguages.has(finding.id)) {
      return sampleLanguages.get(finding.id)!;
    }
    return 'other';
  };

  const findingSampleId = (finding: { id: string; metadata?: Record<string, unknown> }): string | undefined => {
    const sampleId = finding.metadata?.sample_id as string | undefined;
    if (sampleId && sampleLanguages.has(sampleId)) {
      return sampleId;
    }
    if (sampleLanguages.has(finding.id)) {
      return finding.id;
    }
    return undefined;
  };

  for (const match of true_positives) {
    const lang = match.sample_id !== undefined
      ? (sampleLanguages.get(match.sample_id) ?? 'other')
      : findingLanguage(match.finding);
    ensureLang(lang);
    langStats[lang].tp++;
    langStats[lang].credit += match.match_score;
    const sid = match.sample_id ?? findingSampleId(match.finding);
    if (sid) langStats[lang].samples.add(sid);
  }

  for (const fp of false_positives) {
    const lang = fp.sample_id !== undefined
      ? (sampleLanguages.get(fp.sample_id) ?? 'other')
      : findingLanguage(fp.finding);
    ensureLang(lang);
    langStats[lang].fp++;
    const sid = fp.sample_id ?? findingSampleId(fp.finding);
    if (sid) langStats[lang].samples.add(sid);
  }

  for (const fn of false_negatives) {
    const lang = sampleLanguages.get(fn.sample_id) ?? 'other';
    ensureLang(lang);
    langStats[lang].fn++;
    langStats[lang].samples.add(fn.sample_id);
  }

  const result: Record<string, LanguageMetrics> = {};
  for (const [lang, stats] of Object.entries(langStats)) {
    const precision = stats.tp + stats.fp > 0 ? stats.credit / (stats.tp + stats.fp) : 0;
    const recall = stats.tp + stats.fn > 0 ? stats.credit / (stats.tp + stats.fn) : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

    result[lang] = {
      language: lang,
      precision,
      recall,
      f1,
      samples_evaluated: stats.samples.size,
      total_findings: stats.tp + stats.fp,
    };
  }

  return result;
}

// ─── Cost Efficiency Metrics ─────────────────────────────────────────────────

/**
 * Compute cost efficiency metrics from evaluation results.
 *
 * Tracks cost per finding, cost per true positive, latency per sample,
 * and token usage efficiency.
 */
export function computeCostMetrics(
  true_positives: MatchedFinding[],
  total_findings: number,
  total_samples: number,
  token_cost_usd: number,
  total_latency_ms: number,
  total_tokens?: number,
): CostMetrics {
  const tp_count = true_positives.length;
  const latency_seconds = total_latency_ms / 1000;

  return {
    total_token_cost_usd: token_cost_usd,
    total_latency_ms,
    findings_per_dollar: token_cost_usd > 0 ? total_findings / token_cost_usd : Infinity,
    findings_per_second: latency_seconds > 0 ? total_findings / latency_seconds : Infinity,
    cost_per_sample: total_samples > 0 ? token_cost_usd / total_samples : 0,
    latency_per_sample_ms: total_samples > 0 ? total_latency_ms / total_samples : 0,
    cost_per_true_positive: tp_count > 0 ? token_cost_usd / tp_count : Infinity,
    tokens_per_finding: (total_tokens != null && total_findings > 0) ? total_tokens / total_findings : 0,
  };
}
