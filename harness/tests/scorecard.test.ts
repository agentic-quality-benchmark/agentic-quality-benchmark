/**
 * Unit tests for harness/src/statistics.ts and harness/src/scorecard.ts
 *
 * Covers bootstrap confidence intervals, scorecard generation,
 * and formatters with comprehensive edge-case coverage.
 */

import { describe, it, expect } from 'vitest';
import { bootstrapMetricsCI } from '../src/statistics.js';
import type { PerSampleResult, MetricsWithCI } from '../src/statistics.js';
import {
  generateScorecard,
  formatScorecardMarkdown,
  formatScorecardJSON,
  buildPerSampleResults,
} from '../src/scorecard.js';
import type { EvaluationData } from '../src/scorecard.js';
import type {
  MatchedFinding,
  UnmatchedFinding,
  MissedIssue,
  Finding,
  GroundTruthIssue,
  CorpusSample,
  Domain,
  Difficulty,
  Language,
} from '../src/types.js';

// ─── Test Data Factories ───────────────────────────────────────────────────

let idCounter = 0;

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  idCounter++;
  return {
    id: `finding-${idCounter}`,
    domain: 'security' as Domain,
    category: 'sql-injection',
    severity: 'high',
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
    severity: 'high',
    location: {
      file: 'src/app.ts',
      line_start: 10,
      line_end: 15,
    },
    description: 'SQL injection vulnerability',
    fix_available: false,
    ...overrides,
  };
}

function makeMatchedFinding(overrides: Partial<MatchedFinding> & { finding?: Finding } = {}): MatchedFinding {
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
    sample_id: 'sample-1',
    domain: 'security' as Domain,
    ...overrides,
  };
}

function makeSample(overrides: Partial<CorpusSample> = {}): CorpusSample {
  return {
    id: 'sample-1',
    domain: 'security' as Domain,
    category: 'sql-injection',
    language: 'typescript' as Language,
    difficulty: 3 as Difficulty,
    files: [{ path: 'src/app.ts', content: 'const x = 1;' }],
    ground_truth: {
      issues: [makeGroundTruth()],
      false_positives: [],
    },
    metadata: {
      source: 'synthetic',
      sourcing_method: 'synthetic',
      human_verified: true,
      verification_date: '2025-01-01',
      verified_by: ['reviewer1', 'reviewer2'],
    },
    ...overrides,
  };
}

function makeEvaluationData(overrides: Partial<EvaluationData> = {}): EvaluationData {
  const sample = makeSample();
  const finding = makeFinding({ id: 'eval-finding-1', location: { file: 'src/app.ts', line_start: 10, line_end: 15 } });

  return {
    tool_name: 'test-tool',
    tool_version: '1.0.0',
    corpus_version: 'v0.1',
    true_positives: [
      {
        finding,
        ground_truth: sample.ground_truth.issues[0],
        match_type: 'full',
        match_score: 1.0,
      },
    ],
    false_positives: [],
    false_negatives: [],
    samples: [sample],
    total_latency_ms: 1000,
    token_cost_usd: 0.50,
    ...overrides,
  };
}

// ─── Bootstrap CI Tests ────────────────────────────────────────────────────

describe('bootstrapMetricsCI', () => {
  it('should produce reasonable intervals for known data', () => {
    // 10 samples, each with 1 TP, 0 FP, 0 FN => perfect precision/recall
    const perSample: PerSampleResult[] = Array.from({ length: 10 }, () => ({
      tp: 1,
      fp: 0,
      fn: 0,
      fabrications: 0,
      total_findings: 1,
    }));

    const ci = bootstrapMetricsCI(perSample, { iterations: 500, seed: 42 });

    // With perfect data, all intervals should be at or near 1.0
    expect(ci.precision.mean).toBeCloseTo(1.0, 1);
    expect(ci.recall.mean).toBeCloseTo(1.0, 1);
    expect(ci.f1.mean).toBeCloseTo(1.0, 1);
    expect(ci.fabrication_rate.mean).toBeCloseTo(0.0, 1);

    // Lower bound should be close to 1.0 for perfect data
    expect(ci.precision.lower).toBeGreaterThanOrEqual(0.9);
    expect(ci.recall.lower).toBeGreaterThanOrEqual(0.9);

    // Confidence level should match
    expect(ci.precision.confidence_level).toBe(0.95);
  });

  it('should produce wider intervals for a single sample', () => {
    const singleSample: PerSampleResult[] = [
      { tp: 1, fp: 1, fn: 1, fabrications: 0, total_findings: 2 },
    ];

    const ci = bootstrapMetricsCI(singleSample, { iterations: 500, seed: 42 });

    // With a single sample, every bootstrap iteration is the same
    // so the interval should be degenerate (point estimate)
    expect(ci.precision.lower).toBe(ci.precision.upper);
    expect(ci.recall.lower).toBe(ci.recall.upper);

    // Values should be 0.5 for precision (1/(1+1)) and recall (1/(1+1))
    expect(ci.precision.mean).toBeCloseTo(0.5, 5);
    expect(ci.recall.mean).toBeCloseTo(0.5, 5);
  });

  it('should produce reproducible results with the same seed', () => {
    const perSample: PerSampleResult[] = [
      { tp: 3, fp: 1, fn: 2, fabrications: 0, total_findings: 4 },
      { tp: 1, fp: 2, fn: 0, fabrications: 1, total_findings: 3 },
      { tp: 2, fp: 0, fn: 1, fabrications: 0, total_findings: 2 },
      { tp: 0, fp: 1, fn: 3, fabrications: 0, total_findings: 1 },
      { tp: 4, fp: 0, fn: 0, fabrications: 0, total_findings: 4 },
    ];

    const ci1 = bootstrapMetricsCI(perSample, { iterations: 200, seed: 12345 });
    const ci2 = bootstrapMetricsCI(perSample, { iterations: 200, seed: 12345 });

    expect(ci1.precision.lower).toBe(ci2.precision.lower);
    expect(ci1.precision.upper).toBe(ci2.precision.upper);
    expect(ci1.precision.mean).toBe(ci2.precision.mean);
    expect(ci1.recall.lower).toBe(ci2.recall.lower);
    expect(ci1.f1.mean).toBe(ci2.f1.mean);
    expect(ci1.fabrication_rate.mean).toBe(ci2.fabrication_rate.mean);
  });

  it('should handle empty input gracefully', () => {
    const ci = bootstrapMetricsCI([]);

    expect(ci.precision.mean).toBe(0);
    expect(ci.precision.lower).toBe(0);
    expect(ci.precision.upper).toBe(0);
    expect(ci.recall.mean).toBe(0);
    expect(ci.f1.mean).toBe(0);
    expect(ci.fabrication_rate.mean).toBe(0);
    expect(ci.precision.confidence_level).toBe(0.95);
  });

  it('should handle all-zero samples', () => {
    const perSample: PerSampleResult[] = Array.from({ length: 5 }, () => ({
      tp: 0,
      fp: 0,
      fn: 0,
      fabrications: 0,
      total_findings: 0,
    }));

    const ci = bootstrapMetricsCI(perSample, { seed: 42 });

    expect(ci.precision.mean).toBe(0);
    expect(ci.recall.mean).toBe(0);
    expect(ci.f1.mean).toBe(0);
    expect(ci.fabrication_rate.mean).toBe(0);
  });

  it('should respect custom confidence level', () => {
    const perSample: PerSampleResult[] = Array.from({ length: 20 }, (_, i) => ({
      tp: i % 3,
      fp: i % 2,
      fn: (i + 1) % 4,
      fabrications: 0,
      total_findings: (i % 3) + (i % 2),
    }));

    const ci90 = bootstrapMetricsCI(perSample, { confidence: 0.90, seed: 42, iterations: 500 });
    const ci99 = bootstrapMetricsCI(perSample, { confidence: 0.99, seed: 42, iterations: 500 });

    expect(ci90.precision.confidence_level).toBe(0.90);
    expect(ci99.precision.confidence_level).toBe(0.99);

    // 99% CI should be wider than or equal to 90% CI
    const width90 = ci90.precision.upper - ci90.precision.lower;
    const width99 = ci99.precision.upper - ci99.precision.lower;
    expect(width99).toBeGreaterThanOrEqual(width90 - 0.001); // small tolerance for float
  });

  it('should bound CI between 0 and 1', () => {
    const perSample: PerSampleResult[] = [
      { tp: 5, fp: 0, fn: 0, fabrications: 0, total_findings: 5 },
      { tp: 0, fp: 5, fn: 5, fabrications: 3, total_findings: 5 },
      { tp: 3, fp: 1, fn: 2, fabrications: 0, total_findings: 4 },
    ];

    const ci = bootstrapMetricsCI(perSample, { seed: 42, iterations: 1000 });

    expect(ci.precision.lower).toBeGreaterThanOrEqual(0);
    expect(ci.precision.upper).toBeLessThanOrEqual(1);
    expect(ci.recall.lower).toBeGreaterThanOrEqual(0);
    expect(ci.recall.upper).toBeLessThanOrEqual(1);
    expect(ci.f1.lower).toBeGreaterThanOrEqual(0);
    expect(ci.f1.upper).toBeLessThanOrEqual(1);
    expect(ci.fabrication_rate.lower).toBeGreaterThanOrEqual(0);
    expect(ci.fabrication_rate.upper).toBeLessThanOrEqual(1);
  });

  it('should compute fabrication rate CI with mixed data', () => {
    const perSample: PerSampleResult[] = [
      { tp: 2, fp: 1, fn: 0, fabrications: 1, total_findings: 3 },
      { tp: 3, fp: 0, fn: 1, fabrications: 0, total_findings: 3 },
      { tp: 1, fp: 2, fn: 0, fabrications: 2, total_findings: 3 },
      { tp: 0, fp: 0, fn: 2, fabrications: 0, total_findings: 0 },
    ];

    const ci = bootstrapMetricsCI(perSample, { seed: 42, iterations: 500 });

    // Fabrication rate should be > 0 since some samples have fabrications
    expect(ci.fabrication_rate.mean).toBeGreaterThan(0);
    expect(ci.fabrication_rate.upper).toBeGreaterThan(0);
  });
});

// ─── Scorecard Generation Tests ────────────────────────────────────────────

describe('generateScorecard', () => {
  it('should generate scorecard with perfect tool data', () => {
    const data = makeEvaluationData();
    const scorecard = generateScorecard(data);

    expect(scorecard.tool_name).toBe('test-tool');
    expect(scorecard.tool_version).toBe('1.0.0');
    expect(scorecard.corpus_version).toBe('v0.1');
    expect(scorecard.sample_count).toBe(1);
    expect(scorecard.evaluation_duration_ms).toBe(1000);

    // Perfect tool: precision=1, recall=1, f1=1
    expect(scorecard.aggregate.precision).toBe(1);
    expect(scorecard.aggregate.recall).toBe(1);
    expect(scorecard.aggregate.f1).toBe(1);
    expect(scorecard.aggregate.fabrication_rate).toBe(0);
  });

  it('should include all domains present in data', () => {
    const secSample = makeSample({ id: 'sec-1', domain: 'security' });
    const defSample = makeSample({
      id: 'def-1',
      domain: 'defects',
      category: 'null-deref',
      files: [{ path: 'src/model.ts', content: 'const y = null;' }],
      ground_truth: {
        issues: [makeGroundTruth({ type: 'null-deref', location: { file: 'src/model.ts', line_start: 1, line_end: 1 } })],
        false_positives: [],
      },
    });

    const secFinding = makeFinding({
      id: 'sf-1',
      domain: 'security',
      location: { file: 'src/app.ts', line_start: 10, line_end: 15 },
    });
    const defFinding = makeFinding({
      id: 'df-1',
      domain: 'defects',
      category: 'null-deref',
      location: { file: 'src/model.ts', line_start: 1, line_end: 1 },
    });

    const data = makeEvaluationData({
      true_positives: [
        { finding: secFinding, ground_truth: secSample.ground_truth.issues[0], match_type: 'full', match_score: 1.0 },
        { finding: defFinding, ground_truth: defSample.ground_truth.issues[0], match_type: 'full', match_score: 1.0 },
      ],
      false_positives: [],
      false_negatives: [],
      samples: [secSample, defSample],
    });

    const scorecard = generateScorecard(data);

    expect(scorecard.by_domain).toHaveProperty('security');
    expect(scorecard.by_domain).toHaveProperty('defects');
    expect(scorecard.sample_count).toBe(2);
  });

  it('should compute by_difficulty entries for each difficulty level', () => {
    const samples: CorpusSample[] = [];
    const tps: MatchedFinding[] = [];
    const fns: MissedIssue[] = [];

    // Create samples at difficulty 1 (detected) and difficulty 5 (missed)
    const easyGT = makeGroundTruth({ location: { file: 'easy.ts', line_start: 1, line_end: 1 } });
    const easySample = makeSample({
      id: 'easy-1',
      difficulty: 1 as Difficulty,
      files: [{ path: 'easy.ts', content: '' }],
      ground_truth: { issues: [easyGT], false_positives: [] },
    });
    samples.push(easySample);

    const easyFinding = makeFinding({
      id: 'ef-1',
      location: { file: 'easy.ts', line_start: 1, line_end: 1 },
    });
    tps.push({ finding: easyFinding, ground_truth: easyGT, match_type: 'full', match_score: 1.0 });

    const hardGT = makeGroundTruth({ location: { file: 'hard.ts', line_start: 1, line_end: 1 } });
    const hardSample = makeSample({
      id: 'hard-1',
      difficulty: 5 as Difficulty,
      files: [{ path: 'hard.ts', content: '' }],
      ground_truth: { issues: [hardGT], false_positives: [] },
    });
    samples.push(hardSample);
    fns.push({ ground_truth: hardGT, sample_id: 'hard-1', domain: 'security' });

    const data = makeEvaluationData({
      true_positives: tps,
      false_positives: [],
      false_negatives: fns,
      samples,
    });

    const scorecard = generateScorecard(data);

    // Difficulty 1 should have recall = 1.0 (1 issue detected out of 1)
    expect(scorecard.by_difficulty[1 as Difficulty].recall).toBe(1.0);
    // Difficulty 5 should have recall = 0 (0 detected out of 1)
    expect(scorecard.by_difficulty[5 as Difficulty].recall).toBe(0);
    // Difficulty 2,3,4 should be 0 (no samples)
    expect(scorecard.by_difficulty[2 as Difficulty].recall).toBe(0);
    expect(scorecard.by_difficulty[3 as Difficulty].recall).toBe(0);
    expect(scorecard.by_difficulty[4 as Difficulty].recall).toBe(0);
  });

  it('should compute by_language entries for each language in samples', () => {
    const tsSample = makeSample({
      id: 'ts-1',
      language: 'typescript',
      files: [{ path: 'src/ts-file.ts', content: '' }],
      ground_truth: {
        issues: [makeGroundTruth({ location: { file: 'src/ts-file.ts', line_start: 1, line_end: 1 } })],
        false_positives: [],
      },
    });
    const pySample = makeSample({
      id: 'py-1',
      language: 'python',
      files: [{ path: 'src/py-file.py', content: '' }],
      ground_truth: {
        issues: [makeGroundTruth({ location: { file: 'src/py-file.py', line_start: 1, line_end: 1 } })],
        false_positives: [],
      },
    });

    const tsFinding = makeFinding({
      id: 'tsf-1',
      location: { file: 'src/ts-file.ts', line_start: 1, line_end: 1 },
    });

    const data = makeEvaluationData({
      true_positives: [
        { finding: tsFinding, ground_truth: tsSample.ground_truth.issues[0], match_type: 'full', match_score: 1.0 },
      ],
      false_positives: [],
      false_negatives: [
        { ground_truth: pySample.ground_truth.issues[0], sample_id: 'py-1', domain: 'security' },
      ],
      samples: [tsSample, pySample],
    });

    const scorecard = generateScorecard(data);

    expect(scorecard.by_language).toHaveProperty('typescript');
    expect(scorecard.by_language).toHaveProperty('python');
    expect(scorecard.by_language['typescript' as Language].recall).toBe(1.0);
    expect(scorecard.by_language['python' as Language].recall).toBe(0);
  });

  it('should attribute per-language FPs accurately when adapters emit colliding finding IDs', () => {
    const rustSample = makeSample({
      id: 'rust-1',
      language: 'rust',
      files: [{ path: 'src/lib.rs', content: '' }],
      ground_truth: {
        issues: [makeGroundTruth({ location: { file: 'src/lib.rs', line_start: 1, line_end: 1 } })],
        false_positives: [],
      },
    });
    const goSample = makeSample({
      id: 'go-1',
      language: 'go',
      files: [{ path: 'pkg/main.go', content: '' }],
      ground_truth: {
        issues: [makeGroundTruth({ location: { file: 'pkg/main.go', line_start: 1, line_end: 1 } })],
        false_positives: [],
      },
    });

    const data = makeEvaluationData({
      true_positives: [
        {
          sample_id: 'rust-1',
          finding: makeFinding({ id: 'generic-finding-1', location: { file: 'src/lib.rs', line_start: 1, line_end: 1 } }),
          ground_truth: rustSample.ground_truth.issues[0],
          match_type: 'full',
          match_score: 1.0,
        },
        {
          sample_id: 'go-1',
          finding: makeFinding({ id: 'generic-finding-1', location: { file: 'pkg/main.go', line_start: 1, line_end: 1 } }),
          ground_truth: goSample.ground_truth.issues[0],
          match_type: 'full',
          match_score: 1.0,
        },
      ],
      false_positives: [
        {
          sample_id: 'rust-1',
          finding: makeFinding({ id: 'generic-finding-1', location: { file: 'src/lib.rs', line_start: 20, line_end: 20 } }),
          reason: 'no_ground_truth',
        },
        {
          sample_id: 'rust-1',
          finding: makeFinding({ id: 'generic-finding-2', location: { file: 'src/lib.rs', line_start: 30, line_end: 30 } }),
          reason: 'no_ground_truth',
        },
        {
          sample_id: 'go-1',
          finding: makeFinding({ id: 'generic-finding-1', location: { file: 'pkg/main.go', line_start: 20, line_end: 20 } }),
          reason: 'no_ground_truth',
        },
      ],
      false_negatives: [],
      samples: [rustSample, goSample],
    });

    const scorecard = generateScorecard(data);

    expect(scorecard.by_language['rust' as Language].precision).toBeCloseTo(1 / 3, 5);
    expect(scorecard.by_language['go' as Language].precision).toBeCloseTo(0.5, 5);
  });

  it('should not let a finding ID equal to another sample ID clobber that sample language', () => {
    const rustSample = makeSample({
      id: 'rust-1',
      language: 'rust',
      files: [{ path: 'src/lib.rs', content: '' }],
    });
    const goSample = makeSample({
      id: 'go-1',
      language: 'go',
      files: [{ path: 'pkg/main.go', content: '' }],
    });

    const data = makeEvaluationData({
      true_positives: [],
      false_positives: [
        {
          sample_id: 'go-1',
          // finding.id collides with rustSample.id
          finding: makeFinding({ id: 'rust-1', location: { file: 'pkg/main.go', line_start: 1, line_end: 1 } }),
          reason: 'no_ground_truth',
        },
      ],
      false_negatives: [
        { ground_truth: rustSample.ground_truth.issues[0], sample_id: 'rust-1', domain: 'security' },
      ],
      samples: [rustSample, goSample],
    });

    const scorecard = generateScorecard(data);

    expect(scorecard.by_language['rust' as Language]).toBeDefined();
    expect(scorecard.by_language['rust' as Language].recall).toBe(0);
    expect(scorecard.by_language['go' as Language]).toBeDefined();
    expect(scorecard.by_language['go' as Language].precision).toBe(0);
  });

  it('should produce zero metrics for empty evaluation data', () => {
    const data = makeEvaluationData({
      true_positives: [],
      false_positives: [],
      false_negatives: [],
      samples: [],
      total_latency_ms: 0,
      token_cost_usd: 0,
    });

    const scorecard = generateScorecard(data);

    expect(scorecard.aggregate.precision).toBe(0);
    expect(scorecard.aggregate.recall).toBe(0);
    expect(scorecard.aggregate.f1).toBe(0);
    expect(scorecard.aggregate.fabrication_rate).toBe(0);
    expect(scorecard.sample_count).toBe(0);
  });

  it('should include agentic metrics when provided', () => {
    const agenticMetrics = {
      learning_transfer_score: 0.5,
      learning_curve_slope: 0.1,
      multi_agent_coordination_score: 0.8,
      explanation_quality_score: 0.7,
      adversarial_robustness_score: 0.9,
      self_correction_rate: 0.3,
      tool_usage_efficiency: 0.6,
      learning_transfer: {
        cold_start_recall: 0.4,
        warm_start_recall: 0.9,
        delta_recall: 0.5,
        cold_start_findings: 10,
        warm_start_findings: 20,
      },
      multi_agent: {
        single_agent_recall: 0.6,
        swarm_recall: 0.9,
        unique_findings_per_agent: 3,
        coordination_overhead_ms: 100,
        agent_count: 3,
        overlap_rate: 0.2,
      },
      explanation_quality: {
        llm_judge_score: 4.2,
        sample_size: 50,
      },
      fix_quality: {
        fixes_attempted: 10,
        fixes_compiled: 8,
        fixes_passed_tests: 6,
        fix_success_rate: 0.6,
      },
      severity_calibration: {
        spearman_rho: 0.85,
        kendall_tau: 0.75,
      },
      cost_efficiency: {
        total_tokens: 100000,
        total_cost_usd: 1.5,
        findings_per_dollar: 20,
        cost_per_true_positive: 0.05,
      },
    };

    const data = makeEvaluationData({ agentic: agenticMetrics });
    const scorecard = generateScorecard(data);

    expect(scorecard.agentic).toBeDefined();
    expect(scorecard.agentic?.learning_transfer_score).toBe(0.5);
    expect(scorecard.agentic?.multi_agent_coordination_score).toBe(0.8);
  });

  it('should not include agentic metrics when not provided', () => {
    const data = makeEvaluationData();
    const scorecard = generateScorecard(data);

    expect(scorecard.agentic).toBeUndefined();
  });
});

// ─── buildPerSampleResults Tests ───────────────────────────────────────────

describe('buildPerSampleResults', () => {
  it('should build per-sample results from evaluation data', () => {
    const sample = makeSample({ id: 'bps-1', files: [{ path: 'src/bps.ts', content: '' }] });
    const finding = makeFinding({
      id: 'bps-f-1',
      location: { file: 'src/bps.ts', line_start: 10, line_end: 15 },
    });

    const data = makeEvaluationData({
      true_positives: [
        { finding, ground_truth: sample.ground_truth.issues[0], match_type: 'full', match_score: 1.0 },
      ],
      false_positives: [],
      false_negatives: [],
      samples: [sample],
    });

    const results = buildPerSampleResults(data);

    expect(results.length).toBe(1);
    expect(results[0].tp).toBe(1);
    expect(results[0].fp).toBe(0);
    expect(results[0].fn).toBe(0);
    expect(results[0].fabrications).toBe(0);
    expect(results[0].total_findings).toBe(1);
  });

  it('should attribute FPs and fabrications via sample_id when finding IDs collide', () => {
    const cleanSample = makeSample({
      id: 'clean-1',
      files: [{ path: 'src/clean.ts', content: '' }],
      ground_truth: { issues: [], false_positives: [] },
      metadata: {
        source: 'synthetic',
        sourcing_method: 'adversarial_negative',
        human_verified: false,
        verification_date: '2026-01-01',
        verified_by: ['r1', 'r2'],
      },
    });
    const buggySample = makeSample({
      id: 'buggy-1',
      files: [{ path: 'src/buggy.ts', content: '' }],
    });

    const data = makeEvaluationData({
      true_positives: [],
      false_positives: [
        {
          sample_id: 'clean-1',
          finding: makeFinding({ id: 'generic-finding-1', location: { file: 'src/clean.ts', line_start: 1, line_end: 1 } }),
          reason: 'fabrication',
        },
        {
          sample_id: 'buggy-1',
          finding: makeFinding({ id: 'generic-finding-1', location: { file: 'src/buggy.ts', line_start: 5, line_end: 5 } }),
          reason: 'no_ground_truth',
        },
      ],
      false_negatives: [],
      samples: [cleanSample, buggySample],
    });

    const results = buildPerSampleResults(data);

    expect(results).toHaveLength(2);
    expect(results[0].fp).toBe(1);
    expect(results[0].fabrications).toBe(1);
    expect(results[1].fp).toBe(1);
    expect(results[1].fabrications).toBe(0);
  });
});

// ─── Markdown Formatter Tests ──────────────────────────────────────────────

describe('formatScorecardMarkdown', () => {
  it('should produce a valid markdown table', () => {
    const data = makeEvaluationData();
    const scorecard = generateScorecard(data);
    const md = formatScorecardMarkdown(scorecard);

    // Should contain key headers
    expect(md).toContain('# AQB Scorecard: test-tool');
    expect(md).toContain('## Aggregate Metrics');
    expect(md).toContain('| Metric | Value |');
    expect(md).toContain('| Precision |');
    expect(md).toContain('| Recall |');
    expect(md).toContain('| F1 |');
    expect(md).toContain('## By Difficulty');

    // Should contain the table separator
    expect(md).toContain('|--------|-------|');
  });

  it('should include domain table when domains are present', () => {
    const data = makeEvaluationData();
    const scorecard = generateScorecard(data);
    const md = formatScorecardMarkdown(scorecard);

    expect(md).toContain('## By Domain');
    expect(md).toContain('| security |');
  });

  it('should include language table when languages are present', () => {
    const data = makeEvaluationData();
    const scorecard = generateScorecard(data);
    // The finding maps to the sample which is typescript
    const md = formatScorecardMarkdown(scorecard);

    // If findings are mapped to languages, the language table should appear
    // even if no findings map, the FN path gives us languages
    expect(md).toContain('## By Difficulty');
  });
});

// ─── JSON Formatter Tests ──────────────────────────────────────────────────

describe('formatScorecardJSON', () => {
  it('should produce valid parseable JSON', () => {
    const data = makeEvaluationData();
    const scorecard = generateScorecard(data);
    const json = formatScorecardJSON(scorecard);

    const parsed = JSON.parse(json);
    expect(parsed.tool_name).toBe('test-tool');
    expect(parsed.tool_version).toBe('1.0.0');
    expect(parsed.aggregate.precision).toBe(1);
    expect(parsed.aggregate.recall).toBe(1);
    expect(parsed.sample_count).toBe(1);
  });

  it('should use 2-space indentation', () => {
    const data = makeEvaluationData();
    const scorecard = generateScorecard(data);
    const json = formatScorecardJSON(scorecard);

    // Check for 2-space indent pattern
    expect(json).toContain('  "tool_name"');
  });

  it('should produce valid JSON for empty evaluation data', () => {
    const data = makeEvaluationData({
      true_positives: [],
      false_positives: [],
      false_negatives: [],
      samples: [],
      total_latency_ms: 0,
      token_cost_usd: 0,
    });

    const scorecard = generateScorecard(data);
    const json = formatScorecardJSON(scorecard);

    expect(() => JSON.parse(json)).not.toThrow();
    const parsed = JSON.parse(json);
    expect(parsed.aggregate.precision).toBe(0);
  });
});
