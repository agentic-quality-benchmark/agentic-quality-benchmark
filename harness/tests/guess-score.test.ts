/**
 * Guess-neutral score and partial credit.
 *
 * Over the real corpus: knowing nothing must not score, and a partial match
 * must count for less than a whole one in every breakdown.
 */
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';

import { runEvaluation } from '../src/runner.js';
import { registry } from '../src/adapters/registry.js';
import { BlindGuessAdapter } from '../src/adapters/blind-adapter.js';
import { loadCorpusFromDirectory } from '../src/corpus/loader.js';
import { measureBlindHitRates, computeGuessNeutral } from '../src/guess-score.js';
import { buildPerSampleResults } from '../src/scorecard.js';
import { issueTypesFor } from '../src/issue-types.js';
import { matchFindings } from '../src/matcher.js';
import { reveal } from './helpers/reveal.js';
import type { AQBToolAdapter, CorpusSample } from '../src/types.js';

const corpusDir = path.resolve(__dirname, '..', '..', 'corpus', 'v0.1');

async function run(name: string, analyze: AQBToolAdapter['analyze'], domains?: string[]) {
  registry.register({ name, version: '0', analyze });
  return runEvaluation({ adapter: name, corpusDir, concurrency: 8, timeout: 10_000, domains });
}

/** Right place, sibling CWE: each match is worth 0.15. */
const sibling: AQBToolAdapter['analyze'] = async (s) =>
  reveal(s).ground_truth.issues.map((g, i) => ({
    id: `${s.id}-${i}`, domain: s.domain,
    category: g.type === 'CWE-89' ? 'CWE-79' : g.type === 'CWE-79' ? 'CWE-89' : g.type,
    severity: 'high', confidence: 1, location: g.location, description: 'sibling',
  }));

describe('partial credit', () => {
  afterEach(() => registry.clear());

  it('does not turn a set of partial matches into full precision and recall', async () => {
    const samples = loadCorpusFromDirectory(corpusDir).filter((s) =>
      s.ground_truth.issues.length > 0 &&
      s.ground_truth.issues.every((g) => g.type === 'CWE-89' || g.type === 'CWE-79'));
    expect(samples.length).toBeGreaterThan(0);
    const ids = new Set(samples.map((s) => s.id));

    const r = await run('sibling-only', async (s) =>
      ids.has(reveal(s).id) ? sibling(s) : [], ['security']);
    const tp = r.raw.true_positives;
    expect(tp.length).toBeGreaterThan(0);
    expect(tp.every((m) => m.match_score === 0.15)).toBe(true);

    const m = r.scorecard.aggregate;
    expect(m.precision).toBeCloseTo(0.15);
    expect(m.recall).toBeCloseTo((0.15 * tp.length) / (tp.length + r.raw.false_negatives.length));
    expect(r.scorecard.by_domain.security.precision).toBeCloseTo(0.15);
    expect(r.scorecard.by_domain.security.recall).toBeCloseTo(m.recall);
    for (const lang of Object.values(r.scorecard.by_language)) {
      expect(lang.recall).toBeLessThanOrEqual(0.15 + 1e-9);
    }
    for (const d of Object.values(r.scorecard.by_difficulty)) {
      expect(d.recall).toBeLessThanOrEqual(0.15 + 1e-9);
    }
  });

  it('carries the credit into the bootstrap inputs', () => {
    const sample = loadCorpusFromDirectory(corpusDir)
      .find((s) => s.ground_truth.issues[0]?.type === 'CWE-89') as CorpusSample;
    const g = sample.ground_truth.issues[0];
    const matches = matchFindings(
      [{ id: 'f', domain: 'security', category: 'CWE-79', severity: 'high', confidence: 1,
        location: g.location, description: '' }],
      sample,
    );
    const [row] = buildPerSampleResults({
      tool_name: 't', tool_version: '0', corpus_version: 'v0.1', samples: [sample],
      total_latency_ms: 0, token_cost_usd: 0, ...matches,
    });
    expect(row.tp).toBe(1);
    expect(row.credit).toBeCloseTo(0.15);
  });
});

describe('guess-neutral score', () => {
  afterEach(() => registry.clear());

  it('measures a deterministic hit rate between 0 and 1 for every presented domain', () => {
    const samples = loadCorpusFromDirectory(corpusDir);
    const first = measureBlindHitRates(samples, { trials: 20 });
    expect(measureBlindHitRates([...samples].reverse(), { trials: 20 })).toEqual(first);
    expect(Object.keys(first)).not.toContain('fabrication-stress-test');
    for (const rate of Object.values(first)) {
      expect(rate.p).toBeGreaterThan(0);
      expect(rate.p).toBeLessThan(1);
    }
  });

  it('measures a corpus once per process and hands out copies', () => {
    const samples = loadCorpusFromDirectory(corpusDir);
    const first = measureBlindHitRates(samples, { trials: 5 });
    const expected = structuredClone(first);
    first.security!.p = 99;
    const started = Date.now();
    expect(measureBlindHitRates(samples, { trials: 5 })).toEqual(expected);
    expect(Date.now() - started).toBeLessThan(500);
    // Another seed or another corpus is a different measurement
    expect(measureBlindHitRates(samples, { trials: 5, seed: 7 })).not.toEqual(expected);
    expect(Object.keys(measureBlindHitRates(samples.filter((x) => x.domain === 'security'), { trials: 5 })))
      .toEqual(['security']);
  });

  it('prices a wrong finding at p / (1 - p)', () => {
    const sample = loadCorpusFromDirectory(corpusDir)[0];
    const rates = { [sample.domain]: { p: 0.2, by_strategy: { 'single-line': 0.2, 'whole-file': 0 } } };
    const finding = {
      id: 'x', domain: sample.domain, category: 'x', severity: 'low' as const, confidence: 1,
      location: { file: 'x', line_start: 1, line_end: 1 }, description: '',
    };
    const result = computeGuessNeutral([sample], [{
      sample, true_positives: [], false_positives: [{ finding, reason: 'no_ground_truth' }],
    }], rates);
    expect(result.score).toBeCloseTo(-0.25);
  });

  it('gives the ground truth the maximum and silence zero', async () => {
    const oracle = await run('oracle', async (s) =>
      reveal(s).ground_truth.issues.map((g, i) => ({
        id: `${s.id}-${i}`, domain: s.domain, category: g.type, severity: g.severity,
        confidence: 1, location: g.location, description: 'oracle',
      })));
    expect(oracle.scorecard.guess_neutral!.normalized).toBeCloseTo(1);

    const silent = await run('silent', async () => []);
    expect(silent.scorecard.guess_neutral!.score).toBe(0);
  });

  it('scores the blind baseline about zero, averaged over seeds', async () => {
    const scores: number[] = [];
    for (let seed = 1; seed <= 10; seed++) {
      const blind = new BlindGuessAdapter(seed);
      const r = await run(`blind-${seed}`, (s) => blind.analyze(s));
      scores.push(r.scorecard.guess_neutral!.normalized!);
    }
    const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
    expect(Math.abs(mean)).toBeLessThan(0.02);
  }, 60_000);

  it('gives nothing for volume: random lines, or every type over every file', async () => {
    const lines = new BlindGuessAdapter(42, 'single-line');
    const oneLine = await run('blind-lines', (s) => lines.analyze(s));
    const everyType = await run('blind-all-types', async (s) =>
      s.files.flatMap((f) => issueTypesFor(s.domain).map((category) => ({
        id: `${s.id}-${category}`, domain: s.domain, category, severity: 'low' as const,
        confidence: 0, description: 'every type',
        location: { file: f.path, line_start: 1, line_end: f.content.split('\n').length },
      }))));

    expect(oneLine.scorecard.guess_neutral!.score).toBeLessThan(0);
    expect(everyType.scorecard.guess_neutral!.score).toBeLessThan(0);
    // The existing recall does reward volume, which is why the score is reported beside it
    expect(everyType.scorecard.aggregate.recall).toBeGreaterThan(0.2);
  });

  it('charges failed samples to the maximum', async () => {
    const r = await run('crasher', async () => { throw new Error('boom'); });
    expect(r.scorecard.guess_neutral!.max_score).toBeGreaterThan(0);
    expect(r.scorecard.guess_neutral!.score).toBe(0);
  });
});
