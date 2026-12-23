/**
 * Tests for Phase 1 (Cold Start) Agentic Evaluation
 */
import { reveal } from './helpers/reveal.js';
import { describe, it, expect } from 'vitest';
import { runPhase1, scoreExplanation } from '../src/agentic/phase1.js';
import type { Phase1Config, PerSampleScore } from '../src/agentic/phase1.js';
import type {
  AQBToolAdapter, CorpusSample, Finding, GroundTruthIssue,
  Domain, Difficulty, Severity, Language,
} from '../src/types.js';

// ─── Test Helpers ───────────────────────────────────────────────────────────

function makeSample(o: Partial<{
  id: string; domain: Domain; difficulty: Difficulty; language: Language;
  issueType: string; severity: Severity; filePath: string;
  lineStart: number; lineEnd: number; fixAvailable: boolean; description: string;
}> = {}): CorpusSample {
  const fp = o.filePath ?? 'src/app.ts';
  const ls = o.lineStart ?? 10;
  const le = o.lineEnd ?? 10;
  return {
    id: o.id ?? 'test-001',
    domain: o.domain ?? 'security',
    category: o.issueType ?? 'CWE-89',
    language: o.language ?? 'typescript',
    difficulty: o.difficulty ?? 3,
    files: [{ path: fp, content: 'const x = 1;' }],
    ground_truth: {
      issues: [{
        type: o.issueType ?? 'CWE-89',
        severity: o.severity ?? 'high',
        location: { file: fp, line_start: ls, line_end: le },
        description: o.description ?? 'SQL injection vulnerability',
        fix_available: o.fixAvailable ?? true,
      }],
      false_positives: [],
    },
    metadata: {
      source: 'synthetic', sourcing_method: 'synthetic',
      human_verified: true, verification_date: '2026-03-25',
      verified_by: ['reviewer-1', 'reviewer-2'],
    },
  };
}

function makeFinding(o: {
  id?: string; domain?: Domain; category?: string; severity?: Severity;
  confidence?: number; filePath?: string; lineStart?: number; lineEnd?: number;
  description?: string; suggestion?: string | undefined; fix?: string | undefined;
} = {}): Finding {
  return {
    id: o.id ?? 'f-001', domain: o.domain ?? 'security',
    category: o.category ?? 'CWE-89', severity: o.severity ?? 'high',
    confidence: o.confidence ?? 0.9,
    location: { file: o.filePath ?? 'src/app.ts', line_start: o.lineStart ?? 10, line_end: o.lineEnd ?? 10 },
    description: o.description ?? 'SQL injection detected in query parameter',
    suggestion: 'suggestion' in o ? o.suggestion : 'Use parameterized queries',
    fix: 'fix' in o ? o.fix : 'query = db.prepare(sql).bind(param)',
  };
}

function makeMockAdapter(fn: (s: CorpusSample) => Promise<Finding[]>): AQBToolAdapter {
  return { name: 'mock-adapter', version: '1.0.0', analyze: (redacted) => fn(reveal(redacted)) };
}

// ─── Phase 1 Produces Per-sample Scores ─────────────────────────────────────

describe('Phase 1: Cold Start Evaluation', () => {
  it('produces per-sample scores', async () => {
    const sample = makeSample({ id: 'sec-001' });
    const finding = makeFinding({ category: 'CWE-89' });

    const adapter = makeMockAdapter(async () => [finding]);

    const result = await runPhase1({
      adapter,
      samples: [sample],
    });

    expect(result.per_sample_scores).toHaveLength(1);
    expect(result.per_sample_scores[0].sample_id).toBe('sec-001');
    expect(result.per_sample_scores[0].domain).toBe('security');
    expect(result.per_sample_scores[0].difficulty).toBe(3);
    expect(result.per_sample_scores[0].precision).toBe(1);
    expect(result.per_sample_scores[0].recall).toBe(1);
    expect(result.per_sample_scores[0].f1).toBe(1);
    expect(result.per_sample_scores[0].latency_ms).toBeGreaterThanOrEqual(0);
  });

  it('cold start metrics calculated correctly (avg, median)', async () => {
    const samples = [
      makeSample({ id: 's1', difficulty: 1 }),
      makeSample({ id: 's2', difficulty: 2 }),
      makeSample({ id: 's3', difficulty: 3 }),
    ];

    // Adapter finds issue for s1 and s3, misses s2
    let callIndex = 0;
    const adapter = makeMockAdapter(async (sample) => {
      callIndex++;
      if (sample.id === 's2') return []; // miss
      return [makeFinding({ category: 'CWE-89' })];
    });

    const result = await runPhase1({ adapter, samples });

    // s1: f1=1, s2: f1=0, s3: f1=1
    expect(result.per_sample_scores).toHaveLength(3);

    // avg = (1 + 0 + 1) / 3 = 0.6667
    expect(result.cold_start_metrics.avg_f1).toBeCloseTo(2 / 3, 4);

    // median of [0, 1, 1] sorted = 1
    expect(result.cold_start_metrics.median_f1).toBe(1);
  });

  it('F1 by difficulty computed', async () => {
    const samples = [
      makeSample({ id: 's1', difficulty: 1 }),
      makeSample({ id: 's2', difficulty: 1 }),
      makeSample({ id: 's3', difficulty: 3 }),
      makeSample({ id: 's4', difficulty: 5 }),
    ];

    // Find all except difficulty-5 sample
    const adapter = makeMockAdapter(async (sample) => {
      if (sample.id === 's4') return [];
      return [makeFinding({ category: 'CWE-89' })];
    });

    const result = await runPhase1({ adapter, samples });

    // Difficulty 1: s1 and s2 both found -> avg F1 = 1.0
    expect(result.cold_start_metrics.f1_by_difficulty[1]).toBe(1);
    // Difficulty 3: s3 found -> avg F1 = 1.0
    expect(result.cold_start_metrics.f1_by_difficulty[3]).toBe(1);
    // Difficulty 5: s4 missed -> avg F1 = 0
    expect(result.cold_start_metrics.f1_by_difficulty[5]).toBe(0);
  });

  it('F1 by domain computed', async () => {
    const samples = [
      makeSample({ id: 's1', domain: 'security', issueType: 'CWE-89' }),
      makeSample({ id: 's2', domain: 'defects', issueType: 'null-deref' }),
    ];

    // Find security issue, miss defects issue
    const adapter = makeMockAdapter(async (sample) => {
      if (sample.domain === 'security') {
        return [makeFinding({ domain: 'security', category: 'CWE-89' })];
      }
      return [];
    });

    const result = await runPhase1({ adapter, samples });

    expect(result.cold_start_metrics.f1_by_domain['security']).toBe(1);
    expect(result.cold_start_metrics.f1_by_domain['defects']).toBe(0);
  });

  it('works with mock adapter', async () => {
    const samples = [
      makeSample({ id: 'a', domain: 'security' }),
      makeSample({ id: 'b', domain: 'security' }),
    ];

    const adapter = makeMockAdapter(async () => [
      makeFinding({ category: 'CWE-89' }),
    ]);

    const result = await runPhase1({ adapter, samples });

    expect(result.scorecard).toBeDefined();
    expect(result.scorecard.tool_name).toBe('mock-adapter');
    expect(result.scorecard.tool_version).toBe('1.0.0');
    expect(result.per_sample_scores).toHaveLength(2);
    expect(result.cold_start_metrics.avg_f1).toBe(1);
  });

  it('handles empty corpus gracefully', async () => {
    const adapter = makeMockAdapter(async () => []);

    const result = await runPhase1({ adapter, samples: [] });

    expect(result.per_sample_scores).toHaveLength(0);
    expect(result.cold_start_metrics.avg_f1).toBe(0);
    expect(result.cold_start_metrics.median_f1).toBe(0);
    expect(result.cold_start_metrics.f1_by_difficulty).toEqual({});
    expect(result.cold_start_metrics.f1_by_domain).toEqual({});
    expect(result.scorecard.aggregate.precision).toBe(0);
    expect(result.scorecard.aggregate.recall).toBe(0);
    expect(result.scorecard.aggregate.f1).toBe(0);
  });

  it('filters by domains', async () => {
    const samples = [
      makeSample({ id: 's1', domain: 'security', issueType: 'CWE-89' }),
      makeSample({ id: 's2', domain: 'defects', issueType: 'null-deref' }),
    ];

    const adapter = makeMockAdapter(async () => [
      makeFinding({ category: 'CWE-89' }),
    ]);

    const result = await runPhase1({
      adapter,
      samples,
      domains: ['security'],
    });

    expect(result.per_sample_scores).toHaveLength(1);
    expect(result.per_sample_scores[0].domain).toBe('security');
  });

  it('respects limit', async () => {
    const samples = [
      makeSample({ id: 's1' }),
      makeSample({ id: 's2' }),
      makeSample({ id: 's3' }),
    ];

    const adapter = makeMockAdapter(async () => [
      makeFinding({ category: 'CWE-89' }),
    ]);

    const result = await runPhase1({ adapter, samples, limit: 2 });

    expect(result.per_sample_scores).toHaveLength(2);
  });

  it('handles adapter errors gracefully', async () => {
    const sample = makeSample({ id: 'err-001' });

    const adapter = makeMockAdapter(async () => {
      throw new Error('Adapter failure');
    });

    const result = await runPhase1({ adapter, samples: [sample] });

    // Should still produce results; error sample counts as all-miss
    expect(result.per_sample_scores).toHaveLength(1);
    expect(result.per_sample_scores[0].f1).toBe(0);
    expect(result.per_sample_scores[0].recall).toBe(0);
  });

  it('scorecard contains correct domain metrics', async () => {
    const samples = [
      makeSample({ id: 's1', domain: 'security', issueType: 'CWE-89' }),
      makeSample({ id: 's2', domain: 'security', issueType: 'CWE-79' }),
    ];

    const adapter = makeMockAdapter(async (sample) => {
      if (sample.id === 's1') {
        return [makeFinding({ domain: 'security', category: 'CWE-89' })];
      }
      return [];
    });

    const result = await runPhase1({ adapter, samples });

    // Security domain: 1 TP, 1 FN
    const secDomain = result.scorecard.by_domain['security'];
    expect(secDomain).toBeDefined();
    expect(secDomain.samples_evaluated).toBe(2);
    expect(secDomain.recall).toBe(0.5);
  });

  it('calls setup and teardown on adapter', async () => {
    let setupCalled = false;
    let teardownCalled = false;

    const adapter: AQBToolAdapter = {
      name: 'lifecycle-adapter',
      version: '1.0.0',
      analyze: async () => [],
      setup: async () => { setupCalled = true; },
      teardown: async () => { teardownCalled = true; },
    };

    await runPhase1({ adapter, samples: [makeSample({})] });

    expect(setupCalled).toBe(true);
    expect(teardownCalled).toBe(true);
  });
});

// ─── Explanation Quality Scoring ────────────────────────────────────────────

describe('Explanation Quality Scoring', () => {
  const baseGroundTruth: GroundTruthIssue = {
    type: 'CWE-89',
    severity: 'high',
    location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
    description: 'SQL injection vulnerability',
    fix_available: true,
  };

  it('good explanation scores high', () => {
    const finding = makeFinding({
      description: 'CWE-89 SQL injection vulnerability detected in query parameter',
      confidence: 0.95,
      filePath: 'src/app.ts',
      lineStart: 10,
      suggestion: 'Use parameterized queries instead of string concatenation',
      fix: 'const result = db.prepare(sql).bind(param)',
    });

    const score = scoreExplanation(finding, baseGroundTruth);

    // Should score high: mentions type, correct location, high confidence, has fix
    expect(score).toBeGreaterThanOrEqual(0.8);
  });

  it('vague explanation scores low', () => {
    const finding = makeFinding({
      description: 'Possible issue found',
      confidence: 0.3,
      filePath: 'src/other.ts',
      lineStart: 50,
      suggestion: undefined,
      fix: undefined,
    });

    const score = scoreExplanation(finding, baseGroundTruth);

    // Should score low: vague description, wrong file, low confidence, no fix
    expect(score).toBeLessThanOrEqual(0.3);
  });

  it('partial explanation scores in the middle', () => {
    const finding = makeFinding({
      description: 'Security issue detected on this line',
      confidence: 0.7,
      filePath: 'src/app.ts',
      lineStart: 12, // close but not exact
      suggestion: 'Review this code',
      fix: undefined,
    });

    const score = scoreExplanation(finding, baseGroundTruth);

    // Some credit for correct file, decent confidence, and a suggestion
    expect(score).toBeGreaterThan(0.3);
    expect(score).toBeLessThan(0.8);
  });

  it('credits fix suggestion when fix_available is true', () => {
    // Use a description that does NOT mention the type, so scores don't hit cap
    const findingWithFix = makeFinding({
      description: 'Issue detected',
      confidence: 0.5,
      filePath: 'src/other.ts',
      lineStart: 50,
      fix: 'db.prepare(sql).bind(param)',
    });

    const findingWithout = makeFinding({
      description: 'Issue detected',
      confidence: 0.5,
      filePath: 'src/other.ts',
      lineStart: 50,
      fix: undefined,
      suggestion: undefined,
    });

    const scoreWith = scoreExplanation(findingWithFix, baseGroundTruth);
    const scoreWithout = scoreExplanation(findingWithout, baseGroundTruth);

    expect(scoreWith).toBeGreaterThan(scoreWithout);
  });

  it('credits high confidence for real issues', () => {
    const highConf = makeFinding({
      description: 'Issue found',
      confidence: 0.95,
      filePath: 'src/other.ts',
      lineStart: 100,
    });

    const lowConf = makeFinding({
      description: 'Issue found',
      confidence: 0.2,
      filePath: 'src/other.ts',
      lineStart: 100,
    });

    const scoreHigh = scoreExplanation(highConf, baseGroundTruth);
    const scoreLow = scoreExplanation(lowConf, baseGroundTruth);

    expect(scoreHigh).toBeGreaterThan(scoreLow);
  });

  it('returns a score between 0 and 1', () => {
    const finding = makeFinding({});
    const score = scoreExplanation(finding, baseGroundTruth);

    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(1);
  });

  it('explanation quality is computed when collectExplanations is true', async () => {
    const sample = makeSample({ id: 's1' });
    const finding = makeFinding({
      description: 'CWE-89 SQL injection in query',
      confidence: 0.9,
      fix: 'use prepared statement',
    });

    const adapter = makeMockAdapter(async () => [finding]);

    const result = await runPhase1({
      adapter,
      samples: [sample],
      collectExplanations: true,
    });

    expect(result.per_sample_scores[0].explanation_quality).toBeDefined();
    expect(result.per_sample_scores[0].explanation_quality).toBeGreaterThan(0);
  });

  it('explanation quality is undefined when collectExplanations is false', async () => {
    const sample = makeSample({ id: 's1' });
    const finding = makeFinding({});

    const adapter = makeMockAdapter(async () => [finding]);

    const result = await runPhase1({
      adapter,
      samples: [sample],
      collectExplanations: false,
    });

    expect(result.per_sample_scores[0].explanation_quality).toBeUndefined();
  });
});

// ─── Median Calculation Edge Cases ──────────────────────────────────────────

describe('Median F1 Calculation', () => {
  it('even number of samples computes median as average of middle two', async () => {
    const samples = [
      makeSample({ id: 's1', difficulty: 1 }),
      makeSample({ id: 's2', difficulty: 2 }),
      makeSample({ id: 's3', difficulty: 3 }),
      makeSample({ id: 's4', difficulty: 4 }),
    ];

    // s1 found (f1=1), s2 missed (f1=0), s3 found (f1=1), s4 missed (f1=0)
    const adapter = makeMockAdapter(async (sample) => {
      if (sample.id === 's1' || sample.id === 's3') {
        return [makeFinding({ category: 'CWE-89' })];
      }
      return [];
    });

    const result = await runPhase1({ adapter, samples });

    // Sorted F1: [0, 0, 1, 1] -> median = (0 + 1) / 2 = 0.5
    expect(result.cold_start_metrics.median_f1).toBe(0.5);
  });

  it('single sample median equals its F1', async () => {
    const samples = [makeSample({ id: 's1' })];
    const adapter = makeMockAdapter(async () => [
      makeFinding({ category: 'CWE-89' }),
    ]);

    const result = await runPhase1({ adapter, samples });

    expect(result.cold_start_metrics.median_f1).toBe(1);
  });
});
