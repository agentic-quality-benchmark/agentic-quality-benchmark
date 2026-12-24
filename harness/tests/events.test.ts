/**
 * Unit tests for the Runner Event System.
 *
 * Covers: event emission order, payload correctness, error/timeout events,
 * backward compatibility (no emitter), and concurrency behavior.
 */

import { reveal } from './helpers/reveal.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { runEvaluation } from '../src/runner.js';
import type { RunnerConfig } from '../src/runner.js';
import { RunnerEventEmitter } from '../src/events.js';
import type {
  RunStartEvent,
  RunCompleteEvent,
  SampleStartEvent,
  SampleCompleteEvent,
  SampleErrorEvent,
  MatchCompleteEvent,
  AdapterLifecycleEvent,
} from '../src/events.js';
import { registry } from '../src/adapters/registry.js';
import type {
  AQBToolAdapter,
  CorpusSample,
  Finding,
  Domain,
} from '../src/types.js';

// ─── Test Fixtures ──────────────────────────────────────────────────────────

const FIXTURE_DIR = path.join(__dirname, '__fixtures__', 'events-corpus');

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

function createPerfectAdapter(): AQBToolAdapter {
  return {
    name: 'events-test',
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

function createFailingAdapter(): AQBToolAdapter {
  return {
    name: 'failing-events-test',
    version: '1.0.0',
    setup: vi.fn().mockResolvedValue(undefined),
    teardown: vi.fn().mockResolvedValue(undefined),
    analyze: vi.fn().mockRejectedValue(new Error('Adapter crashed')),
  };
}

function createSlowAdapter(delayMs: number): AQBToolAdapter {
  return {
    name: 'slow-events-test',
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

describe('Runner Event System', () => {
  beforeEach(() => {
    registry.clear();
    cleanFixtures();
  });

  afterEach(() => {
    registry.clear();
    cleanFixtures();
  });

  // ─── Event emission order ────────────────────────────────────────────────

  describe('event emission order', () => {
    it('should emit events in correct lifecycle order for a single sample', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      const eventLog: string[] = [];

      emitter.on('run:start', () => eventLog.push('run:start'));
      emitter.on('adapter:setup', () => eventLog.push('adapter:setup'));
      emitter.on('sample:start', () => eventLog.push('sample:start'));
      emitter.on('match:complete', () => eventLog.push('match:complete'));
      emitter.on('sample:complete', () => eventLog.push('sample:complete'));
      emitter.on('adapter:teardown', () => eventLog.push('adapter:teardown'));
      emitter.on('run:complete', () => eventLog.push('run:complete'));

      await runEvaluation({
        adapter: 'events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        events: emitter,
      });

      expect(eventLog).toEqual([
        'run:start',
        'adapter:setup',
        'sample:start',
        'match:complete',
        'sample:complete',
        'adapter:teardown',
        'run:complete',
      ]);
    });

    it('should emit events in correct order for multiple samples', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
      ];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      const eventLog: string[] = [];

      emitter.on('run:start', () => eventLog.push('run:start'));
      emitter.on('adapter:setup', () => eventLog.push('adapter:setup'));
      emitter.on('sample:start', () => eventLog.push('sample:start'));
      emitter.on('match:complete', () => eventLog.push('match:complete'));
      emitter.on('sample:complete', () => eventLog.push('sample:complete'));
      emitter.on('adapter:teardown', () => eventLog.push('adapter:teardown'));
      emitter.on('run:complete', () => eventLog.push('run:complete'));

      await runEvaluation({
        adapter: 'events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        events: emitter,
      });

      // run:start and adapter:setup should be first
      expect(eventLog[0]).toBe('run:start');
      expect(eventLog[1]).toBe('adapter:setup');

      // adapter:teardown and run:complete should be last
      expect(eventLog[eventLog.length - 2]).toBe('adapter:teardown');
      expect(eventLog[eventLog.length - 1]).toBe('run:complete');

      // Each sample should have sample:start -> match:complete -> sample:complete
      // With concurrency 1 and 2 samples, we expect 2 sets of per-sample events
      const perSampleEvents = eventLog.slice(2, -2);
      expect(perSampleEvents).toEqual([
        'sample:start', 'match:complete', 'sample:complete',
        'sample:start', 'match:complete', 'sample:complete',
      ]);
    });
  });

  // ─── run:start payload ───────────────────────────────────────────────────

  describe('run:start event', () => {
    it('should have correct sample count', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
        makeSample({ id: 'security-sqli-003' }),
      ];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      let startEvent: RunStartEvent | undefined;

      emitter.on('run:start', (data) => { startEvent = data; });

      await runEvaluation({
        adapter: 'events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 2,
        timeout: 5000,
        events: emitter,
      });

      expect(startEvent).toBeDefined();
      expect(startEvent!.adapter).toBe('events-test');
      expect(startEvent!.total_samples).toBe(3);
      expect(startEvent!.concurrency).toBe(2);
      expect(startEvent!.timestamp).toBeTruthy();
      // Timestamp should be a valid ISO 8601 string
      expect(() => new Date(startEvent!.timestamp)).not.toThrow();
      expect(new Date(startEvent!.timestamp).toISOString()).toBe(startEvent!.timestamp);
    });

    it('should reflect filtered sample count when domains filter applied', async () => {
      const secSample = makeSample({ id: 'security-sqli-001', domain: 'security' });
      const defSample = makeSample({ id: 'defects-null-001', domain: 'defects', category: 'null-deref' });
      setupFixtures([secSample, defSample]);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      let startEvent: RunStartEvent | undefined;

      emitter.on('run:start', (data) => { startEvent = data; });

      await runEvaluation({
        adapter: 'events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        domains: ['security'],
        events: emitter,
      });

      expect(startEvent!.total_samples).toBe(1);
    });
  });

  // ─── sample:complete payload ─────────────────────────────────────────────

  describe('sample:complete event', () => {
    it('should have correct findings count and match counts', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      const completeEvents: SampleCompleteEvent[] = [];

      emitter.on('sample:complete', (data) => { completeEvents.push(data); });

      await runEvaluation({
        adapter: 'events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        events: emitter,
      });

      expect(completeEvents).toHaveLength(1);
      const evt = completeEvents[0];
      expect(evt.sample_id).toBe('security-sqli-001');
      expect(evt.domain).toBe('security');
      expect(evt.findings_count).toBe(1);
      expect(evt.tp_count).toBe(1);
      expect(evt.fp_count).toBe(0);
      expect(evt.fn_count).toBe(0);
      expect(evt.latency_ms).toBeGreaterThanOrEqual(0);
      expect(evt.timestamp).toBeTruthy();
    });
  });

  // ─── match:complete payload ──────────────────────────────────────────────

  describe('match:complete event', () => {
    it('should have correct TP/FP/FN counts', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      const matchEvents: MatchCompleteEvent[] = [];

      emitter.on('match:complete', (data) => { matchEvents.push(data); });

      await runEvaluation({
        adapter: 'events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        events: emitter,
      });

      expect(matchEvents).toHaveLength(1);
      expect(matchEvents[0].sample_id).toBe('security-sqli-001');
      expect(matchEvents[0].tp_count).toBe(1);
      expect(matchEvents[0].fp_count).toBe(0);
      expect(matchEvents[0].fn_count).toBe(0);
    });
  });

  // ─── sample:error on adapter failure ─────────────────────────────────────

  describe('sample:error event', () => {
    it('should be emitted when adapter throws', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createFailingAdapter();
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      const errorEvents: SampleErrorEvent[] = [];

      emitter.on('sample:error', (data) => { errorEvents.push(data); });

      await runEvaluation({
        adapter: 'failing-events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        events: emitter,
      });

      expect(errorEvents).toHaveLength(1);
      expect(errorEvents[0].sample_id).toBe('security-sqli-001');
      expect(errorEvents[0].error).toContain('Adapter crashed');
      expect(errorEvents[0].timestamp).toBeTruthy();
    });

    it('should not emit sample:complete or match:complete on failure', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createFailingAdapter();
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      const eventLog: string[] = [];

      emitter.on('sample:complete', () => eventLog.push('sample:complete'));
      emitter.on('match:complete', () => eventLog.push('match:complete'));
      emitter.on('sample:error', () => eventLog.push('sample:error'));

      await runEvaluation({
        adapter: 'failing-events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        events: emitter,
      });

      expect(eventLog).toEqual(['sample:error']);
    });
  });

  // ─── sample:timeout event ────────────────────────────────────────────────

  describe('sample:timeout event', () => {
    it('should be emitted when adapter exceeds timeout', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createSlowAdapter(500);
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      const timeoutEvents: SampleErrorEvent[] = [];
      const errorEvents: SampleErrorEvent[] = [];

      emitter.on('sample:timeout', (data) => { timeoutEvents.push(data); });
      emitter.on('sample:error', (data) => { errorEvents.push(data); });

      await runEvaluation({
        adapter: 'slow-events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 50,
        events: emitter,
      });

      expect(timeoutEvents).toHaveLength(1);
      expect(timeoutEvents[0].sample_id).toBe('security-sqli-001');
      expect(timeoutEvents[0].error).toContain('Timed out');
      // sample:error should NOT be emitted for timeouts
      expect(errorEvents).toHaveLength(0);
    });
  });

  // ─── run:complete event ──────────────────────────────────────────────────

  describe('run:complete event', () => {
    it('should have final stats', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
      ];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      let completeEvent: RunCompleteEvent | undefined;

      emitter.on('run:complete', (data) => { completeEvent = data; });

      await runEvaluation({
        adapter: 'events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 2,
        timeout: 5000,
        events: emitter,
      });

      expect(completeEvent).toBeDefined();
      expect(completeEvent!.adapter).toBe('events-test');
      expect(completeEvent!.samples_processed).toBe(2);
      expect(completeEvent!.samples_failed).toBe(0);
      expect(completeEvent!.duration_ms).toBeGreaterThanOrEqual(0);
      expect(completeEvent!.timestamp).toBeTruthy();
    });

    it('should include failed sample counts', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
      ];
      setupFixtures(samples);

      // Adapter that fails on one specific sample
      const adapter: AQBToolAdapter = {
        name: 'partial-fail-test',
        version: '1.0.0',
        setup: vi.fn().mockResolvedValue(undefined),
        teardown: vi.fn().mockResolvedValue(undefined),
        analyze: vi.fn().mockImplementation(async (redacted: CorpusSample): Promise<Finding[]> => {
      const sample = reveal(redacted);
          if (sample.id === 'security-sqli-001') {
            throw new Error('Intentional failure');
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
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      let completeEvent: RunCompleteEvent | undefined;

      emitter.on('run:complete', (data) => { completeEvent = data; });

      await runEvaluation({
        adapter: 'partial-fail-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        events: emitter,
      });

      expect(completeEvent!.samples_processed).toBe(1);
      expect(completeEvent!.samples_failed).toBe(1);
    });
  });

  // ─── Backward compatibility ──────────────────────────────────────────────

  describe('backward compatibility', () => {
    it('should not fail when no event emitter is provided', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      // No events field in config
      const result = await runEvaluation({
        adapter: 'events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      expect(result.samples_processed).toBe(1);
      expect(result.samples_failed).toBe(0);
    });

    it('should produce identical results with and without event emitter', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
      ];
      setupFixtures(samples);

      const adapter1 = createPerfectAdapter();
      adapter1.name = 'events-test-a';
      registry.register(adapter1);

      const resultWithoutEvents = await runEvaluation({
        adapter: 'events-test-a',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
      });

      registry.clear();
      const adapter2 = createPerfectAdapter();
      adapter2.name = 'events-test-b';
      registry.register(adapter2);

      const emitter = new RunnerEventEmitter();

      const resultWithEvents = await runEvaluation({
        adapter: 'events-test-b',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        events: emitter,
      });

      expect(resultWithoutEvents.samples_processed).toBe(resultWithEvents.samples_processed);
      expect(resultWithoutEvents.samples_failed).toBe(resultWithEvents.samples_failed);
      expect(resultWithoutEvents.raw.true_positives.length).toBe(resultWithEvents.raw.true_positives.length);
      expect(resultWithoutEvents.raw.false_positives.length).toBe(resultWithEvents.raw.false_positives.length);
      expect(resultWithoutEvents.raw.false_negatives.length).toBe(resultWithEvents.raw.false_negatives.length);
    });
  });

  // ─── Concurrency ─────────────────────────────────────────────────────────

  describe('events with concurrency', () => {
    it('should emit events for all samples when running concurrently', async () => {
      const samples = Array.from({ length: 6 }, (_, i) =>
        makeSample({ id: `security-sqli-${String(i + 1).padStart(3, '0')}` }),
      );
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      const sampleStartIds: string[] = [];
      const sampleCompleteIds: string[] = [];
      const matchCompleteIds: string[] = [];

      emitter.on('sample:start', (data) => { sampleStartIds.push(data.sample_id); });
      emitter.on('sample:complete', (data) => { sampleCompleteIds.push(data.sample_id); });
      emitter.on('match:complete', (data) => { matchCompleteIds.push(data.sample_id); });

      await runEvaluation({
        adapter: 'events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 3,
        timeout: 5000,
        events: emitter,
      });

      // All 6 samples should have start, complete, and match events
      expect(sampleStartIds).toHaveLength(6);
      expect(sampleCompleteIds).toHaveLength(6);
      expect(matchCompleteIds).toHaveLength(6);

      // Every sample ID should appear exactly once in each list
      const expectedIds = samples.map((s) => s.id).sort();
      expect([...sampleStartIds].sort()).toEqual(expectedIds);
      expect([...sampleCompleteIds].sort()).toEqual(expectedIds);
      expect([...matchCompleteIds].sort()).toEqual(expectedIds);
    });

    it('should have correct sample indices in sample:start events', async () => {
      const samples = [
        makeSample({ id: 'security-sqli-001' }),
        makeSample({ id: 'security-sqli-002' }),
        makeSample({ id: 'security-sqli-003' }),
      ];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      const startEvents: SampleStartEvent[] = [];

      emitter.on('sample:start', (data) => { startEvents.push(data); });

      await runEvaluation({
        adapter: 'events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        events: emitter,
      });

      expect(startEvents).toHaveLength(3);
      // With concurrency 1, samples are processed sequentially in order
      expect(startEvents[0].index).toBe(0);
      expect(startEvents[1].index).toBe(1);
      expect(startEvents[2].index).toBe(2);
    });
  });

  // ─── adapter:setup and adapter:teardown events ───────────────────────────

  describe('adapter lifecycle events', () => {
    it('should emit adapter:setup and adapter:teardown', async () => {
      const samples = [makeSample()];
      setupFixtures(samples);

      const adapter = createPerfectAdapter();
      registry.register(adapter);

      const emitter = new RunnerEventEmitter();
      const setupEvents: AdapterLifecycleEvent[] = [];
      const teardownEvents: AdapterLifecycleEvent[] = [];

      emitter.on('adapter:setup', (data) => { setupEvents.push(data); });
      emitter.on('adapter:teardown', (data) => { teardownEvents.push(data); });

      await runEvaluation({
        adapter: 'events-test',
        corpusDir: FIXTURE_DIR,
        concurrency: 1,
        timeout: 5000,
        events: emitter,
      });

      expect(setupEvents).toHaveLength(1);
      expect(setupEvents[0].adapter).toBe('events-test');
      expect(setupEvents[0].timestamp).toBeTruthy();

      expect(teardownEvents).toHaveLength(1);
      expect(teardownEvents[0].adapter).toBe('events-test');
      expect(teardownEvents[0].timestamp).toBeTruthy();
    });
  });

  // ─── RunnerEventEmitter typed API ────────────────────────────────────────

  describe('RunnerEventEmitter API', () => {
    it('should support once() for single-fire listeners', async () => {
      const emitter = new RunnerEventEmitter();
      const calls: string[] = [];

      emitter.once('run:start', (data) => {
        calls.push(`start:${data.total_samples}`);
      });

      emitter.emit('run:start', {
        adapter: 'test',
        total_samples: 5,
        concurrency: 1,
        timestamp: new Date().toISOString(),
      });

      emitter.emit('run:start', {
        adapter: 'test',
        total_samples: 10,
        concurrency: 1,
        timestamp: new Date().toISOString(),
      });

      // once() should only fire on the first emission
      expect(calls).toEqual(['start:5']);
    });

    it('should support multiple listeners on the same event', async () => {
      const emitter = new RunnerEventEmitter();
      const calls1: number[] = [];
      const calls2: number[] = [];

      emitter.on('run:start', (data) => { calls1.push(data.total_samples); });
      emitter.on('run:start', (data) => { calls2.push(data.total_samples); });

      emitter.emit('run:start', {
        adapter: 'test',
        total_samples: 42,
        concurrency: 1,
        timestamp: new Date().toISOString(),
      });

      expect(calls1).toEqual([42]);
      expect(calls2).toEqual([42]);
    });
  });
});
