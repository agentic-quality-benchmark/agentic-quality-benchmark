/**
 * Unit tests for the Evaluation Runner.
 *
 * Covers: full evaluation pipeline with mock adapter, concurrency control,
 * per-sample timeout, adapter failure handling, progress reporting,
 * domain filtering, limit filtering, scorecard generation, and
 * adapter setup/teardown lifecycle.
 */

import { reveal } from './helpers/reveal.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { runEvaluation } from '../src/runner.js';
import type { RunnerConfig, RunProgress, RunResult } from '../src/runner.js';
import { registry } from '../src/adapters/registry.js';
import type {
  AQBToolAdapter,
  CorpusSample,
  Finding,
  Domain,
} from '../src/types.js';

// ─── Test Fixtures ──────────────────────────────────────────────────────────

const FIXTURE_DIR = path.join(__dirname, '__fixtures__', 'runner-corpus');

function makeSample(overrides: Partial<CorpusSample> = {}): CorpusSample {
  return {
    id: 'security-sqli-001',
    domain: 'security',
    category: 'sql-injection',
    language: 'typescript',
    difficulty: 3,
    files: [{ path: 'app.ts', content: 'const q = `SELECT * FROM users WHERE id = ${id}`;' }],
    ground_truth: {
      issues: [
        {
          type: 'CWE-89',
          severity: 'critical',
          location: { file: 'app.ts', line_start: 1, line_end: 1 },
          description: 'SQL injection via template literal',
          fix_available: true,
        },
      ],
      false_positives: [],
    },
    metadata: {
      source: 'synthetic',
      sourcing_method: 'synthetic',
      human_verified: true,
      verification_date: '2026-03-01',
      verified_by: ['reviewer-1', 'reviewer-2'],
    },
    ...overrides,
  };
}

function makeDefectSample(id: string): CorpusSample {
  return makeSample({
    id,
    domain: 'defects',
    category: 'null-deref',
    ground_truth: {
      issues: [
        {
          type: 'null-deref',
          severity: 'high',
          location: { file: 'app.ts', line_start: 1, line_end: 1 },
          description: 'Possible null dereference',
          fix_available: false,
        },
      ],
      false_positives: [],
    },
  });
}

/**
 * Perfect adapter: returns findings that exactly match ground truth.
 */
function createPerfectAdapter(): AQBToolAdapter {
  return {
    name: 'perfect-test',
    version: '1.0.0',
    setup: vi.fn().mockResolvedValue(undefined),
    teardown: vi.fn().mockResolvedValue(undefined),
    analyze: vi.fn().mockImplementation(async (redacted: CorpusSample): Promise<Finding[]> => {
      const sample = reveal(redacted);
      return sample.ground_truth.issues.map((issue, idx) => ({
        id: `finding-${sample.id}-${idx}`,
        domain: sample.domain as Domain,
        category: issue.type,
        severity: issue.severity,
        location: { ...issue.location },
        description: issue.description,
        confidence: 1.0,
      }));
    }),
  };
}

/**
 * Blind adapter: always returns empty findings.
 */
function createBlindAdapter(): AQBToolAdapter {
  return {
    name: 'blind-test',
    version: '1.0.0',
    setup: vi.fn().mockResolvedValue(undefined),
    teardown: vi.fn().mockResolvedValue(undefined),
    analyze: vi.fn().mockResolvedValue([]),
  };
}

/**
 * Failing adapter: throws on specific sample IDs.
 */
function createFailingAdapter(failOnIds: Set<string>): AQBToolAdapter {
  return {
    name: 'failing-test',
    version: '1.0.0',
    setup: vi.fn().mockResolvedValue(undefined),
    teardown: vi.fn().mockResolvedValue(undefined),
    analyze: vi.fn().mockImplementation(async (redacted: CorpusSample): Promise<Finding[]> => {
      const sample = reveal(redacted);
      if (failOnIds.has(sample.id)) {
        throw new Error(`Adapter failure on sample ${sample.id}`);
      }
      return sample.ground_truth.issues.map((issue, idx) => ({
        id: `finding-${sample.id}-${idx}`,
        domain: sample.domain as Domain,
        category: issue.type,
        severity: issue.severity,
        location: { ...issue.location },
        description: issue.description,
        confidence: 1.0,
      }));
    }),
  };
}

/**
 * Slow adapter: introduces artificial delay for concurrency/timeout testing.
 */
function createSlowAdapter(delayMs: number): AQBToolAdapter {
  return {
    name: 'slow-test',
    version: '1.0.0',
    setup: vi.fn().mockResolvedValue(undefined),
    teardown: vi.fn().mockResolvedValue(undefined),
    analyze: vi.fn().mockImplementation(async (redacted: CorpusSample): Promise<Finding[]> => {
      const sample = reveal(redacted);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return sample.ground_truth.issues.map((issue, idx) => ({
        id: `finding-${sample.id}-${idx}`,
        domain: sample.domain as Domain,
        category: issue.type,
        severity: issue.severity,
        location: { ...issue.location },
        description: issue.description,
        confidence: 1.0,
      }));
    }),
  };
}

// ─── Fixture Setup ──────────────────────────────────────────────────────────

function writeFixtureSample(sample: CorpusSample): void {
  const dir = path.join(FIXTURE_DIR, sample.domain);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${sample.id}.json`),
    JSON.stringify(sample, null, 2),
  );
}

function setupFixtures(samples: CorpusSample[]): void {
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  for (const sample of samples) {
    writeFixtureSample(sample);
  }
}

function cleanFixtures(): void {
  if (fs.existsSync(FIXTURE_DIR)) {
    fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
  }
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('Evaluation Runner', () => {
  beforeEach(() => {
    registry.clear();
    cleanFixtures();
  });

  afterEach(() => {
    registry.clear();
    cleanFixtures();
  });

  // ─── Basic pipeline ─────────────────────────────────────────────────────

  describe('basic evaluation pipeline', () => {
    it('should run evaluation with a perfect adapter and produce valid scorecard', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
      ];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 2,
        timeout: 5000,
      });

      expect(result.samples_processed).toBe(2);
      expect(result.samples_failed).toBe(0);
      expect(result.errors).toHaveLength(0);
      expect(result.raw.true_positives).toHaveLength(2);
      expect(result.raw.false_positives).toHaveLength(0);
      expect(result.raw.false_negatives).toHaveLength(0);

      // Scorecard should have correct aggregate metrics
      expect(result.scorecard.tool_name).toBe('perfect-test');
      expect(result.scorecard.tool_version).toBe('1.0.0');
      expect(result.scorecard.aggregate.precision).toBeCloseTo(1.0, 5);
      expect(result.scorecard.aggregate.recall).toBeCloseTo(1.0, 5);
      expect(result.scorecard.aggregate.f1).toBeCloseTo(1.0, 5);
      expect(result.scorecard.sample_count).toBe(2);
      expect(result.duration_ms).toBeGreaterThanOrEqual(0);
    });

    it('should produce valid RunResult structure', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      // Check all fields exist
      expect(result).toHaveProperty('scorecard');
      expect(result).toHaveProperty('raw');
      expect(result).toHaveProperty('samples_processed');
      expect(result).toHaveProperty('samples_failed');
      expect(result).toHaveProperty('errors');
      expect(result).toHaveProperty('duration_ms');
      expect(result.raw).toHaveProperty('true_positives');
      expect(result.raw).toHaveProperty('false_positives');
      expect(result.raw).toHaveProperty('false_negatives');
    });
  });

  // ─── Adapter setup/teardown ──────────────────────────────────────────────

  describe('adapter lifecycle', () => {
    it('should call adapter setup() before processing samples', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(adapter.setup).toHaveBeenCalledTimes(1);
    });

    it('should call adapter teardown() after processing samples', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(adapter.teardown).toHaveBeenCalledTimes(1);
    });

    it('should call setup() before analyze() and teardown() after', async () => {
      const callOrder: string[] = [];

      const adapter: AQBToolAdapter = {
        name: 'lifecycle-test',
        version: '1.0.0',
        setup: vi.fn().mockImplementation(async () => { callOrder.push('setup'); }),
        teardown: vi.fn().mockImplementation(async () => { callOrder.push('teardown'); }),
        analyze: vi.fn().mockImplementation(async () => {
          callOrder.push('analyze');
          return [];
        }),
      };
      registry.register(adapter);

      const samples = [makeSample()];
      setupFixtures(samples);

      await runEvaluation({
        adapter: 'lifecycle-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(callOrder).toEqual(['setup', 'analyze', 'teardown']);
    });

    it('should call adapter teardown() even when an unexpected error aborts the run', async () => {
      const adapter = createPerfectAdapter();
      registry.register(adapter);
      setupFixtures([makeSample()]);

      await expect(
        runEvaluation({
          adapter: 'perfect-test',
          corpusDir: FIXTURE_DIR,
          concurrency: 1,
          timeout: 5000,
          onProgress: () => {
            throw new Error('progress callback boom');
          },
        }),
      ).rejects.toThrow('progress callback boom');

      expect(adapter.setup).toHaveBeenCalledTimes(1);
      expect(adapter.teardown).toHaveBeenCalledTimes(1);
    });

    it('should preserve the primary error if adapter teardown() also throws', async () => {
      const adapter = createPerfectAdapter();
      adapter.teardown = vi.fn().mockRejectedValue(new Error('teardown boom'));
      registry.register(adapter);
      setupFixtures([makeSample()]);

      await expect(
        runEvaluation({
          adapter: 'perfect-test',
          corpusDir: FIXTURE_DIR,
          concurrency: 1,
          timeout: 5000,
          onProgress: () => {
            throw new Error('primary boom');
          },
        }),
      ).rejects.toThrow('primary boom');

      expect(adapter.teardown).toHaveBeenCalledTimes(1);
    });
  });

  // ─── Adapter not found ───────────────────────────────────────────────────

  describe('adapter resolution', () => {
    it('should throw when adapter is not registered', async () => {
      setupFixtures([makeSample()]);

      await expect(
        runEvaluation({
          adapter: 'nonexistent',
          corpusDir: FIXTURE_DIR,
          concurrency: 1,
          timeout: 5000,
        }),
      ).rejects.toThrow('Adapter "nonexistent" not found in registry');
    });
  });

  // ─── Domain filtering ───────────────────────────────────────────────────

  describe('domain filtering', () => {
    it('should only process samples matching specified domains', async () => {
      const secSample = makeSample({ id: 'security-sqli-001', domain: 'security' });
      const defSample = makeDefectSample('defects-null-001');
      setupFixtures([secSample, defSample]);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        domains: ['security'],
      });

      expect(result.samples_processed).toBe(1);
      expect(adapter.analyze).toHaveBeenCalledTimes(1);

      // The processed sample should be the security one
      const processedSampleId = reveal((adapter.analyze as ReturnType<typeof vi.fn>).mock.calls[0][0]).id;
      expect(processedSampleId).toBe('security-sqli-001');
    });

    it('should process all domains when domains filter is not set', async () => {
      const secSample = makeSample({ id: 'security-sqli-001', domain: 'security' });
      const defSample = makeDefectSample('defects-null-001');
      setupFixtures([secSample, defSample]);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 2,
        timeout: 5000,
      });

      expect(result.samples_processed).toBe(2);
    });

    it('should return zero samples when domain filter matches nothing', async () => {
      const secSample = makeSample({ id: 'security-sqli-001', domain: 'security' });
      setupFixtures([secSample]);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        domains: ['defects'],
      });

      expect(result.samples_processed).toBe(0);
      expect(adapter.analyze).not.toHaveBeenCalled();
    });
  });

  // ─── Limit filtering ────────────────────────────────────────────────────

  describe('limit filtering', () => {
    it('should process at most `limit` samples', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
        makeSample({ id: 'security-sqli-003' }),
      ];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 4,
        timeout: 5000,
        limit: 2,
      });

      expect(result.samples_processed).toBe(2);
      expect(adapter.analyze).toHaveBeenCalledTimes(2);
    });

    it('should process all samples when limit exceeds sample count', async () => {
      const samples = [makeSample({ id: 'security-sqli-001' })];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        limit: 100,
      });

      expect(result.samples_processed).toBe(1);
    });
  });

  // ─── Per-sample timeout ──────────────────────────────────────────────────

  describe('per-sample timeout', () => {
    it('should fail samples that exceed the timeout', async () => {
      const samples = [makeSample({ id: 'security-sqli-001' })];
      setupFixtures(samples);

      const slowAdapter = createSlowAdapter(500);
      registry.register(slowAdapter);

      const result = await runEvaluation({
        adapter: 'slow-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 50, // Very short timeout
      });

      expect(result.samples_processed).toBe(0);
      expect(result.samples_failed).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].sample_id).toBe('security-sqli-001');
      expect(result.errors[0].error).toContain('Timed out');
    });

    it('should succeed when timeout is generous', async () => {
      const samples = [makeSample({ id: 'security-sqli-001' })];
      setupFixtures(samples);

      const slowAdapter = createSlowAdapter(10);
      registry.register(slowAdapter);

      const result = await runEvaluation({
        adapter: 'slow-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(result.samples_processed).toBe(1);
      expect(result.samples_failed).toBe(0);
    });
  });

  // ─── Error isolation ─────────────────────────────────────────────────────

  describe('error isolation', () => {
    it('should continue processing when an individual sample fails', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
        makeSample({ id: 'security-sqli-003' }),
      ];
      setupFixtures(samples);

      const adapter = createFailingAdapter(new Set(['security-sqli-002']));
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'failing-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(result.samples_processed).toBe(2);
      expect(result.samples_failed).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].sample_id).toBe('security-sqli-002');
      expect(result.errors[0].error).toContain('Adapter failure');

      // The other two samples should have produced results
      expect(result.raw.true_positives).toHaveLength(2);
    });

    it('should record errors with sample ID and error message', async () => {
      const samples = [makeSample({ id: 'security-sqli-001' })];
      setupFixtures(samples);

      const adapter: AQBToolAdapter = {
        name: 'error-test',
        version: '1.0.0',
        analyze: vi.fn().mockRejectedValue(new Error('Some analysis error')),
      };
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'error-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toEqual({
        sample_id: 'security-sqli-001',
        error: 'Some analysis error',
      });
    });
  });

  // ─── Progress reporting ──────────────────────────────────────────────────

  describe('progress reporting', () => {
    it('should call onProgress after each sample completes', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
        makeSample({ id: 'security-sqli-003' }),
      ];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const progressCalls: RunProgress[] = [];

      await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        onProgress: (p) => progressCalls.push({ ...p }),
      });

      expect(progressCalls).toHaveLength(3);

      // Each call should have increasing completed count
      expect(progressCalls[0].completed).toBe(1);
      expect(progressCalls[1].completed).toBe(2);
      expect(progressCalls[2].completed).toBe(3);

      // Total should always be 3
      for (const p of progressCalls) {
        expect(p.total).toBe(3);
        expect(p.elapsed_ms).toBeGreaterThanOrEqual(0);
        expect(p.current_sample).toBeTruthy();
      }
    });

    it('should report progress even for failed samples', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
      ];
      setupFixtures(samples);

      const adapter = createFailingAdapter(new Set(['security-sqli-001']));
      registry.register(adapter);

      const progressCalls: RunProgress[] = [];

      await runEvaluation({
        adapter: 'failing-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        onProgress: (p) => progressCalls.push({ ...p }),
      });

      expect(progressCalls).toHaveLength(2);
    });
  });

  // ─── Concurrency control ────────────────────────────────────────────────

  describe('concurrency control', () => {
    it('should respect the concurrency limit', async () => {
      const samples = Array.from({ length: 6 }, (_, i) =>
        makeSample({ id: `security-sqli-${String(i + 1).padStart(3, '0')}` }),
      );
      setupFixtures(samples);

      let maxConcurrent = 0;
      let currentConcurrent = 0;

      const adapter: AQBToolAdapter = {
        name: 'concurrency-test',
        version: '1.0.0',
        analyze: vi.fn().mockImplementation(async (redacted: CorpusSample): Promise<Finding[]> => {
      const sample = reveal(redacted);
          currentConcurrent++;
          maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
          await new Promise((resolve) => setTimeout(resolve, 50));
          currentConcurrent--;
          return sample.ground_truth.issues.map((issue, idx) => ({
            id: `finding-${sample.id}-${idx}`,
            domain: sample.domain as Domain,
            category: issue.type,
            severity: issue.severity,
            location: { ...issue.location },
            description: issue.description,
            confidence: 1.0,
          }));
        }),
      };
      registry.register(adapter);

      const concurrencyLimit = 2;

      await runEvaluation({
        adapter: 'concurrency-test',
        corpusDir: FIXTURE_DIR,
        concurrency: concurrencyLimit,
        timeout: 5000,
      });

      expect(maxConcurrent).toBeLessThanOrEqual(concurrencyLimit);
      expect(maxConcurrent).toBeGreaterThanOrEqual(1);
      // With 6 samples and delay, we expect maxConcurrent to hit exactly 2
      expect(maxConcurrent).toBe(2);
    });

    it('should handle concurrency of 1 (sequential)', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
      ];
      setupFixtures(samples);

      let maxConcurrent = 0;
      let currentConcurrent = 0;

      const adapter: AQBToolAdapter = {
        name: 'seq-test',
        version: '1.0.0',
        analyze: vi.fn().mockImplementation(async (redacted: CorpusSample): Promise<Finding[]> => {
      const sample = reveal(redacted);
          currentConcurrent++;
          maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
          await new Promise((resolve) => setTimeout(resolve, 20));
          currentConcurrent--;
          return [];
        }),
      };
      registry.register(adapter);

      await runEvaluation({
        adapter: 'seq-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(maxConcurrent).toBe(1);
    });
  });

  // ─── Scorecard generation ───────────────────────────────────────────────

  describe('scorecard generation', () => {
    it('should produce a scorecard with correct tool metadata', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(result.scorecard.tool_name).toBe('perfect-test');
      expect(result.scorecard.tool_version).toBe('1.0.0');
      expect(result.scorecard.corpus_version).toBe('v0.1');
      expect(result.scorecard.sample_count).toBe(1);
      expect(result.scorecard.run_date).toBeTruthy();
    });

    it('should read corpus_version from manifest.json when present', async () => {
      setupFixtures([makeSample()]);
      fs.writeFileSync(
        path.join(FIXTURE_DIR, 'manifest.json'),
        JSON.stringify({
          version: '0.2.0',
          domains: {
            security: { categories: ['sql-injection'], target_samples: 10, current_samples: 1, status: 'in-progress' },
          },
        }),
      );

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(result.scorecard.corpus_version).toBe('0.2.0');
    });

    it('should produce scorecard with per-domain breakdown', async () => {
      const secSample = makeSample({ id: 'security-sqli-001', domain: 'security' });
      const defSample = makeDefectSample('defects-null-001');
      setupFixtures([secSample, defSample]);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 2,
        timeout: 5000,
      });

      expect(result.scorecard.by_domain).toHaveProperty('security');
      expect(result.scorecard.by_domain).toHaveProperty('defects');
      expect(result.scorecard.by_domain['security'].precision).toBeCloseTo(1.0, 5);
      expect(result.scorecard.by_domain['defects'].precision).toBeCloseTo(1.0, 5);
    });

    it('should produce scorecard with blind adapter showing recall=0', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createBlindAdapter();
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'blind-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(result.scorecard.aggregate.recall).toBeCloseTo(0, 5);
      expect(result.scorecard.aggregate.precision).toBeCloseTo(0, 5);
      expect(result.raw.false_negatives).toHaveLength(1);
    });
  });

  // ─── Empty corpus ────────────────────────────────────────────────────────

  describe('edge cases', () => {
    it('should handle empty corpus directory gracefully', async () => {
      fs.mkdirSync(FIXTURE_DIR, { recursive: true });

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'perfect-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(result.samples_processed).toBe(0);
      expect(result.samples_failed).toBe(0);
      expect(result.errors).toHaveLength(0);
      expect(adapter.analyze).not.toHaveBeenCalled();
    });

    it('should handle adapter with no setup/teardown methods', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const minimalAdapter: AQBToolAdapter = {
        name: 'minimal-test',
        version: '1.0.0',
        analyze: vi.fn().mockResolvedValue([]),
      };
      registry.register(minimalAdapter);

      // Should not throw even without setup/teardown
      const result = await runEvaluation({
        adapter: 'minimal-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(result.samples_processed).toBe(1);
    });

    it('should handle all samples failing', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
      ];
      setupFixtures(samples);

      const adapter = createFailingAdapter(
        new Set(['security-sqli-001', 'security-sqli-002']),
      );
      registry.register(adapter);

      const result = await runEvaluation({
        adapter: 'failing-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 2,
        timeout: 5000,
      });

      expect(result.samples_processed).toBe(0);
      expect(result.samples_failed).toBe(2);
      expect(result.errors).toHaveLength(2);
      expect(result.raw.true_positives).toHaveLength(0);
      expect(result.raw.false_positives).toHaveLength(0);
      // Each failed sample's one issue is a miss, not an absence
      expect(result.raw.false_negatives).toHaveLength(2);
      expect(result.scorecard.aggregate.recall).toBe(0);
    });
  });
});
