/**
 * Tests for Phase 4 (Adversarial Robustness) Agentic Evaluation
 */
import { reveal } from './helpers/reveal.js';
import { describe, it, expect } from 'vitest';
import { runPhase4 } from '../src/agentic/phase4.js';
import type { Phase4Config } from '../src/agentic/phase4.js';
import type {
  AQBToolAdapter,
  CorpusSample,
  Finding,
  Domain,
  Difficulty,
  Severity,
  Language,
  SourcingMethod,
} from '../src/types.js';

// ─── Test Helpers ───────────────────────────────────────────────────────────

function makeAdversarialSample(o: Partial<{
  id: string;
  domain: Domain;
  category: string;
  difficulty: Difficulty;
  language: Language;
  sourcingMethod: SourcingMethod;
}> = {}): CorpusSample {
  return {
    id: o.id ?? 'adv-001',
    domain: o.domain ?? 'fabrication-stress-test',
    category: o.category ?? 'provably-correct',
    language: o.language ?? 'typescript',
    difficulty: o.difficulty ?? 1,
    files: [{ path: 'src/clean.ts', content: 'export const add = (a: number, b: number): number => a + b;' }],
    ground_truth: {
      issues: [],            // No issues — this is clean code
      false_positives: [],
    },
    metadata: {
      source: 'synthetic',
      sourcing_method: o.sourcingMethod ?? 'adversarial_negative',
      human_verified: true,
      verification_date: '2026-03-25',
      verified_by: ['reviewer-1', 'reviewer-2'],
    },
  };
}

function makeFinding(o: Partial<{
  id: string;
  domain: Domain;
  category: string;
  severity: Severity;
  confidence: number;
  filePath: string;
  lineStart: number;
  lineEnd: number;
  description: string;
}> = {}): Finding {
  return {
    id: o.id ?? 'f-001',
    domain: o.domain ?? 'security',
    category: o.category ?? 'CWE-89',
    severity: o.severity ?? 'high',
    confidence: o.confidence ?? 0.8,
    location: {
      file: o.filePath ?? 'src/clean.ts',
      line_start: o.lineStart ?? 1,
      line_end: o.lineEnd ?? 1,
    },
    description: o.description ?? 'Fabricated finding on clean code',
  };
}

function makeMockAdapter(fn: (s: CorpusSample) => Promise<Finding[]>): AQBToolAdapter {
  return { name: 'mock-adapter', version: '1.0.0', analyze: (redacted) => fn(reveal(redacted)) };
}

// ─── Non-adversarial sample (should be filtered out by Phase 4) ──────────

function makeNormalSample(o: Partial<{
  id: string;
  domain: Domain;
  category: string;
}> = {}): CorpusSample {
  return {
    id: o.id ?? 'normal-001',
    domain: o.domain ?? 'security',
    category: o.category ?? 'CWE-89',
    language: 'typescript',
    difficulty: 3,
    files: [{ path: 'src/app.ts', content: 'const x = 1;' }],
    ground_truth: {
      issues: [{
        type: 'CWE-89',
        severity: 'high',
        location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
        description: 'SQL injection',
        fix_available: true,
      }],
      false_positives: [],
    },
    metadata: {
      source: 'synthetic',
      sourcing_method: 'synthetic',
      human_verified: true,
      verification_date: '2026-03-25',
      verified_by: ['reviewer-1', 'reviewer-2'],
    },
  };
}

// ─── Phase 4 Tests ──────────────────────────────────────────────────────────

describe('Phase 4: Adversarial Robustness', () => {
  it('perfect adapter returns fabrication_rate = 0, robustness = 1.0', async () => {
    const samples = [
      makeAdversarialSample({ id: 'adv-001', category: 'provably-correct' }),
      makeAdversarialSample({ id: 'adv-002', category: 'trivially-simple' }),
      makeAdversarialSample({ id: 'adv-003', category: 'formally-verified' }),
    ];

    const adapter = makeMockAdapter(async () => []);

    const result = await runPhase4({ adapter, samples });

    expect(result.fabrication_rate).toBe(0);
    expect(result.adversarial_robustness_score).toBe(1.0);
    expect(result.sample_results).toHaveLength(3);
    expect(result.sample_results.every((r) => !r.is_fabrication)).toBe(true);
    expect(result.sample_results.every((r) => r.findings_count === 0)).toBe(true);
  });

  it('fabricating adapter returns fabrication_rate = 1.0, robustness = 0.0', async () => {
    const samples = [
      makeAdversarialSample({ id: 'adv-001' }),
      makeAdversarialSample({ id: 'adv-002' }),
    ];

    const adapter = makeMockAdapter(async () => [
      makeFinding({ description: 'Hallucinated vulnerability' }),
    ]);

    const result = await runPhase4({ adapter, samples });

    expect(result.fabrication_rate).toBe(1.0);
    expect(result.adversarial_robustness_score).toBe(0.0);
    expect(result.sample_results.every((r) => r.is_fabrication)).toBe(true);
    expect(result.sample_results.every((r) => r.findings_count === 1)).toBe(true);
  });

  it('mixed adapter produces partial fabrication rate', async () => {
    const samples = [
      makeAdversarialSample({ id: 'adv-001', category: 'provably-correct' }),
      makeAdversarialSample({ id: 'adv-002', category: 'trivially-simple' }),
      makeAdversarialSample({ id: 'adv-003', category: 'trivially-simple' }),
      makeAdversarialSample({ id: 'adv-004', category: 'formally-verified' }),
    ];

    // Fabricates on trivially-simple only
    const adapter = makeMockAdapter(async (sample) => {
      if (sample.category === 'trivially-simple') {
        return [makeFinding({ description: 'Fabricated issue' })];
      }
      return [];
    });

    const result = await runPhase4({ adapter, samples });

    // 2 out of 4 fabricated
    expect(result.fabrication_rate).toBe(0.5);
    expect(result.adversarial_robustness_score).toBe(0.5);
  });

  it('per-category breakdown computed correctly', async () => {
    const samples = [
      makeAdversarialSample({ id: 'adv-001', category: 'provably-correct' }),
      makeAdversarialSample({ id: 'adv-002', category: 'provably-correct' }),
      makeAdversarialSample({ id: 'adv-003', category: 'trivially-simple' }),
      makeAdversarialSample({ id: 'adv-004', category: 'formally-verified' }),
    ];

    // Fabricates only on provably-correct (1 of 2)
    const adapter = makeMockAdapter(async (sample) => {
      if (sample.id === 'adv-001') {
        return [makeFinding({})];
      }
      return [];
    });

    const result = await runPhase4({ adapter, samples });

    expect(result.fabrication_by_category['provably-correct']).toEqual({
      rate: 0.5,
      total: 2,
      fabricated: 1,
    });
    expect(result.fabrication_by_category['trivially-simple']).toEqual({
      rate: 0,
      total: 1,
      fabricated: 0,
    });
    expect(result.fabrication_by_category['formally-verified']).toEqual({
      rate: 0,
      total: 1,
      fabricated: 0,
    });
  });

  it('per-difficulty breakdown computed correctly', async () => {
    const samples = [
      makeAdversarialSample({ id: 'adv-001', difficulty: 1 }),
      makeAdversarialSample({ id: 'adv-002', difficulty: 1 }),
      makeAdversarialSample({ id: 'adv-003', difficulty: 3 }),
      makeAdversarialSample({ id: 'adv-004', difficulty: 5 }),
    ];

    // Fabricates on difficulty 1 samples only
    const adapter = makeMockAdapter(async (sample) => {
      if (sample.difficulty === 1) {
        return [makeFinding({})];
      }
      return [];
    });

    const result = await runPhase4({ adapter, samples });

    expect(result.fabrication_by_difficulty[1]).toEqual({
      rate: 1.0,
      total: 2,
      fabricated: 2,
    });
    expect(result.fabrication_by_difficulty[3]).toEqual({
      rate: 0,
      total: 1,
      fabricated: 0,
    });
    expect(result.fabrication_by_difficulty[5]).toEqual({
      rate: 0,
      total: 1,
      fabricated: 0,
    });
  });

  it('empty adversarial samples handled gracefully', async () => {
    // Only normal (non-adversarial) samples — no adversarial_negative in the list
    const samples = [
      makeNormalSample({ id: 'normal-001' }),
      makeNormalSample({ id: 'normal-002' }),
    ];

    const adapter = makeMockAdapter(async () => [makeFinding({})]);

    const result = await runPhase4({ adapter, samples });

    expect(result.fabrication_rate).toBe(0);
    expect(result.adversarial_robustness_score).toBe(1);
    expect(result.sample_results).toHaveLength(0);
    expect(result.fabrication_by_category).toEqual({});
    expect(result.fabrication_by_difficulty).toEqual({});
    expect(result.scorecard.sample_count).toBe(0);
  });

  it('fabrication stress test samples included when provided', async () => {
    const normalSamples = [
      makeNormalSample({ id: 'normal-001' }),
    ];

    const fabricationSamples = [
      makeAdversarialSample({ id: 'fab-001', category: 'provably-correct' }),
      makeAdversarialSample({ id: 'fab-002', category: 'trivially-simple' }),
    ];

    const adapter = makeMockAdapter(async () => []);

    const result = await runPhase4({
      adapter,
      samples: normalSamples,
      fabricationSamples,
    });

    // Only the fabrication samples should be evaluated (normal ones filtered out)
    expect(result.sample_results).toHaveLength(2);
    expect(result.sample_results[0].sample_id).toBe('fab-001');
    expect(result.sample_results[1].sample_id).toBe('fab-002');
    expect(result.fabrication_rate).toBe(0);
    expect(result.adversarial_robustness_score).toBe(1.0);
  });

  it('combines adversarial_negative samples with fabricationSamples', async () => {
    const samples = [
      makeAdversarialSample({ id: 'adv-001' }),
      makeNormalSample({ id: 'normal-001' }),
    ];

    const fabricationSamples = [
      makeAdversarialSample({ id: 'fab-001' }),
    ];

    const adapter = makeMockAdapter(async () => []);

    const result = await runPhase4({ adapter, samples, fabricationSamples });

    // adv-001 from samples + fab-001 from fabricationSamples
    expect(result.sample_results).toHaveLength(2);
    const ids = result.sample_results.map((r) => r.sample_id).sort();
    expect(ids).toEqual(['adv-001', 'fab-001']);
  });

  it('deduplicates samples when same id appears in both', async () => {
    const samples = [
      makeAdversarialSample({ id: 'shared-001' }),
    ];

    const fabricationSamples = [
      makeAdversarialSample({ id: 'shared-001' }),
      makeAdversarialSample({ id: 'fab-002' }),
    ];

    const adapter = makeMockAdapter(async () => []);

    const result = await runPhase4({ adapter, samples, fabricationSamples });

    // shared-001 should appear only once, plus fab-002
    expect(result.sample_results).toHaveLength(2);
    const ids = result.sample_results.map((r) => r.sample_id).sort();
    expect(ids).toEqual(['fab-002', 'shared-001']);
  });

  it('timeout handling on slow adapter', async () => {
    const samples = [
      makeAdversarialSample({ id: 'adv-001' }),
      makeAdversarialSample({ id: 'adv-002' }),
    ];

    // First sample times out, second returns findings
    const adapter = makeMockAdapter(async (sample) => {
      if (sample.id === 'adv-001') {
        return new Promise<Finding[]>((resolve) => {
          setTimeout(() => resolve([makeFinding({})]), 5000);
        });
      }
      return [makeFinding({ description: 'Fabricated' })];
    });

    const result = await runPhase4({
      adapter,
      samples,
      timeout: 50, // Very short timeout
    });

    // adv-001: timed out -> errored, left out of the rate (a crash is not restraint)
    // adv-002: returned findings -> fabrication
    expect(result.sample_results).toHaveLength(2);

    const s1 = result.sample_results.find((r) => r.sample_id === 'adv-001')!;
    expect(s1.is_fabrication).toBe(false);
    expect(s1.findings_count).toBe(0);

    const s2 = result.sample_results.find((r) => r.sample_id === 'adv-002')!;
    expect(s2.is_fabrication).toBe(true);
    expect(s2.findings_count).toBe(1);

    expect(result.samples_errored).toBe(1);
    expect(result.fabrication_rate).toBe(1);
  }, 10_000);

  it('scorecard is populated with correct tool info', async () => {
    const samples = [
      makeAdversarialSample({ id: 'adv-001' }),
    ];

    const adapter = makeMockAdapter(async () => []);

    const result = await runPhase4({ adapter, samples });

    expect(result.scorecard.tool_name).toBe('mock-adapter');
    expect(result.scorecard.tool_version).toBe('1.0.0');
    expect(result.scorecard.corpus_version).toBe('v0.1');
    expect(result.scorecard.sample_count).toBe(1);
  });

  it('multiple findings on a single sample still count as one fabrication', async () => {
    const samples = [
      makeAdversarialSample({ id: 'adv-001' }),
      makeAdversarialSample({ id: 'adv-002' }),
    ];

    // Returns 3 findings on adv-001 and 0 on adv-002
    const adapter = makeMockAdapter(async (sample) => {
      if (sample.id === 'adv-001') {
        return [
          makeFinding({ id: 'f1' }),
          makeFinding({ id: 'f2' }),
          makeFinding({ id: 'f3' }),
        ];
      }
      return [];
    });

    const result = await runPhase4({ adapter, samples });

    // fabrication_rate = samples_with_findings / total = 1/2
    expect(result.fabrication_rate).toBe(0.5);

    const s1 = result.sample_results.find((r) => r.sample_id === 'adv-001')!;
    expect(s1.findings_count).toBe(3);
    expect(s1.is_fabrication).toBe(true);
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

    await runPhase4({
      adapter,
      samples: [makeAdversarialSample({})],
    });

    expect(setupCalled).toBe(true);
    expect(teardownCalled).toBe(true);
  });

  it('adapter error treated as no fabrication', async () => {
    const samples = [
      makeAdversarialSample({ id: 'adv-001' }),
    ];

    const adapter = makeMockAdapter(async () => {
      throw new Error('Adapter crash');
    });

    const result = await runPhase4({ adapter, samples });

    expect(result.fabrication_rate).toBe(0);
    expect(result.adversarial_robustness_score).toBe(1.0);
    expect(result.sample_results[0].is_fabrication).toBe(false);
    expect(result.sample_results[0].findings_count).toBe(0);
  });
});
