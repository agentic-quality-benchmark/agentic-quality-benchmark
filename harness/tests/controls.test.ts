/**
 * Control adapters over the real corpus.
 *
 * These pin what the scores mean. If a change to the matcher or the metrics
 * lets a tool that knows nothing score above zero, or stops a perfect tool
 * scoring one, these fail.
 */
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';

import { runEvaluation } from '../src/runner.js';
import { registry } from '../src/adapters/registry.js';
import { loadCorpusFromDirectory } from '../src/corpus/loader.js';
import { DOMAIN_ISSUE_TYPES } from '../src/issue-types.js';
import { reveal } from './helpers/reveal.js';
import type { AdapterSample, AQBToolAdapter, Finding, Location } from '../src/types.js';

const corpusDir = path.resolve(__dirname, '..', '..', 'corpus', 'v0.1');
const CLEAN_SAMPLES = loadCorpusFromDirectory(corpusDir)
  .filter((s) => s.metadata.sourcing_method === 'adversarial_negative').length;

const finding = (s: AdapterSample, i: number, category: string, location: Location): Finding => ({
  id: `${s.id}-${i}`, domain: s.domain, category, severity: 'medium', confidence: 0.9, location, description: 'control',
});

async function score(name: string, analyze: AQBToolAdapter['analyze']) {
  registry.register({ name, version: '0', analyze });
  const r = await runEvaluation({ adapter: name, corpusDir, concurrency: 8, timeout: 10_000 });
  expect(r.samples_failed).toBe(0);
  return { ...r.scorecard.aggregate, tp: r.raw.true_positives.length, fp: r.raw.false_positives, fn: r.raw.false_negatives.length };
}

describe('control adapters on corpus v0.1', () => {
  afterEach(() => registry.clear());

  it('oracle: returning the ground truth scores 1.0', async () => {
    const m = await score('oracle', async (s) =>
      reveal(s).ground_truth.issues.map((g, i) => finding(s, i, g.type, g.location)));
    expect(m.precision).toBe(1);
    expect(m.recall).toBe(1);
    expect(m.fp).toHaveLength(0);
    expect(m.fn).toBe(0);
    expect(m.clean_samples_evaluated).toBe(CLEAN_SAMPLES);
    expect(m.fabrication_rate).toBe(0);
    expect(m.unsupported_finding_rate).toBe(0);
  });

  it('silent: returning nothing scores zero recall', async () => {
    const m = await score('silent', async () => []);
    expect(m.recall).toBe(0);
    expect(m.tp).toBe(0);
  });

  it('right place, unrelated label: zero recall, every finding a wrong_type false positive', async () => {
    const m = await score('wrong-label', async (s) =>
      reveal(s).ground_truth.issues.map((g, i) => finding(s, i, 'totally-unrelated-thing', g.location)));
    expect(m.tp).toBe(0);
    expect(m.recall).toBe(0);
    expect(m.precision).toBe(0);
    expect(m.fp.every((f) => f.reason === 'wrong_type')).toBe(true);
  });

  it('noise: one finding on line 1 of every sample detects nothing', async () => {
    const m = await score('noise', async (s) => [finding(s, 0, 'code-smell', { file: s.files[0].path, line_start: 1, line_end: 1 })]);
    expect(m.recall).toBeLessThan(0.02);
    expect(m.precision).toBeLessThan(0.02);
    // a finding on every clean sample
    expect(m.clean_samples_evaluated).toBe(CLEAN_SAMPLES);
    expect(m.fabrication_rate).toBe(1);
    expect(m.unsupported_finding_rate).toBeGreaterThan(0.98);
  });

  it('every ground-truth type in the corpus is in the published vocabulary', () => {
    for (const sample of loadCorpusFromDirectory(corpusDir)) {
      for (const issue of sample.ground_truth.issues) {
        expect(DOMAIN_ISSUE_TYPES[sample.domain], `${sample.id}: ${issue.type}`).toContain(issue.type);
      }
    }
  });

  it('no sample announces its answer in a comment', () => {
    // A comment that labels the defect ("// Vulnerability: ...", "# Flaky: ...")
    // turns detection into reading. Realistic comments are fine.
    const label = /(\/\/|#|\/\*|<!--)\s*(vulnerab\w*|flaky|dangerous|bug|defect|insecure|unsafe|missing|broken)\s*:/i;
    const offenders: string[] = [];
    for (const sample of loadCorpusFromDirectory(corpusDir)) {
      for (const file of sample.files) {
        file.content.split('\n').forEach((line, i) => {
          if (label.test(line)) offenders.push(`${sample.id} ${file.path}:${i + 1} ${line.trim()}`);
        });
      }
    }
    expect(offenders).toEqual([]);
  });

  it('no defect sample describes its own defect in a comment', () => {
    // Unlabelled give-aways: "# N+1: fetches ...", "// Depends on testA having run first"
    const tell = /(\/\/|#|\/\*|<!--|\"\"\").*(N\+1|race condition|data race|non-?deterministic|having run first|causes (CLS|layout shift)|no (width\/height|connect timeout|read timeout|signature|idempotency|content-type|error handling|retry|callers|longer called)|never removed|does not unsubscribe|dead code|deprecated|\(duplicated|easily bypassed|developer (assumed|used|attempts)|user-controlled)/i;
    const offenders: string[] = [];
    for (const sample of loadCorpusFromDirectory(corpusDir)) {
      if (sample.ground_truth.issues.length === 0) continue;
      // Imported project history (BugsInPy, SWE-rebench V2, SWE-bench-Live) is
      // real code: its comments are the upstream authors' own, and rewriting
      // them would break a deterministic re-import.
      if (sample.metadata.sourcing_method === 'historical_bugfix') continue;
      for (const file of sample.files) {
        file.content.split('\n').forEach((line, i) => {
          if (tell.test(line)) offenders.push(`${sample.id}:${i + 1} ${line.trim()}`);
        });
      }
    }
    expect(offenders).toEqual([]);
  });

  it('clean samples cannot be told apart by what the adapter is shown', async () => {
    const seen: AdapterSample[] = [];
    await score('recorder', async (s) => { seen.push(s); return []; });
    for (const s of seen) {
      expect(JSON.stringify({ id: s.id, domain: s.domain, paths: s.files.map((f) => f.path) }))
        .not.toMatch(/adversarial|negative|fabrication|clean|provably|verified/i);
    }
  });
});
