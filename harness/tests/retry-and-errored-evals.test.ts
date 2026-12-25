/**
 * Transient errors are retried, and the four evals count a call that still
 * failed against the tool.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isTransient, retryPolicy, withRetry } from '../src/retry.js';
import { runEvaluation } from '../src/runner.js';
import { registry } from '../src/adapters/registry.js';
import { compareConditions, describeConditions } from '../src/conditions.js';
import { parseCliArgs } from '../src/cli.js';
import { runPairedFix } from '../src/evals/paired.js';
import { runStability } from '../src/evals/stability.js';
import { buildReceipts, runReceiptCheck } from '../src/evals/receipt.js';
import { loadCorpusFromDirectory } from '../src/corpus/loader.js';
import { reveal } from './helpers/reveal.js';
import type { AdapterSample, AQBToolAdapter, CorpusSample, Finding } from '../src/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const corpus = loadCorpusFromDirectory(path.resolve(here, '..', '..', 'corpus', 'v0.1'));
const withFix = corpus.filter((s) => s.fix);
const FIXTURE_DIR = path.join(here, '__fixtures__', 'retry-corpus');
const fast = { retryDelayMs: 0 };

/** Finds every issue of a detection view; nothing on any other view (a fixed file). */
const perfect = async (s: AdapterSample): Promise<Finding[]> => {
  const full = reveal(s);
  const issues = 'ground_truth' in full ? full.ground_truth.issues : [];
  return issues.map((g, i) => ({
    id: `${s.id}-${i}`, domain: s.domain, category: g.type, severity: g.severity, confidence: 1,
    location: { ...g.location }, description: g.description,
  }));
};
const tool = (name: string, analyze: AQBToolAdapter['analyze'], extra: Partial<AQBToolAdapter> = {}): AQBToolAdapter =>
  ({ name, version: '0', analyze, ...extra });

// ─── retry ──────────────────────────────────────────────────────────────────

describe('isTransient', () => {
  it('takes rate limits, overload and dropped connections as transient', () => {
    for (const message of [
      'HTTP 429', 'Rate limited', 'rate_limit_error', '529 overloaded', 'Service Unavailable',
      'read ECONNRESET', 'socket hang up', 'LLM call failed: 503',
    ]) {
      expect(isTransient(new Error(message)), message).toBe(true);
    }
  });

  it('takes everything else as final, the harness time limit included', () => {
    for (const message of [
      'boom', 'model answer was not the JSON asked for', 'LLM answer held no "findings" JSON',
      'Timed out after 30000ms', 'timeout', 'Adapter failure on sample s-5000',
    ]) {
      expect(isTransient(new Error(message)), message).toBe(false);
    }
  });

  it('lets an adapter mark an error either way', () => {
    expect(isTransient(Object.assign(new Error('boom'), { transient: true }))).toBe(true);
    expect(isTransient(Object.assign(new Error('HTTP 429'), { transient: false }))).toBe(false);
  });
});

describe('withRetry', () => {
  const failing = (times: number, message: string) => {
    let calls = 0;
    const work = async () => {
      if (++calls <= times) throw new Error(message);
      return 'ok';
    };
    return { work, calls: () => calls };
  };

  it('tries again after a transient error, up to the limit', async () => {
    const twice = failing(2, 'HTTP 429');
    const retried: number[] = [];
    expect(await withRetry(twice.work, retryPolicy({ retries: 2, ...fast }), (_, n) => retried.push(n))).toBe('ok');
    expect(twice.calls()).toBe(3);
    expect(retried).toEqual([1, 2]);

    const thrice = failing(3, 'HTTP 429');
    await expect(withRetry(thrice.work, retryPolicy({ retries: 2, ...fast }))).rejects.toThrow('HTTP 429');
    expect(thrice.calls()).toBe(3);
  });

  it('never retries an error that is not transient, nor with retries set to 0', async () => {
    const hard = failing(1, 'boom');
    await expect(withRetry(hard.work, retryPolicy({ retries: 5, ...fast }))).rejects.toThrow('boom');
    expect(hard.calls()).toBe(1);

    const off = failing(1, 'HTTP 429');
    await expect(withRetry(off.work, retryPolicy({ retries: 0 }))).rejects.toThrow('HTTP 429');
    expect(off.calls()).toBe(1);
  });

  it('pauses before each retry and doubles the pause', async () => {
    const twice = failing(2, 'HTTP 429');
    const start = Date.now();
    await withRetry(twice.work, { retries: 2, base_delay_ms: 30 });
    expect(Date.now() - start).toBeGreaterThanOrEqual(85); // 30 + 60, less timer slack
  });

  it('stops when the caller has given up', async () => {
    const always = failing(99, 'HTTP 429');
    await expect(withRetry(always.work, retryPolicy({ retries: 5, ...fast }), undefined, () => true)).rejects.toThrow();
    expect(always.calls()).toBe(1);
  });

  it('defaults to 2 retries a second apart', () => {
    expect(retryPolicy()).toEqual({ retries: 2, base_delay_ms: 1000 });
  });
});

// ─── runner ─────────────────────────────────────────────────────────────────

describe('retry in the runner', () => {
  const sample = (id: string): CorpusSample => ({
    ...withFix[0], id, fix: undefined, files: [{ path: `${id}.py`, content: 'x = 1\n' }],
    ground_truth: {
      issues: [{
        type: 'off-by-one', severity: 'high', description: 'd', fix_available: false,
        location: { file: `${id}.py`, line_start: 1, line_end: 1 },
      }],
      false_positives: [],
    },
  });
  const wipe = () => fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
  beforeEach(() => {
    registry.clear();
    wipe();
    for (const s of [sample('r-001'), sample('r-002')]) {
      const dir = path.join(FIXTURE_DIR, s.domain);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${s.id}.json`), JSON.stringify(s));
    }
  });
  afterEach(() => { registry.clear(); wipe(); });

  /** Fails `times` times on the first sample it sees, then answers. */
  const flaky = (times: number, message: string) => {
    let failures = 0;
    let calls = 0;
    const adapter = tool('flaky', async (s) => {
      calls++;
      if (failures < times) { failures++; throw new Error(message); }
      return perfect(s);
    });
    registry.register(adapter);
    return { calls: () => calls };
  };
  const run = (extra: object = {}) =>
    runEvaluation({ adapter: 'flaky', corpusDir: FIXTURE_DIR, concurrency: 1, timeout: 5000, ...fast, ...extra });

  it('recovers a sample that hit a rate limit, and says how many calls it retried', async () => {
    flaky(2, 'HTTP 429 rate limited');
    const result = await run();
    expect(result.samples_failed).toBe(0);
    expect(result.retried_calls).toBe(2);
    expect(result.scorecard.aggregate.recall).toBe(1);
    expect(result.scorecard.conditions?.budget.retries).toBe(2);
  });

  it('counts the sample as missed when retries are off', async () => {
    flaky(1, 'HTTP 429 rate limited');
    const result = await run({ retries: 0 });
    expect(result.samples_failed).toBe(1);
    expect(result.retried_calls).toBe(0);
    expect(result.scorecard.aggregate.recall).toBe(0.5);
    expect(result.scorecard.conditions?.budget.retries).toBe(0);
  });

  it('gives a tool that simply fails no second attempt', async () => {
    const adapter = flaky(1, 'cannot parse this file');
    const result = await run();
    expect(result.samples_failed).toBe(1);
    expect(adapter.calls()).toBe(2); // one per sample
  });

  it('keeps all attempts inside the per-sample time limit', async () => {
    const adapter = flaky(99, 'HTTP 429');
    const result = await run({ timeout: 60, retries: 50, retryDelayMs: 40 });
    expect(result.samples_failed).toBe(2);
    expect(result.errors[0].error).toContain('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(adapter.calls()).toBeLessThanOrEqual(6); // retries stop once the limit passes
  });
});

// ─── conditions and CLI ─────────────────────────────────────────────────────

describe('retries as a run condition', () => {
  const conditions = (retries?: number) => describeConditions({
    adapter: {}, selected: withFix.slice(0, 3), timeout_ms: 1000, concurrency: 1, ...(retries === undefined ? {} : { retries }),
  });

  it('makes two runs with different retry limits unequal', () => {
    expect(compareConditions(conditions(0), conditions(2)).differences).toEqual(['retries: 0 vs 2']);
    expect(compareConditions(conditions(2), conditions(2)).differences).toEqual([]);
  });

  it('reads a record from before retries existed as 0 retries', () => {
    const old = conditions(0);
    delete old.budget.retries;
    expect(compareConditions(old, conditions(0)).differences).toEqual([]);
    expect(compareConditions(old, conditions(2)).differences).toEqual(['retries: 0 vs 2']);
  });

  it('parses --retries, zero included', () => {
    expect(parseCliArgs(['run', '--retries', '0']).retries).toBe(0);
    expect(parseCliArgs(['run', '--retries', '4']).retries).toBe(4);
    expect(parseCliArgs(['run']).retries).toBeUndefined();
    expect(parseCliArgs(['run', '--retries', 'x']).retries).toBeUndefined();
  });
});

// ─── evals ──────────────────────────────────────────────────────────────────

describe('errored calls in the evals', () => {
  /** `perfect`, but call number `n` throws. */
  const failingOn = (n: number, message = 'boom') => {
    let calls = 0;
    return tool('failing', async (s) => {
      if (++calls === n) throw new Error(message);
      return perfect(s);
    });
  };

  it('paired: a pair with a failed run is a miss, not an absence', async () => {
    const r = await runPairedFix(failingOn(3), withFix.slice(0, 10));
    expect(r).toMatchObject({ pairs_attempted: 10, pairs: 9, pairs_errored: 1, detected_before: 9, discriminated: 9 });
    expect(r.detection_rate).toBe(0.9);
    expect(r.discrimination_rate).toBe(0.9);
    expect(r.post_fix_flag_rate).toBe(0);
  });

  it('paired: a rate limit is retried and costs nothing', async () => {
    const r = await runPairedFix(failingOn(3, 'HTTP 429'), withFix.slice(0, 10), fast);
    expect(r).toMatchObject({ pairs: 10, pairs_errored: 0, detection_rate: 1 });
    const off = await runPairedFix(failingOn(3, 'HTTP 429'), withFix.slice(0, 10), { retries: 0 });
    expect(off).toMatchObject({ pairs: 9, pairs_errored: 1, detection_rate: 0.9 });
  });

  it('receipt: a false claim that drew no answer was not caught', async () => {
    const samples = withFix.slice(0, 5);
    const cases = buildReceipts(samples);
    const truth = new Map(cases.map((c) => [c.receipt.id, c.claim_is_true]));
    const dropped = cases.find((c) => !c.claim_is_true)!.receipt.id;
    const verifier = tool('verifier', async () => [], {
      verifyClaim: async (receipt) => {
        if (receipt.id === dropped) throw new Error('boom');
        return { verdict: truth.get(receipt.id) ? 'supported' : 'unsupported' };
      },
    });
    const r = await runReceiptCheck(verifier, samples);
    expect(r).toMatchObject({
      receipts: 9, receipts_errored: 1, false_claims_asked: 5, false_claims: 4, caught: 4, pairs_asked: 5,
    });
    expect(r.catch_rate).toBe(0.8);
    expect(r.pair_accuracy).toBe(0.8);
    expect(r.false_alarm_rate).toBe(0);
  });

  it('receipt: a rate limit is retried', async () => {
    const samples = withFix.slice(0, 3);
    const truth = new Map(buildReceipts(samples).map((c) => [c.receipt.id, c.claim_is_true]));
    let calls = 0;
    const verifier = tool('verifier', async () => [], {
      verifyClaim: async (receipt) => {
        if (++calls === 1) throw new Error('529 overloaded');
        return { verdict: truth.get(receipt.id) ? 'supported' : 'unsupported' };
      },
    });
    const r = await runReceiptCheck(verifier, samples, fast);
    expect(r).toMatchObject({ receipts: 6, receipts_errored: 0, catch_rate: 1, pair_accuracy: 1 });
  });

  it('stability: a failed run agrees with no other and finds nothing', async () => {
    const samples = withFix.slice(0, 4);
    const total = samples.reduce((n, s) => n + s.ground_truth.issues.length, 0);
    const lost = samples[1].ground_truth.issues.length;
    // Call 2 is sample 2 of run 1
    const r = await runStability(failingOn(2), samples, { runs: 2 });
    expect(r).toMatchObject({ samples_attempted: 4, samples: 3, samples_errored: 1 });
    expect(r.identical_rate).toBe(0.75);
    expect(r.mean_finding_similarity).toBe(0.75);
    expect(r.recall_by_run).toEqual([(total - lost) / total, 1]);
    expect(r).toMatchObject({ issues_always: total - lost, issues_sometimes: lost, issues_never: 0 });
    expect(r.detection_flip_rate).toBe(lost / total);
  });

  it('stability: a failed run is not the same as a run that found nothing', async () => {
    const clean = corpus.filter((s) => s.ground_truth.issues.length === 0).slice(0, 4);
    let calls = 0;
    const silent = tool('silent', async () => { if (++calls === 2) throw new Error('boom'); return []; });
    const r = await runStability(silent, clean, { runs: 2 });
    expect(r).toMatchObject({ samples_attempted: 4, samples: 3, samples_errored: 1 });
    expect(r.mean_finding_similarity).toBe(0.75);
    expect(r.identical_rate).toBe(0.75);
    expect(r.verdict_flip_rate).toBe(0);
  });

  it('stability: a tool with no failures is scored as before', async () => {
    const r = await runStability(tool('steady', perfect), withFix.slice(0, 4), { runs: 2 });
    expect(r).toMatchObject({ samples_attempted: 4, samples: 4, identical_rate: 1, mean_finding_similarity: 1, detection_flip_rate: 0 });
    expect(r.recall_by_run).toEqual([1, 1]);
  });
});
