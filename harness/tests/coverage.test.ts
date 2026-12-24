/** A scorecard says what it covered and admits what it did not. */
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';

import { runEvaluation } from '../src/runner.js';
import { registry } from '../src/adapters/registry.js';
import { computeCoverage, formatCoverage } from '../src/coverage.js';
import { loadCorpusFromDirectory, loadCorpusManifest } from '../src/corpus/loader.js';
import { formatScorecardMarkdown } from '../src/scorecard.js';
import { runPhase1 } from '../src/agentic/phase1.js';
import type { AQBToolAdapter, CorpusSample } from '../src/types.js';

const corpusDir = path.resolve(__dirname, '..', '..', 'corpus', 'v0.1');
const corpus = loadCorpusFromDirectory(corpusDir);

/** A manifest whose targets are exactly what the given samples supply. */
function manifestFor(samples: CorpusSample[]) {
  const domains: Record<string, { categories: string[]; target_samples: number }> = {};
  for (const s of samples) {
    const d = (domains[s.domain] ??= { categories: [], target_samples: 0 });
    d.target_samples++;
    if (!d.categories.includes(s.category)) d.categories.push(s.category);
  }
  return { domains, total_target_samples: samples.length };
}

async function run(analyze: AQBToolAdapter['analyze'], extra: { domains?: string[]; limit?: number } = {}) {
  registry.register({ name: 'cov', version: '0', analyze });
  return (await runEvaluation({ adapter: 'cov', corpusDir, concurrency: 8, timeout: 10_000, ...extra }))
    .scorecard;
}

describe('scorecard coverage', () => {
  afterEach(() => registry.clear());

  it('is complete only when nothing is missing', () => {
    const coverage = computeCoverage(corpus, { corpus, manifest: manifestFor(corpus) });
    expect(coverage.incomplete_reasons).toEqual([]);
    expect(coverage.complete).toBe(true);
    expect(coverage.samples.evaluated).toHaveLength(corpus.length);
  });

  it('marks the v0.1 corpus incomplete against its own manifest', async () => {
    const card = await run(async () => []);
    const coverage = card.coverage!;
    expect(coverage.complete).toBe(false);
    expect(coverage.samples.in_corpus).toBe(corpus.length);
    expect(coverage.samples.failed).toEqual([]);
    expect(coverage.incomplete_reasons.join('\n')).toContain(
      `${corpus.length} of ${loadCorpusManifest(corpusDir)!.total_target_samples} samples`,
    );
    expect(Object.keys(coverage.languages)).toContain('typescript');
    expect(formatScorecardMarkdown(card)).toContain('Coverage: INCOMPLETE');
  });

  it('lists failed samples and does not count them as evaluated', async () => {
    let calls = 0;
    const card = await run(async () => {
      if (calls++ % 2 === 0) throw new Error('boom');
      return [];
    }, { domains: ['security'] });
    const coverage = card.coverage!;
    const security = corpus.filter((s) => s.domain === 'security').length;
    expect(coverage.samples.failed.length).toBeGreaterThan(0);
    expect(coverage.samples.evaluated.length + coverage.samples.failed.length).toBe(security);
    expect(coverage.samples.not_selected).toHaveLength(corpus.length - security);
    expect(coverage.domains.security.evaluated).toBe(coverage.samples.evaluated.length);
    expect(coverage.domains.defects.evaluated).toBe(0);
    expect(coverage.incomplete_reasons.join('\n')).toMatch(/failed or timed out/);
    expect(coverage.incomplete_reasons.join('\n')).toMatch(/were not selected/);
    expect(formatCoverage(coverage)).toContain(coverage.samples.failed[0]);
  });

  it('the v0.1 manifest names every language that holds a twentieth of the corpus', () => {
    const named = Object.keys(loadCorpusManifest(corpusDir)!.languages ?? {});
    const counts = new Map<string, number>();
    for (const s of corpus) counts.set(s.language, (counts.get(s.language) ?? 0) + 1);
    const large = [...counts].filter(([, n]) => n / corpus.length >= 0.05).map(([language]) => language);
    expect(large).toContain('rust');
    expect(large.filter((language) => !named.includes(language))).toEqual([]);
  });

  it('counts languages the manifest does not name as other', () => {
    const sample = { ...corpus[0], language: 'rust' as const };
    const coverage = computeCoverage([sample], {
      manifest: { ...manifestFor([sample]), languages: { typescript: '90%', other: '10%' } },
    });
    expect(coverage.languages.other.evaluated).toBe(1);
    expect(coverage.incomplete_reasons.join('\n')).toContain('typescript 0% of 90%');
  });

  it('says so when it was not given a corpus or manifest, and names phase 1 failures', async () => {
    const samples = corpus.slice(0, 2);
    let calls = 0;
    const result = await runPhase1({
      adapter: {
        name: 'p1', version: '0',
        analyze: async () => { if (calls++ === 0) throw new Error('boom'); return []; },
      },
      samples,
    });
    const coverage = result.scorecard.coverage!;
    expect(coverage.complete).toBe(false);
    expect(coverage.samples.failed).toEqual([samples[0].id]);
    expect(coverage.samples.in_corpus).toBeNull();
    expect(coverage.incomplete_reasons.join('\n')).toContain('no manifest');
  });
});
