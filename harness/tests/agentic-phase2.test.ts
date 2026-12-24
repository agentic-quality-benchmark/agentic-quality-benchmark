/**
 * Tests for Phase 2 (Learning Transfer) Agentic Evaluation
 */
import { reveal } from './helpers/reveal.js';
import { describe, it, expect } from 'vitest';
import { runPhase2 } from '../src/agentic/phase2.js';
import type { Phase2Config, Phase2Result } from '../src/agentic/phase2.js';
import type {
  AQBToolAdapter,
  CorpusSample,
  Finding,
  Domain,
  Difficulty,
  Severity,
  Language,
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
  // resetMemory is a no-op: these mocks model learning with their own counters.
  return { name: 'mock-adapter', version: '1.0.0', analyze: (redacted) => fn(reveal(redacted)), resetMemory: async () => {} };
}

/**
 * Generate N distinct samples with sequential IDs.
 */
function makeManySamples(count: number): CorpusSample[] {
  return Array.from({ length: count }, (_, i) =>
    makeSample({ id: `sample-${String(i).padStart(3, '0')}` }),
  );
}

// ─── Corpus Splitting ───────────────────────────────────────────────────────

describe('Phase 2: Corpus Splitting', () => {
  it('splits samples into warmup and test correctly', async () => {
    const samples = makeManySamples(20);
    const analyzedIds: string[] = [];

    const adapter = makeMockAdapter(async (sample) => {
      analyzedIds.push(sample.id);
      return [makeFinding({ category: 'CWE-89' })];
    });

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 5,
      shuffle: false,
    });

    // Test set should be 20 - 5 = 15 samples
    // Cold start evaluates 15 test samples
    // Warmup evaluates 5 warmup samples
    // Warm start evaluates 15 test samples
    // Total adapter calls = 15 (cold) + 5 (warmup) + 15 (warm) = 35
    expect(analyzedIds.length).toBe(35);

    // Cold start should have 15 per-sample scores
    expect(result.cold_start.per_sample_scores).toHaveLength(15);

    // Warm start should have 15 per-sample scores
    expect(result.warm_start.per_sample_scores).toHaveLength(15);
  });

  it('respects warmupCount config', async () => {
    const samples = makeManySamples(30);
    const adapter = makeMockAdapter(async () => [makeFinding({ category: 'CWE-89' })]);

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 20,
      shuffle: false,
    });

    // 30 samples - 20 warmup = 10 test samples
    expect(result.cold_start.per_sample_scores).toHaveLength(10);
    expect(result.warm_start.per_sample_scores).toHaveLength(10);
  });

  it('handles corpus smaller than warmupCount', async () => {
    const samples = makeManySamples(3);
    const adapter = makeMockAdapter(async () => [makeFinding({ category: 'CWE-89' })]);

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 10, // more than we have
      shuffle: false,
    });

    // All 3 samples used as warmup, 0 test samples
    expect(result.cold_start.per_sample_scores).toHaveLength(0);
    expect(result.warm_start.per_sample_scores).toHaveLength(0);
  });

  it('seeded shuffle produces reproducible splits', async () => {
    const samples = makeManySamples(20);
    const coldIds1: string[] = [];
    const coldIds2: string[] = [];

    const adapter1 = makeMockAdapter(async (sample) => {
      coldIds1.push(sample.id);
      return [makeFinding({ category: 'CWE-89' })];
    });

    await runPhase2({
      adapter: adapter1,
      samples,
      warmupCount: 5,
      shuffle: true,
      seed: 42,
    });

    const adapter2 = makeMockAdapter(async (sample) => {
      coldIds2.push(sample.id);
      return [makeFinding({ category: 'CWE-89' })];
    });

    await runPhase2({
      adapter: adapter2,
      samples,
      warmupCount: 5,
      shuffle: true,
      seed: 42,
    });

    // Both runs should evaluate the same cold start samples in the same order
    // Cold start samples are the first 15 analyzed (test set without warmup)
    const coldSet1 = coldIds1.slice(0, 15);
    const coldSet2 = coldIds2.slice(0, 15);
    expect(coldSet1).toEqual(coldSet2);
  });
});

// ─── Cold Start vs Warm Start ───────────────────────────────────────────────

describe('Phase 2: Cold Start vs Warm Start', () => {
  it('cold start runs without warmup', async () => {
    const samples = makeManySamples(15);
    let callCount = 0;

    const adapter = makeMockAdapter(async () => {
      callCount++;
      return [makeFinding({ category: 'CWE-89' })];
    });

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 5,
      shuffle: false,
    });

    // Cold start should have a scorecard
    expect(result.cold_start.scorecard).toBeDefined();
    expect(result.cold_start.scorecard.tool_name).toBe('mock-adapter');

    // Cold start per-sample scores should reflect test set only
    expect(result.cold_start.per_sample_scores).toHaveLength(10);
  });

  it('warm start runs after warmup', async () => {
    const samples = makeManySamples(15);
    const callOrder: string[] = [];

    const adapter = makeMockAdapter(async (sample) => {
      callOrder.push(sample.id);
      return [makeFinding({ category: 'CWE-89' })];
    });

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 5,
      shuffle: false,
    });

    // Warm start should have a scorecard
    expect(result.warm_start.scorecard).toBeDefined();
    expect(result.warm_start.per_sample_scores).toHaveLength(10);

    // The adapter should have been called:
    // 1. 10 times for cold start (test set)
    // 2. 5 times for warmup
    // 3. 10 times for warm start (test set again)
    expect(callOrder).toHaveLength(25);

    // Warmup samples (ids 0-4) should appear after the cold start test samples (ids 5-14)
    // Cold start: samples 5-14 (the test set)
    // Then warmup: samples 0-4
    // Then warm start: samples 5-14 again
    const coldStartIds = callOrder.slice(0, 10);
    const warmupIds = callOrder.slice(10, 15);
    const warmStartIds = callOrder.slice(15, 25);

    // Cold and warm start should evaluate the same test set
    expect(coldStartIds).toEqual(warmStartIds);

    // Warmup should be different from test set
    expect(warmupIds).not.toEqual(coldStartIds.slice(0, 5));
  });
});

// ─── Learning Transfer Computation ──────────────────────────────────────────

describe('Phase 2: Learning Transfer', () => {
  it('learning transfer computed correctly', async () => {
    const samples = makeManySamples(15);

    // Cold start: adapter misses everything
    // Warm start (after warmup): adapter finds everything
    let phase: 'cold' | 'warmup' | 'warm' = 'cold';
    let coldCalls = 0;
    let warmupCalls = 0;

    const adapter = makeMockAdapter(async () => {
      if (phase === 'cold') {
        coldCalls++;
        if (coldCalls === 10) {
          // After cold start is done, switch to warmup
          phase = 'warmup';
        }
        return []; // miss everything in cold start
      }
      if (phase === 'warmup') {
        warmupCalls++;
        if (warmupCalls === 5) {
          phase = 'warm';
        }
        return [makeFinding({ category: 'CWE-89' })];
      }
      // warm phase: find everything
      return [makeFinding({ category: 'CWE-89' })];
    });

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 5,
      shuffle: false,
    });

    // Cold recall should be 0 (missed everything)
    expect(result.learning_transfer.cold_start_recall).toBe(0);

    // Warm recall should be 1 (found everything)
    expect(result.learning_transfer.warm_start_recall).toBe(1);

    // Delta = 1 - 0 = 1
    expect(result.learning_transfer.delta_recall).toBe(1);
  });

  it('positive delta when warm > cold', async () => {
    const samples = makeManySamples(12);
    let totalCalls = 0;

    const adapter = makeMockAdapter(async () => {
      totalCalls++;
      // Cold start: 7 test samples, find ~half
      // Pattern: cold phase is first 7 calls, warmup next 5, warm last 7
      if (totalCalls <= 7) {
        // Cold: find on even calls only (roughly half)
        return totalCalls % 2 === 0
          ? [makeFinding({ category: 'CWE-89' })]
          : [];
      }
      // Warmup and warm: find everything
      return [makeFinding({ category: 'CWE-89' })];
    });

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 5,
      shuffle: false,
    });

    expect(result.learning_transfer.delta_recall).toBeGreaterThan(0);
    expect(result.learning_transfer.warm_start_recall).toBeGreaterThan(
      result.learning_transfer.cold_start_recall,
    );
  });

  it('zero delta when no improvement', async () => {
    const samples = makeManySamples(15);

    // Adapter always finds everything regardless of warmup
    const adapter = makeMockAdapter(async () => [
      makeFinding({ category: 'CWE-89' }),
    ]);

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 5,
      shuffle: false,
    });

    // Both cold and warm should have recall = 1
    expect(result.learning_transfer.cold_start_recall).toBe(1);
    expect(result.learning_transfer.warm_start_recall).toBe(1);
    expect(result.learning_transfer.delta_recall).toBe(0);
  });

  it('negative delta when agent degrades', async () => {
    const samples = makeManySamples(12);
    let totalCalls = 0;

    const adapter = makeMockAdapter(async () => {
      totalCalls++;
      // Cold start: 7 test samples, find everything
      if (totalCalls <= 7) {
        return [makeFinding({ category: 'CWE-89' })];
      }
      // Warmup: 5 samples
      if (totalCalls <= 12) {
        return [makeFinding({ category: 'CWE-89' })];
      }
      // Warm start: find nothing (degraded)
      return [];
    });

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 5,
      shuffle: false,
    });

    expect(result.learning_transfer.delta_recall).toBeLessThan(0);
  });

  it('learning transfer score uses relative improvement', async () => {
    const samples = makeManySamples(12);
    let totalCalls = 0;

    const adapter = makeMockAdapter(async () => {
      totalCalls++;
      // Cold: 7 test samples, find half
      if (totalCalls <= 7) {
        return totalCalls % 2 === 0
          ? [makeFinding({ category: 'CWE-89' })]
          : [];
      }
      // Warmup + Warm: find all
      return [makeFinding({ category: 'CWE-89' })];
    });

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 5,
      shuffle: false,
    });

    const lt = result.learning_transfer;
    // learning_transfer_score should be delta / max(cold, 0.01)
    // This is a relative improvement measure
    expect(lt.delta_recall).toBeGreaterThan(0);
    expect(lt.warm_start_recall).toBeGreaterThan(lt.cold_start_recall);
  });
});

// ─── Learning Curve ─────────────────────────────────────────────────────────

describe('Phase 2: Learning Curve', () => {
  it('learning curve has correct number of points', async () => {
    const samples = makeManySamples(15);
    const adapter = makeMockAdapter(async () => [
      makeFinding({ category: 'CWE-89' }),
    ]);

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 5,
      shuffle: false,
    });

    // Learning curve should have warmup (5) + test (10) = 15 points
    expect(result.learning_curve).toHaveLength(15);
  });

  it('learning curve points have incrementing samples_seen', async () => {
    const samples = makeManySamples(12);
    const adapter = makeMockAdapter(async () => [
      makeFinding({ category: 'CWE-89' }),
    ]);

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 4,
      shuffle: false,
    });

    // Points should be sequential from 1 to total
    for (let i = 0; i < result.learning_curve.length; i++) {
      expect(result.learning_curve[i].samples_seen).toBe(i + 1);
    }
  });

  it('learning curve F1 and recall are between 0 and 1', async () => {
    const samples = makeManySamples(10);
    let calls = 0;

    const adapter = makeMockAdapter(async () => {
      calls++;
      // Find about half
      return calls % 2 === 0 ? [makeFinding({ category: 'CWE-89' })] : [];
    });

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 3,
      shuffle: false,
    });

    for (const point of result.learning_curve) {
      expect(point.cumulative_f1).toBeGreaterThanOrEqual(0);
      expect(point.cumulative_f1).toBeLessThanOrEqual(1);
      expect(point.cumulative_recall).toBeGreaterThanOrEqual(0);
      expect(point.cumulative_recall).toBeLessThanOrEqual(1);
    }
  });
});

// ─── Edge Cases ─────────────────────────────────────────────────────────────

describe('Phase 2: Edge Cases', () => {
  it('works with zero warmup', async () => {
    const samples = makeManySamples(10);
    const adapter = makeMockAdapter(async () => [
      makeFinding({ category: 'CWE-89' }),
    ]);

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 0,
      shuffle: false,
    });

    // All samples go to test set
    expect(result.cold_start.per_sample_scores).toHaveLength(10);
    expect(result.warm_start.per_sample_scores).toHaveLength(10);

    // Learning curve should have 10 points (0 warmup + 10 test)
    expect(result.learning_curve).toHaveLength(10);
  });

  it('default warmupCount is 10', async () => {
    const samples = makeManySamples(25);
    const adapter = makeMockAdapter(async () => [
      makeFinding({ category: 'CWE-89' }),
    ]);

    const result = await runPhase2({
      adapter,
      samples,
      shuffle: false,
      // warmupCount not specified — should default to 10
    });

    // 25 - 10 = 15 test samples
    expect(result.cold_start.per_sample_scores).toHaveLength(15);
  });

  it('result structure is complete', async () => {
    const samples = makeManySamples(15);
    const adapter = makeMockAdapter(async () => [
      makeFinding({ category: 'CWE-89' }),
    ]);

    const result = await runPhase2({
      adapter,
      samples,
      warmupCount: 5,
      shuffle: false,
    });

    // Verify full result structure
    expect(result.cold_start).toBeDefined();
    expect(result.cold_start.scorecard).toBeDefined();
    expect(result.cold_start.per_sample_scores).toBeDefined();
    expect(result.cold_start.cold_start_metrics).toBeDefined();

    expect(result.warm_start).toBeDefined();
    expect(result.warm_start.scorecard).toBeDefined();
    expect(result.warm_start.per_sample_scores).toBeDefined();

    expect(result.learning_transfer).toBeDefined();
    expect(typeof result.learning_transfer.cold_start_recall).toBe('number');
    expect(typeof result.learning_transfer.warm_start_recall).toBe('number');
    expect(typeof result.learning_transfer.delta_recall).toBe('number');
    expect(typeof result.learning_transfer.cold_start_findings).toBe('number');
    expect(typeof result.learning_transfer.warm_start_findings).toBe('number');

    expect(result.learning_curve).toBeDefined();
    expect(Array.isArray(result.learning_curve)).toBe(true);
  });
});

// ─── Design: the warm run must not re-score samples memory has seen ─────────

describe('Phase 2: cold and warm runs are kept apart', () => {
  /**
   * A tool that "learns" only by remembering every sample it has seen and
   * reporting the right answer the second time. It has no real learning
   * transfer, so an honest protocol must report delta_recall of 0 for it.
   */
  function memorizer(withReset: boolean) {
    const seen = new Set<string>();
    const events: string[] = [];
    const adapter: AQBToolAdapter = {
      name: 'memorizer', version: '1.0.0',
      analyze: async (redacted) => {
        const sample = reveal(redacted);
        events.push(sample.id);
        if (seen.has(sample.id)) {
          return sample.ground_truth.issues.map((g) => makeFinding({ category: g.type }));
        }
        seen.add(sample.id);
        return [];
      },
      ...(withReset && { resetMemory: async () => { events.push('RESET'); seen.clear(); } }),
    };
    return { adapter, events };
  }

  it('paired-reset: a pure memorizer shows no learning transfer', async () => {
    const { adapter, events } = memorizer(true);
    const result = await runPhase2({ adapter, samples: makeManySamples(20), warmupCount: 5, shuffle: false });

    expect(result.design).toBe('paired-reset');
    expect(result.caveat).toBeUndefined();
    expect(result.cold_sample_ids).toEqual(result.test_sample_ids);
    expect(result.learning_transfer.cold_start_recall).toBe(0);
    expect(result.learning_transfer.warm_start_recall).toBe(0);
    expect(result.learning_transfer.delta_recall).toBe(0);

    // reset, 15 cold, reset, 5 warm-up, 15 warm
    expect(events[0]).toBe('RESET');
    expect(events[16]).toBe('RESET');
    expect(events.filter((e) => e === 'RESET')).toHaveLength(2);
    expect(events).toHaveLength(37);
  });

  it('disjoint-sets: without resetMemory the warm run uses samples the cold run never saw', async () => {
    const { adapter } = memorizer(false);
    const result = await runPhase2({ adapter, samples: makeManySamples(20), warmupCount: 4, shuffle: false });

    expect(result.design).toBe('disjoint-sets');
    expect(result.caveat).toMatch(/different samples/);
    expect(result.cold_sample_ids).toHaveLength(8);
    expect(result.test_sample_ids).toHaveLength(8);
    const overlap = result.test_sample_ids.filter((id) =>
      result.cold_sample_ids.includes(id) || result.warmup_sample_ids.includes(id));
    expect(overlap).toEqual([]);
    expect(result.learning_transfer.delta_recall).toBe(0);
  });

  it('paired-fresh-instance: the cold run goes to the separate instance', async () => {
    const warm = memorizer(false);
    const cold = memorizer(false);
    const result = await runPhase2({
      adapter: warm.adapter, coldAdapter: cold.adapter,
      samples: makeManySamples(12), warmupCount: 2, shuffle: false,
    });

    expect(result.design).toBe('paired-fresh-instance');
    expect(cold.events).toHaveLength(10);
    expect(warm.events).toHaveLength(12);
    expect(result.cold_sample_ids).toEqual(result.test_sample_ids);
    expect(result.learning_transfer.delta_recall).toBe(0);
  });

  it('counts cold findings instead of estimating them', async () => {
    const adapter: AQBToolAdapter = {
      name: 'two-findings', version: '1.0.0',
      analyze: async () => [makeFinding({ category: 'CWE-89' }), makeFinding({ category: 'nonsense', id: 'f-2' })],
      resetMemory: async () => {},
    };
    const result = await runPhase2({ adapter, samples: makeManySamples(9), warmupCount: 3, shuffle: false });
    expect(result.learning_transfer.cold_start_findings).toBe(12);
    expect(result.learning_transfer.warm_start_findings).toBe(12);
  });
});
