/**
 * Unit tests for harness/src/metrics.ts
 *
 * Covers computeMetrics, computeDomainMetrics, and computeDifficultyMetrics
 * with comprehensive edge-case coverage.
 */

import { describe, it, expect } from 'vitest';
import {
  computeMetrics,
  computeDomainMetrics,
  computeDifficultyMetrics,
  computeLanguageMetrics,
  computeCostMetrics,
  type MetricsInput,
} from '../src/metrics.js';
import type {
  MatchedFinding,
  UnmatchedFinding,
  MissedIssue,
  Finding,
  GroundTruthIssue,
  Severity,
  Domain,
  Difficulty,
} from '../src/types.js';

// ─── Test Data Factories ───────────────────────────────────────────────────

let idCounter = 0;

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  idCounter++;
  return {
    id: `finding-${idCounter}`,
    domain: 'security',
    category: 'sql-injection',
    severity: 'medium',
    confidence: 0.9,
    location: {
      file: 'src/app.ts',
      line_start: 10,
      line_end: 15,
    },
    description: 'Test finding',
    ...overrides,
  };
}

function makeGroundTruth(overrides: Partial<GroundTruthIssue> = {}): GroundTruthIssue {
  return {
    type: 'CWE-89',
    severity: 'medium',
    location: {
      file: 'src/app.ts',
      line_start: 10,
      line_end: 15,
    },
    description: 'SQL injection',
    fix_available: false,
    ...overrides,
  };
}

function makeMatchedFinding(overrides: Partial<MatchedFinding> = {}): MatchedFinding {
  return {
    finding: makeFinding(),
    ground_truth: makeGroundTruth(),
    match_type: 'full',
    match_score: 1.0,
    ...overrides,
  };
}

function makeUnmatchedFinding(overrides: Partial<UnmatchedFinding> = {}): UnmatchedFinding {
  return {
    finding: makeFinding(),
    reason: 'no_ground_truth',
    ...overrides,
  };
}

function makeMissedIssue(overrides: Partial<MissedIssue> = {}): MissedIssue {
  return {
    ground_truth: makeGroundTruth(),
    sample_id: 'sample-001',
    domain: 'security',
    ...overrides,
  };
}

function makeMetricsInput(overrides: Partial<MetricsInput> = {}): MetricsInput {
  return {
    true_positives: [],
    false_positives: [],
    false_negatives: [],
    true_negatives: 0,
    total_latency_ms: 0,
    token_cost_usd: 0,
    ...overrides,
  };
}

// ─── computeMetrics ────────────────────────────────────────────────────────

describe('computeMetrics', () => {
  describe('precision', () => {
    it('should_compute_precision_as_TP_over_TP_plus_FP_when_given_known_values', () => {
      // Arrange: 3 TP, 2 FP => precision = 3/5 = 0.6
      const input = makeMetricsInput({
        true_positives: [makeMatchedFinding(), makeMatchedFinding(), makeMatchedFinding()],
        false_positives: [makeUnmatchedFinding(), makeUnmatchedFinding()],
      });

      // Act
      const metrics = computeMetrics(input);

      // Assert
      expect(metrics.precision).toBeCloseTo(0.6, 5);
    });

    it('should_return_precision_0_when_no_TP_and_all_FP', () => {
      // Arrange: 0 TP, 5 FP => precision = 0/5 = 0
      const input = makeMetricsInput({
        false_positives: Array.from({ length: 5 }, () => makeUnmatchedFinding()),
      });

      // Act
      const metrics = computeMetrics(input);

      // Assert
      expect(metrics.precision).toBe(0);
    });

    it('should_return_precision_1_when_all_TP_and_no_FP', () => {
      // Arrange: 4 TP, 0 FP => precision = 4/4 = 1
      const input = makeMetricsInput({
        true_positives: Array.from({ length: 4 }, () => makeMatchedFinding()),
      });

      // Act
      const metrics = computeMetrics(input);

      // Assert
      expect(metrics.precision).toBe(1);
    });
  });

  describe('recall', () => {
    it('should_compute_recall_as_TP_over_TP_plus_FN_when_given_known_values', () => {
      // Arrange: 2 TP, 3 FN => recall = 2/5 = 0.4
      const input = makeMetricsInput({
        true_positives: [makeMatchedFinding(), makeMatchedFinding()],
        false_negatives: [makeMissedIssue(), makeMissedIssue(), makeMissedIssue()],
      });

      // Act
      const metrics = computeMetrics(input);

      // Assert
      expect(metrics.recall).toBeCloseTo(0.4, 5);
    });

    it('should_return_recall_0_when_no_TP_and_all_FN', () => {
      // Arrange: 0 TP, 3 FN => recall = 0
      const input = makeMetricsInput({
        false_negatives: [makeMissedIssue(), makeMissedIssue(), makeMissedIssue()],
      });

      // Act
      const metrics = computeMetrics(input);

      // Assert
      expect(metrics.recall).toBe(0);
    });

    it('should_return_recall_1_when_all_TP_and_no_FN', () => {
      // Arrange: 3 TP, 0 FN => recall = 1
      const input = makeMetricsInput({
        true_positives: [makeMatchedFinding(), makeMatchedFinding(), makeMatchedFinding()],
      });

      // Act
      const metrics = computeMetrics(input);

      // Assert
      expect(metrics.recall).toBe(1);
    });
  });

  describe('f1', () => {
    it('should_compute_F1_as_harmonic_mean_of_precision_and_recall', () => {
      // Arrange: 3 TP, 1 FP, 1 FN
      // precision = 3/4 = 0.75, recall = 3/4 = 0.75
      // F1 = 2*0.75*0.75 / (0.75+0.75) = 0.75
      const input = makeMetricsInput({
        true_positives: [makeMatchedFinding(), makeMatchedFinding(), makeMatchedFinding()],
        false_positives: [makeUnmatchedFinding()],
        false_negatives: [makeMissedIssue()],
      });

      // Act
      const metrics = computeMetrics(input);

      // Assert
      expect(metrics.f1).toBeCloseTo(0.75, 5);
    });

    it('should_compute_F1_correctly_when_precision_and_recall_differ', () => {
      // Arrange: 2 TP, 2 FP, 3 FN
      // precision = 2/4 = 0.5, recall = 2/5 = 0.4
      // F1 = 2*0.5*0.4 / (0.5+0.4) = 0.4/0.9 = 0.4444...
      const input = makeMetricsInput({
        true_positives: [makeMatchedFinding(), makeMatchedFinding()],
        false_positives: [makeUnmatchedFinding(), makeUnmatchedFinding()],
        false_negatives: [makeMissedIssue(), makeMissedIssue(), makeMissedIssue()],
      });

      // Act
      const metrics = computeMetrics(input);

      // Assert
      const expectedF1 = (2 * 0.5 * 0.4) / (0.5 + 0.4);
      expect(metrics.f1).toBeCloseTo(expectedF1, 5);
    });
  });

  describe('zero division', () => {
    it('should_return_all_zero_metrics_when_all_counts_are_zero', () => {
      // Arrange: no TP, no FP, no FN, no TN
      const input = makeMetricsInput();

      // Act
      const metrics = computeMetrics(input);

      // Assert
      expect(metrics.precision).toBe(0);
      expect(metrics.recall).toBe(0);
      expect(metrics.f1).toBe(0);
      expect(metrics.false_positive_rate).toBe(0);
      expect(metrics.fabrication_rate).toBe(0);
      expect(metrics.severity_weighted_recall).toBe(0);
      expect(metrics.mean_time_to_detect_ms).toBe(0);
      // Verify no NaN or Infinity
      expect(Number.isNaN(metrics.precision)).toBe(false);
      expect(Number.isNaN(metrics.recall)).toBe(false);
      expect(Number.isNaN(metrics.f1)).toBe(false);
      expect(Number.isNaN(metrics.false_positive_rate)).toBe(false);
      expect(Number.isFinite(metrics.precision)).toBe(true);
      expect(Number.isFinite(metrics.recall)).toBe(true);
    });
  });

  describe('perfect scores', () => {
    it('should_return_precision_1_recall_1_F1_1_when_all_are_TP', () => {
      // Arrange: 5 TP, 0 FP, 0 FN
      const input = makeMetricsInput({
        true_positives: Array.from({ length: 5 }, () => makeMatchedFinding()),
      });

      // Act
      const metrics = computeMetrics(input);

      // Assert
      expect(metrics.precision).toBe(1);
      expect(metrics.recall).toBe(1);
      expect(metrics.f1).toBe(1);
    });
  });

  describe('false_positive_rate', () => {
    it('should_compute_FPR_as_FP_over_FP_plus_TN', () => {
      // Arrange: 2 FP, 8 TN => FPR = 2/10 = 0.2
      const input = makeMetricsInput({
        false_positives: [makeUnmatchedFinding(), makeUnmatchedFinding()],
        true_negatives: 8,
      });

      // Act
      const metrics = computeMetrics(input);

      // Assert
      expect(metrics.false_positive_rate).toBeCloseTo(0.2, 5);
    });

    it('should_return_FPR_0_when_no_FP', () => {
      // Arrange: 0 FP, 10 TN => FPR = 0/10 = 0
      const input = makeMetricsInput({
        true_negatives: 10,
      });

      // Act
      const metrics = computeMetrics(input);

      // Assert
      expect(metrics.false_positive_rate).toBe(0);
    });

    it('should_return_FPR_1_when_all_FP_and_no_TN', () => {
      // Arrange: 5 FP, 0 TN => FPR = 5/5 = 1
      const input = makeMetricsInput({
        false_positives: Array.from({ length: 5 }, () => makeUnmatchedFinding()),
        true_negatives: 0,
      });

      // Act
      const metrics = computeMetrics(input);

      // Assert
      expect(metrics.false_positive_rate).toBe(1);
    });

    it('should_return_FPR_0_when_both_FP_and_TN_are_zero', () => {
      const input = makeMetricsInput();

      const metrics = computeMetrics(input);

      expect(metrics.false_positive_rate).toBe(0);
    });
  });

  describe('fabrication_rate', () => {
    it('should_compute_fabrication_rate_as_clean_samples_with_findings_over_clean_samples', () => {
      // Arrange: 4 clean samples. One drew two findings, three drew none.
      // fabrication_rate = 1 / 4, however many findings the one sample drew.
      const input = makeMetricsInput({
        true_positives: [makeMatchedFinding(), makeMatchedFinding()],
        false_positives: [
          makeUnmatchedFinding({ reason: 'fabrication', sample_id: 'clean-1' }),
          makeUnmatchedFinding({ reason: 'fabrication', sample_id: 'clean-1' }),
          makeUnmatchedFinding({ reason: 'no_ground_truth', sample_id: 'buggy-1' }),
        ],
        true_negatives: 3,
      });

      const metrics = computeMetrics(input);

      expect(metrics.clean_samples_evaluated).toBe(4);
      expect(metrics.fabrication_rate).toBeCloseTo(0.25, 5);
    });

    it('should_count_invented_findings_in_defective_samples_as_unsupported', () => {
      // 2 TP and 3 FP, none on a clean sample: fabrication 0, unsupported 3/5
      const input = makeMetricsInput({
        true_positives: [makeMatchedFinding(), makeMatchedFinding()],
        false_positives: [
          makeUnmatchedFinding({ reason: 'no_ground_truth', sample_id: 'buggy-1' }),
          makeUnmatchedFinding({ reason: 'wrong_type', sample_id: 'buggy-1' }),
          makeUnmatchedFinding({ reason: 'no_ground_truth', sample_id: 'buggy-2' }),
        ],
        true_negatives: 5,
      });

      const metrics = computeMetrics(input);

      expect(metrics.fabrication_rate).toBe(0);
      expect(metrics.unsupported_finding_rate).toBeCloseTo(0.6, 5);
    });

    it('should_report_zero_clean_samples_when_fabrication_was_not_measured', () => {
      const metrics = computeMetrics(makeMetricsInput({ true_positives: [makeMatchedFinding()] }));
      expect(metrics.clean_samples_evaluated).toBe(0);
      expect(metrics.fabrication_rate).toBe(0);
    });

    it('should_return_fabrication_rate_0_when_no_fabrications', () => {
      const input = makeMetricsInput({
        true_positives: [makeMatchedFinding()],
        false_positives: [makeUnmatchedFinding({ reason: 'wrong_type' })],
      });

      const metrics = computeMetrics(input);

      expect(metrics.fabrication_rate).toBe(0);
    });

    it('should_return_fabrication_rate_0_when_no_findings_at_all', () => {
      const input = makeMetricsInput();

      const metrics = computeMetrics(input);

      expect(metrics.fabrication_rate).toBe(0);
    });

    it('should_compute_high_fabrication_rate_when_all_FP_are_fabrications', () => {
      // Arrange: 0 TP, 3 fabrication FP => fabrication_rate = 3/3 = 1.0
      const input = makeMetricsInput({
        false_positives: Array.from({ length: 3 }, () =>
          makeUnmatchedFinding({ reason: 'fabrication' }),
        ),
      });

      const metrics = computeMetrics(input);

      expect(metrics.fabrication_rate).toBe(1);
    });
  });

  describe('severity_weighted_recall', () => {
    it('should_weight_critical_3x_high_2x_medium_1x_low_0.5x_info_0.25x', () => {
      // Arrange: 1 critical TP (match_score=1), 1 high FN
      // weightedTP = 3*1 = 3
      // weightedTotal = 3 + 2 = 5
      // severity_weighted_recall = 3/5 = 0.6
      const input = makeMetricsInput({
        true_positives: [
          makeMatchedFinding({
            ground_truth: makeGroundTruth({ severity: 'critical' }),
            match_score: 1.0,
          }),
        ],
        false_negatives: [
          makeMissedIssue({
            ground_truth: makeGroundTruth({ severity: 'high' }),
          }),
        ],
      });

      const metrics = computeMetrics(input);

      expect(metrics.severity_weighted_recall).toBeCloseTo(0.6, 5);
    });

    it('should_use_match_score_in_weighted_TP_calculation', () => {
      // Arrange: 1 critical TP with match_score=0.5
      // weightedTP = 3 * 0.5 = 1.5
      // weightedTotal = 3
      // severity_weighted_recall = 1.5/3 = 0.5
      const input = makeMetricsInput({
        true_positives: [
          makeMatchedFinding({
            ground_truth: makeGroundTruth({ severity: 'critical' }),
            match_score: 0.5,
          }),
        ],
      });

      const metrics = computeMetrics(input);

      expect(metrics.severity_weighted_recall).toBeCloseTo(0.5, 5);
    });

    it('should_handle_all_severity_levels_together', () => {
      // Arrange: 1 of each severity as TP (all match_score=1), no FN
      // weightedTP = 3 + 2 + 1 + 0.5 + 0.25 = 6.75
      // weightedTotal = 6.75
      // severity_weighted_recall = 1.0
      const input = makeMetricsInput({
        true_positives: [
          makeMatchedFinding({
            ground_truth: makeGroundTruth({ severity: 'critical' }),
            match_score: 1.0,
          }),
          makeMatchedFinding({
            ground_truth: makeGroundTruth({ severity: 'high' }),
            match_score: 1.0,
          }),
          makeMatchedFinding({
            ground_truth: makeGroundTruth({ severity: 'medium' }),
            match_score: 1.0,
          }),
          makeMatchedFinding({
            ground_truth: makeGroundTruth({ severity: 'low' }),
            match_score: 1.0,
          }),
          makeMatchedFinding({
            ground_truth: makeGroundTruth({ severity: 'info' }),
            match_score: 1.0,
          }),
        ],
      });

      const metrics = computeMetrics(input);

      expect(metrics.severity_weighted_recall).toBeCloseTo(1.0, 5);
    });

    it('should_weight_missed_critical_issues_more_heavily', () => {
      // Arrange: 1 low TP (match_score=1), 1 critical FN
      // weightedTP = 0.5 * 1 = 0.5
      // weightedTotal = 0.5 + 3 = 3.5
      // severity_weighted_recall = 0.5/3.5 = ~0.1429
      const input = makeMetricsInput({
        true_positives: [
          makeMatchedFinding({
            ground_truth: makeGroundTruth({ severity: 'low' }),
            match_score: 1.0,
          }),
        ],
        false_negatives: [
          makeMissedIssue({
            ground_truth: makeGroundTruth({ severity: 'critical' }),
          }),
        ],
      });

      const metrics = computeMetrics(input);

      expect(metrics.severity_weighted_recall).toBeCloseTo(0.5 / 3.5, 5);
    });

    it('should_return_0_when_no_issues_exist', () => {
      const input = makeMetricsInput();

      const metrics = computeMetrics(input);

      expect(metrics.severity_weighted_recall).toBe(0);
    });
  });

  describe('findings_per_dollar', () => {
    it('should_compute_findings_per_dollar_with_known_token_costs', () => {
      // Arrange: 4 TP, cost = $2.00 => findings_per_dollar = 2.0
      const input = makeMetricsInput({
        true_positives: Array.from({ length: 4 }, () => makeMatchedFinding()),
        token_cost_usd: 2.0,
      });

      const metrics = computeMetrics(input);

      expect(metrics.findings_per_dollar).toBeCloseTo(2.0, 5);
    });

    it('should_return_Infinity_when_cost_is_0', () => {
      // Arrange: 3 TP, cost = $0 => Infinity
      const input = makeMetricsInput({
        true_positives: [makeMatchedFinding(), makeMatchedFinding(), makeMatchedFinding()],
        token_cost_usd: 0,
      });

      const metrics = computeMetrics(input);

      expect(metrics.findings_per_dollar).toBe(Infinity);
    });

    it('should_only_count_TP_not_FP_in_findings_per_dollar', () => {
      // Arrange: 2 TP, 5 FP, cost = $1.00 => findings_per_dollar = 2.0
      const input = makeMetricsInput({
        true_positives: [makeMatchedFinding(), makeMatchedFinding()],
        false_positives: Array.from({ length: 5 }, () => makeUnmatchedFinding()),
        token_cost_usd: 1.0,
      });

      const metrics = computeMetrics(input);

      expect(metrics.findings_per_dollar).toBeCloseTo(2.0, 5);
    });
  });

  describe('mean_time_to_detect_ms', () => {
    it('should_compute_average_latency_per_true_positive', () => {
      // Arrange: 4 TP, total_latency_ms = 1000 => 250ms per TP
      const input = makeMetricsInput({
        true_positives: Array.from({ length: 4 }, () => makeMatchedFinding()),
        total_latency_ms: 1000,
      });

      const metrics = computeMetrics(input);

      expect(metrics.mean_time_to_detect_ms).toBeCloseTo(250, 5);
    });

    it('should_return_0_when_no_TP', () => {
      const input = makeMetricsInput({
        total_latency_ms: 500,
      });

      const metrics = computeMetrics(input);

      expect(metrics.mean_time_to_detect_ms).toBe(0);
    });
  });

  describe('passthrough fields', () => {
    it('should_pass_through_total_latency_ms_and_token_cost_usd', () => {
      const input = makeMetricsInput({
        total_latency_ms: 1234,
        token_cost_usd: 5.67,
      });

      const metrics = computeMetrics(input);

      expect(metrics.total_latency_ms).toBe(1234);
      expect(metrics.token_cost_usd).toBe(5.67);
    });
  });
});

// ─── computeDomainMetrics ──────────────────────────────────────────────────

describe('computeDomainMetrics', () => {
  it('should_compute_correct_metrics_for_single_domain', () => {
    // Arrange: security domain — 2 TP, 1 FP, 1 FN
    // precision = 2/3, recall = 2/3, F1 = 2/3
    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ domain: 'security' }) }),
      makeMatchedFinding({ finding: makeFinding({ domain: 'security' }) }),
    ];
    const fps: UnmatchedFinding[] = [
      makeUnmatchedFinding({ finding: makeFinding({ domain: 'security' }) }),
    ];
    const fns: MissedIssue[] = [
      makeMissedIssue({ domain: 'security' }),
    ];
    const latencies: Record<Domain, number[]> = { security: [100, 200, 300] } as Record<Domain, number[]>;
    const sampleCounts: Record<Domain, number> = { security: 5 } as Record<Domain, number>;

    // Act
    const result = computeDomainMetrics(tps, fps, fns, latencies, sampleCounts);

    // Assert
    expect(result.security).toBeDefined();
    expect(result.security.precision).toBeCloseTo(2 / 3, 5);
    expect(result.security.recall).toBeCloseTo(2 / 3, 5);
    expect(result.security.f1).toBeCloseTo(2 / 3, 5);
    expect(result.security.samples_evaluated).toBe(5);
    expect(result.security.avg_latency_ms).toBeCloseTo(200, 5);
  });

  it('should_compute_separate_metrics_for_multiple_domains', () => {
    // Arrange: 2 security TP, 1 defects TP, 1 defects FP
    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ domain: 'security' }) }),
      makeMatchedFinding({ finding: makeFinding({ domain: 'security' }) }),
      makeMatchedFinding({ finding: makeFinding({ domain: 'defects' }) }),
    ];
    const fps: UnmatchedFinding[] = [
      makeUnmatchedFinding({ finding: makeFinding({ domain: 'defects' }) }),
    ];
    const fns: MissedIssue[] = [
      makeMissedIssue({ domain: 'security' }),
    ];
    const latencies = {
      security: [100],
      defects: [200, 400],
    } as Record<Domain, number[]>;
    const sampleCounts = {
      security: 3,
      defects: 2,
    } as Record<Domain, number>;

    // Act
    const result = computeDomainMetrics(tps, fps, fns, latencies, sampleCounts);

    // Assert — security: 2 TP, 0 FP, 1 FN
    expect(result.security.precision).toBe(1); // 2/(2+0)
    expect(result.security.recall).toBeCloseTo(2 / 3, 5); // 2/(2+1)
    expect(result.security.samples_evaluated).toBe(3);
    expect(result.security.avg_latency_ms).toBeCloseTo(100, 5);

    // Assert — defects: 1 TP, 1 FP, 0 FN
    expect(result.defects.precision).toBeCloseTo(0.5, 5); // 1/(1+1)
    expect(result.defects.recall).toBe(1); // 1/(1+0)
    expect(result.defects.samples_evaluated).toBe(2);
    expect(result.defects.avg_latency_ms).toBeCloseTo(300, 5);
  });

  it('should_return_precision_1_when_domain_has_no_FP_and_some_TP', () => {
    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ domain: 'security' }) }),
    ];
    const fps: UnmatchedFinding[] = [];
    const fns: MissedIssue[] = [];
    const latencies = { security: [50] } as Record<Domain, number[]>;
    const sampleCounts = { security: 1 } as Record<Domain, number>;

    const result = computeDomainMetrics(tps, fps, fns, latencies, sampleCounts);

    expect(result.security.precision).toBe(1);
  });

  it('should_return_precision_0_and_recall_0_when_domain_has_no_TP', () => {
    const tps: MatchedFinding[] = [];
    const fps: UnmatchedFinding[] = [
      makeUnmatchedFinding({ finding: makeFinding({ domain: 'security' }) }),
    ];
    const fns: MissedIssue[] = [
      makeMissedIssue({ domain: 'security' }),
    ];
    const latencies = { security: [] } as Record<Domain, number[]>;
    const sampleCounts = { security: 2 } as Record<Domain, number>;

    const result = computeDomainMetrics(tps, fps, fns, latencies, sampleCounts);

    expect(result.security.precision).toBe(0); // 0/(0+1)
    expect(result.security.recall).toBe(0); // 0/(0+1)
    expect(result.security.f1).toBe(0);
  });

  it('should_filter_FN_by_domain_not_inflate_across_domains', () => {
    // Arrange: security TP, defects FP; FN only in "defects"
    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ domain: 'security' }) }),
    ];
    const fps: UnmatchedFinding[] = [
      makeUnmatchedFinding({ finding: makeFinding({ domain: 'defects' }) }),
    ];
    const fns: MissedIssue[] = [
      makeMissedIssue({ domain: 'defects' }),
      makeMissedIssue({ domain: 'defects' }),
    ];
    const latencies = {
      security: [100],
      defects: [200],
    } as Record<Domain, number[]>;
    const sampleCounts = {
      security: 1,
      defects: 3,
    } as Record<Domain, number>;

    const result = computeDomainMetrics(tps, fps, fns, latencies, sampleCounts);

    // security should not see the defects FNs
    expect(result.security.recall).toBe(1); // 1/(1+0)
    // defects has 0 TP, 1 FP, 2 FN
    expect(result.defects.recall).toBe(0); // 0/(0+2)
    expect(result.defects.precision).toBe(0); // 0/(0+1)
  });

  it('should_compute_avg_latency_ms_per_domain', () => {
    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ domain: 'security' }) }),
    ];
    const fps: UnmatchedFinding[] = [];
    const fns: MissedIssue[] = [];
    const latencies = { security: [100, 200, 300, 400] } as Record<Domain, number[]>;
    const sampleCounts = { security: 4 } as Record<Domain, number>;

    const result = computeDomainMetrics(tps, fps, fns, latencies, sampleCounts);

    expect(result.security.avg_latency_ms).toBeCloseTo(250, 5);
  });

  it('should_return_avg_latency_0_when_no_latencies_recorded', () => {
    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ domain: 'security' }) }),
    ];
    const fps: UnmatchedFinding[] = [];
    const fns: MissedIssue[] = [];
    const latencies = {} as Record<Domain, number[]>;
    const sampleCounts = { security: 1 } as Record<Domain, number>;

    const result = computeDomainMetrics(tps, fps, fns, latencies, sampleCounts);

    expect(result.security.avg_latency_ms).toBe(0);
  });

  it('should_return_samples_evaluated_from_sampleCounts', () => {
    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ domain: 'security' }) }),
    ];
    const fps: UnmatchedFinding[] = [];
    const fns: MissedIssue[] = [];
    const latencies = { security: [] } as Record<Domain, number[]>;
    const sampleCounts = { security: 42 } as Record<Domain, number>;

    const result = computeDomainMetrics(tps, fps, fns, latencies, sampleCounts);

    expect(result.security.samples_evaluated).toBe(42);
  });

  it('should_return_samples_evaluated_0_when_domain_not_in_sampleCounts', () => {
    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ domain: 'security' }) }),
    ];
    const fps: UnmatchedFinding[] = [];
    const fns: MissedIssue[] = [];
    const latencies = {} as Record<Domain, number[]>;
    const sampleCounts = {} as Record<Domain, number>;

    const result = computeDomainMetrics(tps, fps, fns, latencies, sampleCounts);

    expect(result.security.samples_evaluated).toBe(0);
  });

  it('should_include_domains_with_zero_findings_when_only_FNs_or_samples_exist', () => {
    const tps: MatchedFinding[] = [];
    const fps: UnmatchedFinding[] = [];
    const fns: MissedIssue[] = [makeMissedIssue({ domain: 'defects' })];
    const latencies = {
      defects: [120],
      security: [80],
    } as Record<Domain, number[]>;
    const sampleCounts = {
      defects: 2,
      security: 1,
    } as Record<Domain, number>;

    const result = computeDomainMetrics(tps, fps, fns, latencies, sampleCounts);

    expect(result.defects).toBeDefined();
    expect(result.defects.recall).toBe(0);
    expect(result.defects.samples_evaluated).toBe(2);
    expect(result.defects.avg_latency_ms).toBeCloseTo(120, 5);
    expect(result.security).toBeDefined();
    expect(result.security.samples_evaluated).toBe(1);
    expect(result.security.avg_latency_ms).toBeCloseTo(80, 5);
  });
});

// ─── computeDifficultyMetrics ──────────────────────────────────────────────

describe('computeDifficultyMetrics', () => {
  it('should_compute_recall_by_difficulty_level', () => {
    // Arrange: difficulty 1 has 2 TP, 1 FN => recall = 2/3
    //          difficulty 3 has 1 TP, 0 FN => recall = 1.0
    const difficulties = new Map<string, Difficulty>();
    const tp1a = makeMatchedFinding({ finding: makeFinding({ id: 'tp-d1a' }) });
    const tp1b = makeMatchedFinding({ finding: makeFinding({ id: 'tp-d1b' }) });
    const tp3 = makeMatchedFinding({ finding: makeFinding({ id: 'tp-d3' }) });

    difficulties.set('tp-d1a', 1);
    difficulties.set('tp-d1b', 1);
    difficulties.set('tp-d3', 3);

    const fn1 = makeMissedIssue({ sample_id: 'fn-d1' });
    difficulties.set('fn-d1', 1);

    // Act
    const result = computeDifficultyMetrics([tp1a, tp1b, tp3], [fn1], difficulties);

    // Assert
    expect(result[1].recall).toBeCloseTo(2 / 3, 5);
    expect(result[2].recall).toBe(0); // no samples at difficulty 2
    expect(result[3].recall).toBe(1.0);
    expect(result[4].recall).toBe(0);
    expect(result[5].recall).toBe(0);
  });

  it('should_default_difficulty_to_3_for_unknown_samples', () => {
    // Arrange: TP with unknown id => defaults to difficulty 3
    const tp = makeMatchedFinding({ finding: makeFinding({ id: 'unknown-id' }) });
    const difficulties = new Map<string, Difficulty>();
    // Do NOT set difficulty for 'unknown-id'

    // Act
    const result = computeDifficultyMetrics([tp], [], difficulties);

    // Assert — should fall into difficulty 3
    expect(result[3].recall).toBe(1.0);
    expect(result[1].recall).toBe(0);
  });

  it('should_return_recall_1_when_all_TP_at_difficulty_1', () => {
    const difficulties = new Map<string, Difficulty>();
    const tps = Array.from({ length: 3 }, (_, i) => {
      const finding = makeFinding({ id: `d1-tp-${i}` });
      difficulties.set(`d1-tp-${i}`, 1);
      return makeMatchedFinding({ finding });
    });

    const result = computeDifficultyMetrics(tps, [], difficulties);

    expect(result[1].recall).toBe(1.0);
  });

  it('should_return_recall_0_when_all_FN_at_difficulty_5', () => {
    const difficulties = new Map<string, Difficulty>();
    const fns = Array.from({ length: 3 }, (_, i) => {
      const fn = makeMissedIssue({ sample_id: `d5-fn-${i}` });
      difficulties.set(`d5-fn-${i}`, 5);
      return fn;
    });

    const result = computeDifficultyMetrics([], fns, difficulties);

    expect(result[5].recall).toBe(0);
    // total at level 5 is 3, tp is 0 => 0/3 = 0
  });

  it('should_handle_mixed_difficulties_correctly', () => {
    const difficulties = new Map<string, Difficulty>();

    // Difficulty 2: 1 TP, 1 FN => recall = 0.5
    const tp2 = makeMatchedFinding({ finding: makeFinding({ id: 'mix-tp2' }) });
    difficulties.set('mix-tp2', 2);
    const fn2 = makeMissedIssue({ sample_id: 'mix-fn2' });
    difficulties.set('mix-fn2', 2);

    // Difficulty 4: 3 TP, 1 FN => recall = 0.75
    const tp4s = Array.from({ length: 3 }, (_, i) => {
      const f = makeFinding({ id: `mix-tp4-${i}` });
      difficulties.set(`mix-tp4-${i}`, 4);
      return makeMatchedFinding({ finding: f });
    });
    const fn4 = makeMissedIssue({ sample_id: 'mix-fn4' });
    difficulties.set('mix-fn4', 4);

    const result = computeDifficultyMetrics([tp2, ...tp4s], [fn2, fn4], difficulties);

    expect(result[1].recall).toBe(0);
    expect(result[2].recall).toBeCloseTo(0.5, 5);
    expect(result[3].recall).toBe(0);
    expect(result[4].recall).toBeCloseTo(0.75, 5);
    expect(result[5].recall).toBe(0);
  });

  it('should_return_all_zeros_when_given_empty_arrays', () => {
    const difficulties = new Map<string, Difficulty>();

    const result = computeDifficultyMetrics([], [], difficulties);

    expect(result[1].recall).toBe(0);
    expect(result[2].recall).toBe(0);
    expect(result[3].recall).toBe(0);
    expect(result[4].recall).toBe(0);
    expect(result[5].recall).toBe(0);
  });

  it('should_resolve_TP_difficulty_via_sample_id_when_finding_ids_repeat', () => {
    const difficulties = new Map<string, Difficulty>([
      ['sample-easy', 1],
      ['sample-hard', 5],
    ]);
    const tpEasy = makeMatchedFinding({
      sample_id: 'sample-easy',
      finding: makeFinding({ id: 'generic-finding-1' }),
    });
    const tpHard = makeMatchedFinding({
      sample_id: 'sample-hard',
      finding: makeFinding({ id: 'generic-finding-1' }),
    });
    const fnHard = makeMissedIssue({ sample_id: 'sample-hard' });

    const result = computeDifficultyMetrics([tpEasy, tpHard], [fnHard], difficulties);

    expect(result[1].recall).toBe(1);
    expect(result[3].recall).toBe(0);
    expect(result[5].recall).toBeCloseTo(0.5, 5);
  });
});

// ─── Edge Cases ────────────────────────────────────────────────────────────

describe('Edge Cases', () => {
  it('should_handle_empty_arrays_for_all_inputs', () => {
    const input = makeMetricsInput();

    const metrics = computeMetrics(input);

    expect(metrics.precision).toBe(0);
    expect(metrics.recall).toBe(0);
    expect(metrics.f1).toBe(0);
    expect(metrics.false_positive_rate).toBe(0);
    expect(metrics.fabrication_rate).toBe(0);
    expect(metrics.severity_weighted_recall).toBe(0);
    expect(metrics.mean_time_to_detect_ms).toBe(0);
    expect(metrics.findings_per_dollar).toBe(Infinity);
  });

  it('should_handle_single_element_arrays', () => {
    const input = makeMetricsInput({
      true_positives: [makeMatchedFinding()],
      false_positives: [makeUnmatchedFinding()],
      false_negatives: [makeMissedIssue()],
      true_negatives: 1,
      total_latency_ms: 100,
      token_cost_usd: 0.5,
    });

    const metrics = computeMetrics(input);

    // 1 TP, 1 FP => precision = 0.5
    expect(metrics.precision).toBeCloseTo(0.5, 5);
    // 1 TP, 1 FN => recall = 0.5
    expect(metrics.recall).toBeCloseTo(0.5, 5);
    // F1 = 2*0.5*0.5 / (0.5+0.5) = 0.5
    expect(metrics.f1).toBeCloseTo(0.5, 5);
    // FPR = 1 / (1+1) = 0.5
    expect(metrics.false_positive_rate).toBeCloseTo(0.5, 5);
    // mean_time = 100 / (1 TP + 1 FN) = 50
    expect(metrics.mean_time_to_detect_ms).toBeCloseTo(50, 5);
    // findings_per_dollar = 1 / 0.5 = 2
    expect(metrics.findings_per_dollar).toBeCloseTo(2, 5);
  });

  it('should_handle_large_numbers_of_findings', () => {
    const count = 1000;
    const input = makeMetricsInput({
      true_positives: Array.from({ length: count }, () => makeMatchedFinding()),
      false_positives: Array.from({ length: count }, () => makeUnmatchedFinding()),
      false_negatives: Array.from({ length: count }, () => makeMissedIssue()),
      true_negatives: count,
      total_latency_ms: 50000,
      token_cost_usd: 10.0,
    });

    const metrics = computeMetrics(input);

    // precision = 1000/2000 = 0.5
    expect(metrics.precision).toBeCloseTo(0.5, 5);
    // recall = 1000/2000 = 0.5
    expect(metrics.recall).toBeCloseTo(0.5, 5);
    // F1 = 0.5
    expect(metrics.f1).toBeCloseTo(0.5, 5);
    // FPR = 1000/2000 = 0.5
    expect(metrics.false_positive_rate).toBeCloseTo(0.5, 5);
    // mean_time = 50000 / (1000 TP + 1000 FN) = 25
    expect(metrics.mean_time_to_detect_ms).toBeCloseTo(25, 5);
    // findings_per_dollar = 1000/10 = 100
    expect(metrics.findings_per_dollar).toBeCloseTo(100, 5);
  });

  it('should_use_match_score_in_severity_weighted_recall_not_just_count', () => {
    // Arrange: 2 critical TP with different match_scores
    // TP1: critical, match_score=1.0 => weighted contribution = 3 * 1.0 = 3
    // TP2: critical, match_score=0.5 => weighted contribution = 3 * 0.5 = 1.5
    // total weighted TP = 4.5, total weighted = 6
    // severity_weighted_recall = 4.5/6 = 0.75
    const input = makeMetricsInput({
      true_positives: [
        makeMatchedFinding({
          ground_truth: makeGroundTruth({ severity: 'critical' }),
          match_score: 1.0,
        }),
        makeMatchedFinding({
          ground_truth: makeGroundTruth({ severity: 'critical' }),
          match_score: 0.5,
        }),
      ],
    });

    const metrics = computeMetrics(input);

    expect(metrics.severity_weighted_recall).toBeCloseTo(0.75, 5);
  });

  it('should_handle_findings_per_dollar_as_Infinity_with_zero_cost_and_zero_TP', () => {
    // 0 TP, 0 cost => code does tp / cost => 0/0 but cost check is first
    // token_cost_usd > 0 is false, so returns Infinity
    const input = makeMetricsInput({
      token_cost_usd: 0,
    });

    const metrics = computeMetrics(input);

    expect(metrics.findings_per_dollar).toBe(Infinity);
  });

  it('should_compute_domain_metrics_correctly_with_empty_inputs', () => {
    const result = computeDomainMetrics(
      [],
      [],
      [],
      {} as Record<Domain, number[]>,
      {} as Record<Domain, number>,
    );

    // No domains detected => empty result
    expect(Object.keys(result)).toHaveLength(0);
  });

  it('should_compute_difficulty_metrics_with_all_FN_defaulting_to_difficulty_3', () => {
    // FN with unknown sample_id defaults to difficulty 3
    const difficulties = new Map<string, Difficulty>();
    const fns = [
      makeMissedIssue({ sample_id: 'unknown-1' }),
      makeMissedIssue({ sample_id: 'unknown-2' }),
    ];

    const result = computeDifficultyMetrics([], fns, difficulties);

    expect(result[3].recall).toBe(0); // 0 TP, 2 FN at level 3 => 0/2 = 0
    expect(result[1].recall).toBe(0);
    expect(result[5].recall).toBe(0);
  });
});

// ─── computeLanguageMetrics ────────────────────────────────────────────────

describe('computeLanguageMetrics', () => {
  it('should_compute_correct_metrics_for_single_language_all_findings', () => {
    // Arrange: 3 TP, 1 FP, 1 FN all in typescript
    // precision = 3/4, recall = 3/4, f1 = 3/4
    const sampleLanguages = new Map<string, string>();
    sampleLanguages.set('sample-ts-1', 'typescript');
    sampleLanguages.set('sample-ts-2', 'typescript');

    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ id: 'tp-ts-1', metadata: { sample_id: 'sample-ts-1' } }) }),
      makeMatchedFinding({ finding: makeFinding({ id: 'tp-ts-2', metadata: { sample_id: 'sample-ts-1' } }) }),
      makeMatchedFinding({ finding: makeFinding({ id: 'tp-ts-3', metadata: { sample_id: 'sample-ts-2' } }) }),
    ];
    const fps: UnmatchedFinding[] = [
      makeUnmatchedFinding({ finding: makeFinding({ id: 'fp-ts-1', metadata: { sample_id: 'sample-ts-1' } }) }),
    ];
    const fns: MissedIssue[] = [
      makeMissedIssue({ sample_id: 'sample-ts-2' }),
    ];

    // Act
    const result = computeLanguageMetrics(tps, fps, fns, sampleLanguages);

    // Assert
    expect(result['typescript']).toBeDefined();
    expect(result['typescript'].precision).toBeCloseTo(3 / 4, 5);
    expect(result['typescript'].recall).toBeCloseTo(3 / 4, 5);
    expect(result['typescript'].f1).toBeCloseTo(3 / 4, 5);
    expect(result['typescript'].samples_evaluated).toBe(2);
    expect(result['typescript'].total_findings).toBe(4); // 3 TP + 1 FP
    expect(result['typescript'].language).toBe('typescript');
  });

  it('should_compute_separate_metrics_for_two_languages_with_different_precision_recall', () => {
    // Arrange:
    // typescript: 2 TP, 0 FP, 1 FN => precision=1, recall=2/3
    // python: 1 TP, 2 FP, 0 FN => precision=1/3, recall=1
    const sampleLanguages = new Map<string, string>();
    sampleLanguages.set('s-ts', 'typescript');
    sampleLanguages.set('s-py', 'python');

    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ id: 'tp-ts-a', metadata: { sample_id: 's-ts' } }) }),
      makeMatchedFinding({ finding: makeFinding({ id: 'tp-ts-b', metadata: { sample_id: 's-ts' } }) }),
      makeMatchedFinding({ finding: makeFinding({ id: 'tp-py-a', metadata: { sample_id: 's-py' } }) }),
    ];
    const fps: UnmatchedFinding[] = [
      makeUnmatchedFinding({ finding: makeFinding({ id: 'fp-py-1', metadata: { sample_id: 's-py' } }) }),
      makeUnmatchedFinding({ finding: makeFinding({ id: 'fp-py-2', metadata: { sample_id: 's-py' } }) }),
    ];
    const fns: MissedIssue[] = [
      makeMissedIssue({ sample_id: 's-ts' }),
    ];

    // Act
    const result = computeLanguageMetrics(tps, fps, fns, sampleLanguages);

    // Assert - typescript
    expect(result['typescript'].precision).toBe(1); // 2/(2+0)
    expect(result['typescript'].recall).toBeCloseTo(2 / 3, 5); // 2/(2+1)

    // Assert - python
    expect(result['python'].precision).toBeCloseTo(1 / 3, 5); // 1/(1+2)
    expect(result['python'].recall).toBe(1); // 1/(1+0)
  });

  it('should_return_precision_0_for_language_with_no_TP', () => {
    // Arrange: java has 0 TP, 3 FP, 2 FN
    const sampleLanguages = new Map<string, string>();
    sampleLanguages.set('s-java', 'java');

    const tps: MatchedFinding[] = [];
    const fps: UnmatchedFinding[] = [
      makeUnmatchedFinding({ finding: makeFinding({ id: 'fp-j-1', metadata: { sample_id: 's-java' } }) }),
      makeUnmatchedFinding({ finding: makeFinding({ id: 'fp-j-2', metadata: { sample_id: 's-java' } }) }),
      makeUnmatchedFinding({ finding: makeFinding({ id: 'fp-j-3', metadata: { sample_id: 's-java' } }) }),
    ];
    const fns: MissedIssue[] = [
      makeMissedIssue({ sample_id: 's-java' }),
      makeMissedIssue({ sample_id: 's-java' }),
    ];

    // Act
    const result = computeLanguageMetrics(tps, fps, fns, sampleLanguages);

    // Assert
    expect(result['java'].precision).toBe(0); // 0/(0+3)
    expect(result['java'].recall).toBe(0); // 0/(0+2)
    expect(result['java'].f1).toBe(0);
    expect(result['java'].total_findings).toBe(3); // 3 FP
  });

  it('should_default_to_other_for_unknown_language_findings', () => {
    // Arrange: findings reference sample IDs not in the language map
    const sampleLanguages = new Map<string, string>();
    // Deliberately NOT setting any sample language

    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ id: 'tp-unknown', metadata: { sample_id: 'nonexistent' } }) }),
    ];
    const fps: UnmatchedFinding[] = [];
    const fns: MissedIssue[] = [
      makeMissedIssue({ sample_id: 'also-nonexistent' }),
    ];

    // Act
    const result = computeLanguageMetrics(tps, fps, fns, sampleLanguages);

    // Assert: everything should be bucketed under 'other'
    expect(result['other']).toBeDefined();
    expect(result['other'].precision).toBe(1); // 1/(1+0)
    expect(result['other'].recall).toBeCloseTo(0.5, 5); // 1/(1+1)
    expect(result['other'].language).toBe('other');
  });

  it('should_return_empty_record_when_all_arrays_are_empty', () => {
    const sampleLanguages = new Map<string, string>();

    const result = computeLanguageMetrics([], [], [], sampleLanguages);

    expect(Object.keys(result)).toHaveLength(0);
  });

  it('should_use_finding_id_as_fallback_key_in_sampleLanguages', () => {
    // Arrange: finding.id is directly in the sampleLanguages map (no metadata.sample_id)
    const sampleLanguages = new Map<string, string>();
    sampleLanguages.set('finding-direct', 'go');

    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ id: 'finding-direct' }) }),
    ];

    // Act
    const result = computeLanguageMetrics(tps, [], [], sampleLanguages);

    // Assert
    expect(result['go']).toBeDefined();
    expect(result['go'].precision).toBe(1);
    expect(result['go'].recall).toBe(1);
    expect(result['go'].language).toBe('go');
  });

  it('should_track_sample_count_correctly_across_findings', () => {
    // Arrange: 3 findings from 2 samples in typescript, 1 FN from a third sample
    const sampleLanguages = new Map<string, string>();
    sampleLanguages.set('s1', 'typescript');
    sampleLanguages.set('s2', 'typescript');
    sampleLanguages.set('s3', 'typescript');

    const tps: MatchedFinding[] = [
      makeMatchedFinding({ finding: makeFinding({ id: 'tp1', metadata: { sample_id: 's1' } }) }),
      makeMatchedFinding({ finding: makeFinding({ id: 'tp2', metadata: { sample_id: 's1' } }) }),
      makeMatchedFinding({ finding: makeFinding({ id: 'tp3', metadata: { sample_id: 's2' } }) }),
    ];
    const fns: MissedIssue[] = [
      makeMissedIssue({ sample_id: 's3' }),
    ];

    // Act
    const result = computeLanguageMetrics(tps, [], fns, sampleLanguages);

    // Assert
    expect(result['typescript'].samples_evaluated).toBe(3); // s1, s2, s3
  });

  it('should_attribute_FPs_via_sample_id_even_when_finding_ids_collide_across_languages', () => {
    const sampleLanguages = new Map<string, string>([
      ['s-rust', 'rust'],
      ['s-go', 'go'],
      // Simulates buildFindingSampleMap overwriting colliding finding.id with last sample
      ['generic-finding-1', 'go'],
      ['generic-finding-2', 'go'],
    ]);

    const tps: MatchedFinding[] = [
      makeMatchedFinding({ sample_id: 's-rust', finding: makeFinding({ id: 'generic-finding-1' }) }),
      makeMatchedFinding({ sample_id: 's-go', finding: makeFinding({ id: 'generic-finding-1' }) }),
    ];
    const fps: UnmatchedFinding[] = [
      makeUnmatchedFinding({ sample_id: 's-rust', finding: makeFinding({ id: 'generic-finding-1' }) }),
      makeUnmatchedFinding({ sample_id: 's-rust', finding: makeFinding({ id: 'generic-finding-2' }) }),
      makeUnmatchedFinding({ sample_id: 's-go', finding: makeFinding({ id: 'generic-finding-1' }) }),
    ];

    const result = computeLanguageMetrics(tps, fps, [], sampleLanguages);

    expect(result['rust'].precision).toBeCloseTo(1 / 3, 5);
    expect(result['rust'].total_findings).toBe(3);
    expect(result['go'].precision).toBeCloseTo(0.5, 5);
    expect(result['go'].total_findings).toBe(2);
  });
});

// ─── computeCostMetrics ────────────────────────────────────────────────────

describe('computeCostMetrics', () => {
  it('should_compute_correct_metrics_with_known_costs', () => {
    // Arrange: 5 TP, 10 total findings, 20 samples, $2 cost, 4000ms, 5000 tokens
    const tps: MatchedFinding[] = Array.from({ length: 5 }, () => makeMatchedFinding());

    // Act
    const result = computeCostMetrics(tps, 10, 20, 2.0, 4000, 5000);

    // Assert
    expect(result.total_token_cost_usd).toBe(2.0);
    expect(result.total_latency_ms).toBe(4000);
    expect(result.findings_per_dollar).toBeCloseTo(5.0, 5); // 10/2
    expect(result.findings_per_second).toBeCloseTo(2.5, 5); // 10/4
    expect(result.cost_per_sample).toBeCloseTo(0.1, 5); // 2/20
    expect(result.latency_per_sample_ms).toBeCloseTo(200, 5); // 4000/20
    expect(result.cost_per_true_positive).toBeCloseTo(0.4, 5); // 2/5
    expect(result.tokens_per_finding).toBeCloseTo(500, 5); // 5000/10
  });

  it('should_return_Infinity_findings_per_dollar_when_cost_is_zero', () => {
    const tps: MatchedFinding[] = [makeMatchedFinding()];

    const result = computeCostMetrics(tps, 5, 10, 0, 1000, 100);

    expect(result.findings_per_dollar).toBe(Infinity);
  });

  it('should_return_Infinity_cost_per_true_positive_when_zero_TP', () => {
    const result = computeCostMetrics([], 5, 10, 2.0, 1000, 100);

    expect(result.cost_per_true_positive).toBe(Infinity);
  });

  it('should_return_0_tokens_per_finding_when_total_tokens_is_undefined', () => {
    const tps: MatchedFinding[] = [makeMatchedFinding()];

    const result = computeCostMetrics(tps, 5, 10, 1.0, 1000);

    expect(result.tokens_per_finding).toBe(0);
  });

  it('should_return_0_tokens_per_finding_when_total_findings_is_zero', () => {
    const result = computeCostMetrics([], 0, 10, 1.0, 1000, 500);

    expect(result.tokens_per_finding).toBe(0);
  });

  it('should_return_Infinity_findings_per_second_when_latency_is_zero', () => {
    const tps: MatchedFinding[] = [makeMatchedFinding()];

    const result = computeCostMetrics(tps, 3, 5, 1.0, 0, 100);

    expect(result.findings_per_second).toBe(Infinity);
  });

  it('should_handle_zero_samples_gracefully', () => {
    const tps: MatchedFinding[] = [makeMatchedFinding()];

    const result = computeCostMetrics(tps, 1, 0, 1.0, 1000, 100);

    expect(result.cost_per_sample).toBe(0);
    expect(result.latency_per_sample_ms).toBe(0);
  });

  it('should_passthrough_total_cost_and_latency', () => {
    const result = computeCostMetrics([], 0, 0, 3.50, 12345);

    expect(result.total_token_cost_usd).toBe(3.50);
    expect(result.total_latency_ms).toBe(12345);
  });

  it('should_handle_all_zeros_without_NaN', () => {
    const result = computeCostMetrics([], 0, 0, 0, 0, 0);

    expect(result.findings_per_dollar).toBe(Infinity);
    expect(result.findings_per_second).toBe(Infinity);
    expect(result.cost_per_sample).toBe(0);
    expect(result.latency_per_sample_ms).toBe(0);
    expect(result.cost_per_true_positive).toBe(Infinity);
    expect(result.tokens_per_finding).toBe(0);
    // Verify no NaN
    for (const value of Object.values(result)) {
      expect(Number.isNaN(value)).toBe(false);
    }
  });
});
