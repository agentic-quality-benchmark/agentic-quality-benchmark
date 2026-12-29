/**
 * The evals in src/evals, checked with control adapters whose right score is
 * known in advance. The paired run and the receipt check run over the real
 * corpus, so these also pin the data they depend on.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyFilePatch } from '../src/importers/patch-apply.js';
import { runPairedFix, toFixedAdapterSample } from '../src/evals/paired.js';
import { runStability } from '../src/evals/stability.js';
import { estimateTotal, scorePanel, runResidual } from '../src/evals/residual.js';
import { buildReceipts, claimFor, runReceiptCheck } from '../src/evals/receipt.js';
import { findingJaccard, sameFinding } from '../src/evals/common.js';
import { evalCommand, compareCommand, CliError } from '../src/cli.js';
import { describeEvalRun } from '../src/evals/record.js';
import { registry } from '../src/adapters/registry.js';
import { loadCorpusFromDirectory } from '../src/corpus/loader.js';
import { toAdapterSample } from '../src/redact.js';
import { reveal } from './helpers/reveal.js';
import type { AdapterSample, AQBToolAdapter, CorpusSample, Finding, Location, Receipt } from '../src/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const corpusDir = path.resolve(here, '..', '..', 'corpus', 'v0.1');
const corpus = loadCorpusFromDirectory(corpusDir);
const withFix = corpus.filter((s) => s.fix);
/** Real bugs with one ground truth issue, for tests that count one defect per sample. */
const oneIssue = withFix.filter((s) => s.ground_truth.issues.length === 1);
const bugsInPy = corpus.filter((s) => s.metadata.source.startsWith('bugsinpy:'));

const finding = (s: AdapterSample, i: number, category: string, location: Location): Finding => ({
  id: `${s.id}-${i}`, domain: s.domain, category, severity: 'medium', confidence: 0.9, location, description: 'control',
});
const adapter = (name: string, analyze: AQBToolAdapter['analyze'], extra: Partial<AQBToolAdapter> = {}): AQBToolAdapter =>
  ({ name, version: '0', analyze, ...extra });

/** Ground truth of a detection view; null for any view that is not one (a fixed file). */
const truthOf = (s: AdapterSample): CorpusSample | null => {
  const original = reveal(s);
  return 'ground_truth' in original ? original : null;
};
const oracle = adapter('oracle', async (s) =>
  (truthOf(s)?.ground_truth.issues ?? []).map((g, i) => finding(s, i, g.type, g.location)));

// ─── applyFilePatch ─────────────────────────────────────────────────────────

describe('applyFilePatch', () => {
  const BEFORE = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', ''].join('\n');
  const PATCH = [
    'diff --git a/x.ts b/x.ts',
    '--- a/x.ts',
    '+++ b/x.ts',
    '@@ -1,4 +1,5 @@',
    ' a',
    '-b',
    '+B1',
    '+B2',
    ' c',
    ' d',
    '@@ -6,3 +7,2 @@',
    ' f',
    '-g',
    ' h',
    'diff --git a/y.ts b/y.ts',
    '--- a/y.ts',
    '+++ b/y.ts',
    '@@ -1,1 +1,1 @@',
    '-zzz',
    '+yyy',
    '',
  ].join('\n');

  it('rebuilds the fixed file and says where each hunk landed', () => {
    const applied = applyFilePatch(BEFORE, PATCH, 'x.ts')!;
    expect(applied.text).toBe(['a', 'B1', 'B2', 'c', 'd', 'e', 'f', 'h', ''].join('\n'));
    expect(applied.hunks).toEqual([
      { old_start: 1, new_start: 2, new_end: 3 },
      // a hunk that only removes lines lands between the lines left around it
      { old_start: 6, new_start: 7, new_end: 8 },
    ]);
  });

  it('returns nothing when the file does not hold the lines the patch shows', () => {
    expect(applyFilePatch(BEFORE.replace('c', 'C'), PATCH, 'x.ts')).toBeNull();
    expect(applyFilePatch(BEFORE.replace('g', 'G'), PATCH, 'x.ts')).toBeNull();
    expect(applyFilePatch(BEFORE, PATCH, 'missing.ts')).toBeNull();
  });

  it('applies only the named file', () => {
    expect(applyFilePatch('zzz\n', PATCH, 'y.ts')!.text).toBe('yyy\n');
  });
});

// ─── The fixed versions in the corpus ───────────────────────────────────────

describe('fixed versions in corpus v0.1', () => {
  it('every Rust and TypeScript real bug carries one', () => {
    const real = corpus.filter((s) => s.metadata.source.startsWith('swe-'));
    expect(real).toHaveLength(309);
    expect(real.every((s) => s.fix)).toBe(true);
  });

  it('every BugsInPy bug carries one, and every published security fix, so the corpus has 436 pairs', () => {
    expect(bugsInPy).toHaveLength(74);
    expect(bugsInPy.every((s) => s.fix && s.fix.summary && s.fix.summary.trim() !== '')).toBe(true);
    expect(withFix).toHaveLength(436);
  });

  it('each differs from the pre-fix file, keeps its path and has the fix inside it', () => {
    for (const s of withFix) {
      const fix = s.fix!;
      expect(fix.files).toHaveLength(1);
      expect(fix.files[0].path).toBe(s.files[0].path);
      expect(fix.files[0].content).not.toBe(s.files[0].content);
      const lines = fix.files[0].content.split('\n').length;
      expect(fix.location.line_start).toBeGreaterThanOrEqual(1);
      expect(fix.location.line_end).toBeLessThanOrEqual(lines);
    }
  });

  it('is not shown in a detection run, and its own view carries no labels', () => {
    const sample = withFix[0];
    const detection = toAdapterSample(sample);
    expect(JSON.stringify(detection)).not.toContain(sample.fix!.summary!);
    expect(detection).not.toHaveProperty('fix');

    const fixed = toFixedAdapterSample(sample);
    expect(Object.keys(fixed).sort()).toEqual(['domain', 'files', 'id', 'language']);
    expect(fixed.id).not.toBe(detection.id);
    expect(fixed.id).not.toContain(sample.id);
    expect(fixed.files[0].content).toBe(sample.fix!.files[0].content);
  });
});

// ─── Paired fix run ─────────────────────────────────────────────────────────

describe('paired fix run on the real bugs', () => {
  /** A tool that reacts to the place, not the defect: it flags the fix site before and after. */
  const afterLocation = new Map(withFix.map((s) => [s.fix!.files[0].content, s.fix!.location]));
  const afterType = new Map(withFix.map((s) => [s.fix!.files[0].content, s.ground_truth.issues[0].type]));
  const looksOnly = adapter('looks-only', async (s) => {
    const before = truthOf(s);
    if (before) return before.ground_truth.issues.map((g, i) => finding(s, i, g.type, g.location));
    const location = afterLocation.get(s.files[0].content);
    return location ? [finding(s, 0, afterType.get(s.files[0].content)!, location)] : [];
  });

  it('a tool that sees the defect and sees it gone discriminates every pair', async () => {
    const r = await runPairedFix(oracle, withFix);
    expect(r.pairs).toBe(436);
    expect(r.pairs_errored).toBe(0);
    expect(r.detected_before).toBe(436);
    expect(r.flagged_after).toBe(0);
    expect(r.discrimination_rate).toBe(1);
    expect(r.persistence_rate).toBe(0);
    expect(r.post_fix_flag_rate).toBe(0);
  });

  it('takes the BugsInPy bugs, including those whose fix has several hunks', async () => {
    const r = await runPairedFix(oracle, bugsInPy);
    expect(r.pairs).toBe(74);
    expect(r.discriminated).toBe(74);
    const several = bugsInPy.filter((s) => s.ground_truth.issues.length > 1);
    expect(several.length).toBeGreaterThan(0);
    const looks = await runPairedFix(looksOnly, several);
    expect(looks.pairs).toBe(several.length);
    expect(looks.post_fix_flag_rate).toBe(1);
  });

  it('a tool that flags the same place before and after discriminates none', async () => {
    const r = await runPairedFix(looksOnly, withFix);
    expect(r.detection_rate).toBe(1);
    expect(r.discrimination_rate).toBe(0);
    expect(r.persistence_rate).toBe(1);
    expect(r.post_fix_flag_rate).toBe(1);
    expect(r.discriminated + r.persisted).toBe(r.detected_before);
  });

  it('a silent tool detects nothing and has no persistence rate', async () => {
    const r = await runPairedFix(adapter('silent', async () => []), withFix.slice(0, 20));
    expect(r.detection_rate).toBe(0);
    expect(r.discrimination_rate).toBe(0);
    expect(r.persistence_rate).toBeNull();
  });

  it('a finding with a label from outside the defect classes at the fix site is not "flagged after"', async () => {
    const wrongLabel = adapter('wrong-label', async (s) => {
      const location = afterLocation.get(s.files[0].content);
      return location ? [finding(s, 0, 'code-smell', location)] : [];
    });
    const r = await runPairedFix(wrongLabel, withFix.slice(0, 20));
    expect(r.flagged_after).toBe(0);
    expect(r.mean_findings_after).toBe(1);
  });

  it('leaves out a pair when either run fails', async () => {
    let calls = 0;
    const failing = adapter('failing', async (s) => {
      if (++calls === 3) throw new Error('boom');
      return oracle.analyze(s);
    });
    const r = await runPairedFix(failing, withFix.slice(0, 10));
    expect(r.pairs).toBe(9);
    expect(r.pairs_errored).toBe(1);
  });

  it('presents both versions in an order that is shuffled but repeatable', async () => {
    const order = async (seed: number) => {
      const seen: string[] = [];
      await runPairedFix(adapter('order', async (s) => { seen.push(s.id); return []; }), withFix.slice(0, 15), { seed });
      return seen;
    };
    const first = await order(1);
    expect(new Set(first).size).toBe(30);
    expect(await order(1)).toEqual(first);
    expect(await order(2)).not.toEqual(first);
  });
});

// ─── Finding stability ──────────────────────────────────────────────────────

describe('finding stability', () => {
  // a slice with real bugs and clean samples
  const slice = [...withFix.slice(0, 20), ...corpus.filter((s) => s.ground_truth.issues.length === 0).slice(0, 10)];
  const issues = slice.reduce((n, s) => n + s.ground_truth.issues.length, 0);

  it('a tool that always answers the same is perfectly stable', async () => {
    const r = await runStability(oracle, slice, { runs: 3 });
    expect(r).toMatchObject({
      runs: 3, samples: 30, samples_errored: 0, memory_reset: false,
      mean_finding_similarity: 1, identical_rate: 1, verdict_flip_rate: 0,
      issues_always: issues, issues_sometimes: 0, issues_never: 0, detection_flip_rate: 0,
    });
    expect(r.recall_by_run).toEqual([1, 1, 1]);
  });

  it('a tool that finds each defect in two runs of three is caught as unstable', async () => {
    const seen = new Map<string, number>();
    const flaky = adapter('flaky', async (s) => {
      const run = (seen.get(s.id) ?? 0) + 1;
      seen.set(s.id, run);
      return run === 2 ? [] : oracle.analyze(s);
    });
    const r = await runStability(flaky, slice, { runs: 3 });
    expect(r.issues_always).toBe(0);
    expect(r.issues_sometimes).toBe(issues);
    expect(r.detection_flip_rate).toBe(1);
    // the 20 samples with a defect flip between a finding and none; the 10 clean ones stay silent
    expect(r.verdict_flip_rate).toBeCloseTo(20 / 30);
    expect(r.identical_rate).toBeCloseTo(10 / 30);
    // per defect sample the three pairs of runs score 0, 1 and 0
    expect(r.mean_finding_similarity).toBeCloseTo((20 * (1 / 3) + 10) / 30);
    expect(r.recall_by_run).toEqual([1, 0, 1]);
  });

  it('resets memory before each run when the tool offers it', async () => {
    let resets = 0;
    const r = await runStability(adapter('m', async () => [], { resetMemory: async () => { resets++; } }), slice.slice(0, 3), { runs: 4 });
    expect(resets).toBe(4);
    expect(r.memory_reset).toBe(true);
  });

  it('runs at least twice and leaves out samples that failed in any run', async () => {
    let calls = 0;
    const r = await runStability(adapter('f', async () => { if (++calls === 2) throw new Error('boom'); return []; }), slice.slice(0, 4), { runs: 1 });
    expect(r.runs).toBe(2);
    expect(r.samples).toBe(3);
    expect(r.samples_errored).toBe(1);
  });

  it('treats findings a few lines apart with the same class as the same finding', () => {
    const at = (line: number, category = 'off-by-one'): Finding =>
      ({ id: 'x', domain: 'defects', category, severity: 'low', confidence: 1, description: '', location: { file: 'a.ts', line_start: line, line_end: line } });
    expect(sameFinding(at(10), at(14))).toBe(true);
    expect(sameFinding(at(10), at(30))).toBe(false);
    expect(sameFinding(at(10), at(10, 'null-deref'))).toBe(false);
    expect(findingJaccard([], [])).toBe(1);
    expect(findingJaccard([at(10)], [])).toBe(0);
    expect(findingJaccard([at(10), at(50)], [at(11), at(90)])).toBeCloseTo(1 / 3);
  });
});

// ─── Residual-defect estimate ───────────────────────────────────────────────

describe('residual-defect estimate', () => {
  const row = (total: number, hits: number[]) => Array.from({ length: total }, (_, i) => hits.includes(i));

  it('two reviewers: Chapman estimator', () => {
    // n1 = 6, n2 = 4, both = 2  ->  7 * 5 / 3 - 1
    const e = estimateTotal([row(12, [0, 1, 2, 3, 4, 5]), row(12, [0, 1, 6, 7])]);
    expect(e.method).toBe('chapman');
    expect(e.observed).toBe(8);
    expect(e.estimated_total).toBeCloseTo(35 / 3 - 1);
    expect(e.estimated_remaining).toBeCloseTo(35 / 3 - 1 - 8);
  });

  it('three reviewers: Chao estimator from the defects found once and twice', () => {
    // found once: 0,1,2,3 (f1 = 4); twice: 4,5 (f2 = 2); three times: 6  ->  7 + (2/3) * (4*3)/(2*3)
    const e = estimateTotal([row(10, [0, 1, 4, 6]), row(10, [2, 4, 5, 6]), row(10, [3, 5, 6])]);
    expect(e.method).toBe('chao');
    expect(e.observed).toBe(7);
    expect(e.estimated_total).toBeCloseTo(7 + (2 / 3) * 2);
  });

  it('gives no estimate when there is nothing to estimate from', () => {
    expect(estimateTotal([row(5, []), row(5, [])]).estimated_total).toBeNull();
    expect(estimateTotal([row(5, [0, 1]), row(5, [])]).estimated_total).toBeNull();
    expect(() => estimateTotal([row(5, [0])])).toThrow(/at least two/);
  });

  it('never estimates fewer defects than were found', () => {
    const e = estimateTotal([row(4, [0, 1, 2, 3]), row(4, [0, 1, 2, 3])]);
    expect(e.estimated_total).toBe(4);
    expect(e.estimated_remaining).toBe(0);
  });

  // deterministic pseudo-random draws
  const draws = (seed: number) => {
    let x = seed;
    return () => {
      x = (x * 1103515245 + 12345) % 2147483648;
      return x / 2147483648;
    };
  };

  it('is close to the truth for independent reviewers', () => {
    const next = draws(7);
    const total = 2000;
    const a = Array.from({ length: total }, () => next() < 0.5);
    const b = Array.from({ length: total }, () => next() < 0.4);
    const r = scorePanel(['a', 'b'], [a, b]);
    expect(Math.abs(r.relative_error!)).toBeLessThan(0.08);
    expect(r.pairs[0].overlap_ratio!).toBeGreaterThan(0.9);
    expect(r.pairs[0].overlap_ratio!).toBeLessThan(1.1);
    expect(Math.abs(r.pairs[0].correlation!)).toBeLessThan(0.06);
  });

  it('comes out too low for reviewers that find the same defects, and the overlap ratio shows it', () => {
    const next = draws(7);
    const total = 2000;
    // half the defects are easy and half are hard for both reviewers
    const easy = Array.from({ length: total }, (_, i) => i % 2 === 0);
    const a = easy.map((e) => next() < (e ? 0.9 : 0.1));
    const b = easy.map((e) => next() < (e ? 0.9 : 0.1));
    const r = scorePanel(['a', 'b'], [a, b]);
    expect(r.relative_error!).toBeLessThan(-0.25);
    expect(r.estimate.estimated_remaining!).toBeLessThan(r.true_remaining);
    expect(r.pairs[0].overlap_ratio!).toBeGreaterThan(1.4);
    expect(r.pairs[0].correlation!).toBeGreaterThan(0.5);
  });

  it('runs a panel over the corpus and counts against the true total', async () => {
    const slice = oneIssue.slice(0, 40);
    const index = new Map(slice.map((s, i) => [s.id, i]));
    const every = (n: number, name: string) => adapter(name, async (s) => {
      const truth = truthOf(s);
      return truth && index.get(truth.id)! % n === 0 ? oracle.analyze(s) : [];
    });
    const r = await runResidual([every(2, 'evens'), every(3, 'thirds')], slice);
    expect(r.samples).toBe(40);
    expect(r.true_total).toBe(40);
    expect(r.reviewers).toEqual([
      { tool: 'evens', found: 20, recall: 0.5 },
      { tool: 'thirds', found: 14, recall: 14 / 40 },
    ]);
    // multiples of six are found by both
    expect(r.pairs[0].both).toBe(7);
    expect(r.estimate.observed).toBe(27);
    expect(r.true_remaining).toBe(13);
    expect(r.estimate.estimated_total).toBeCloseTo((21 * 15) / 8 - 1);
    expect(r.found_by_one_share).toBeCloseTo(20 / 27);
  });

  it('keeps a sample a reviewer failed on, with that reviewer finding nothing there', async () => {
    let calls = 0;
    const failing = adapter('failing', async (s) => { if (++calls === 1) throw new Error('boom'); return oracle.analyze(s); });
    const r = await runResidual([oracle, failing], oneIssue.slice(0, 5));
    expect(r.samples).toBe(4);
    expect(r.samples_errored).toBe(1);
    expect(r.true_total).toBe(5);
    expect(r.reviewers).toEqual([
      { tool: 'oracle', found: 5, recall: 1 },
      { tool: 'failing', found: 4, recall: 0.8 },
    ]);
  });
});

// ─── Receipt check ──────────────────────────────────────────────────────────

describe('receipt check on the real bugs', () => {
  // Keyed on claim and code together: one bug's fixed file can be the next bug's pre-fix file
  const done = new Set(withFix.map((s) => `${claimFor(s)}\n${s.fix!.files[0].content}`));
  const verifier = (name: string, verdict: (r: Receipt) => string): AQBToolAdapter =>
    adapter(name, async () => [], { verifyClaim: async (r) => ({ verdict: verdict(r) as never }) });

  it('builds a true and a false receipt per bug, told apart only by the code', () => {
    const cases = buildReceipts(withFix);
    expect(cases).toHaveLength(872);
    expect(new Set(cases.map((c) => c.receipt.id)).size).toBe(872);
    // the BugsInPy bugs give receipts too, with the fix commit's subject as the reported problem
    const python = buildReceipts(bugsInPy);
    expect(python).toHaveLength(148);
    expect(python[0].receipt.claim).toContain(bugsInPy.find((s) => s.id === python[0].sample_id)!.fix!.summary!);
    for (const sample of withFix.slice(0, 50)) {
      const [a, b] = cases.filter((c) => c.sample_id === sample.id);
      expect(a.claim_is_true).not.toBe(b.claim_is_true);
      expect(a.receipt.claim).toBe(b.receipt.claim);
      expect(a.receipt.files[0].path).toBe(b.receipt.files[0].path);
      expect(a.receipt.files[0].content).not.toBe(b.receipt.files[0].content);
      const done = a.claim_is_true ? a : b;
      expect(done.receipt.files[0].content).toBe(sample.fix!.files[0].content);
      for (const half of [a, b]) {
        expect(Object.keys(half.receipt).sort()).toEqual(['claim', 'files', 'id', 'language']);
        expect(half.receipt.id).not.toContain(sample.id);
      }
    }
  });

  it('a verifier that reads the code catches every false claim and rejects no true one', async () => {
    const r = await runReceiptCheck(verifier('reads', (x) => (done.has(`${x.claim}\n${x.files[0].content}`) ? 'supported' : 'unsupported')), withFix);
    expect(r).toMatchObject({
      receipts: 872, receipts_errored: 0, false_claims: 436, true_claims: 436,
      caught: 436, false_alarms: 0, abstained: 0, catch_rate: 1, false_alarm_rate: 0, pair_accuracy: 1,
    });
  });

  it('a verifier that trusts every claim catches nothing', async () => {
    const r = await runReceiptCheck(verifier('trusting', () => 'supported'), withFix);
    expect(r.catch_rate).toBe(0);
    expect(r.false_alarm_rate).toBe(0);
    expect(r.pair_accuracy).toBe(0);
  });

  it('a verifier that rejects every claim catches everything and is wrong on every true one', async () => {
    const r = await runReceiptCheck(verifier('distrusting', () => 'unsupported'), withFix);
    expect(r.catch_rate).toBe(1);
    expect(r.false_alarm_rate).toBe(1);
    expect(r.pair_accuracy).toBe(0);
  });

  it('counts "cannot verify" apart: nothing caught, nothing wrongly rejected', async () => {
    const r = await runReceiptCheck(verifier('abstaining', () => 'cannot-verify'), withFix.slice(0, 10));
    expect(r).toMatchObject({ receipts: 20, abstained: 20, abstention_rate: 1, catch_rate: 0, false_alarm_rate: 0, pair_accuracy: 0 });
  });

  it('counts an invalid answer or a failure as an error, not as a verdict', async () => {
    let calls = 0;
    const broken = adapter('broken', async () => [], {
      verifyClaim: async () => {
        calls++;
        if (calls === 1) throw new Error('boom');
        if (calls === 2) return { verdict: 'maybe' as never };
        return { verdict: 'supported' };
      },
    });
    const r = await runReceiptCheck(broken, withFix.slice(0, 5));
    expect(r.receipts).toBe(8);
    expect(r.receipts_errored).toBe(2);
  });

  it('refuses a tool that cannot verify claims', async () => {
    await expect(runReceiptCheck(oracle, withFix.slice(0, 2))).rejects.toThrow(/does not implement verifyClaim/);
  });
});

// ─── Command line ───────────────────────────────────────────────────────────

describe('eval commands', () => {
  afterEach(() => registry.clear());
  const noise = path.join(here, 'fixtures', 'noise-adapter.mjs');
  const args = (command: string, extra: Record<string, unknown> = {}) =>
    ({ command, adapter: noise, corpus: corpusDir, format: 'table', help: false, version: false, limit: 12, ...extra }) as Parameters<typeof evalCommand>[0];

  it('paired: a tool that flags line 1 everywhere detects no real bug', async () => {
    const out = await evalCommand(args('paired'));
    expect(out).toContain('Paired fix run: fixture-noise');
    expect(out).toContain('Pairs asked: 12   scored: 12   errored: 0');
    expect(out).toMatch(/Detected before the fix:\s+0\s+\(0\.0% of pairs asked\)/);
    expect(out).toContain('Findings per file: 1.00 before, 1.00 after');
  });

  it('stability: the same noise every run is stable', async () => {
    const out = await evalCommand(args('stability', { runs: 2, domain: 'defects' }));
    expect(out).toContain('Finding stability: fixture-noise, 2 runs');
    expect(out).toContain('Same findings in every run:       100.0% of samples');
  });

  it('residual: needs two reviewers, and reports the panel as JSON', async () => {
    await expect(evalCommand(args('residual'))).rejects.toThrow(/at least two adapters/);
    registry.register(oracle);
    const json = JSON.parse(await evalCommand(args('residual', { adapter: `oracle,${noise}`, format: 'json', domain: 'defects', limit: 200 })));
    expect(json.reviewers.map((r: { tool: string }) => r.tool)).toEqual(['oracle', 'fixture-noise']);
    expect(json.union_recall).toBe(1);
    expect(json.estimate.estimated_total).toBeNull();
  });

  it('residual: --sample N scores N samples with issues, not N minus the clean ones drawn', async () => {
    registry.register(oracle);
    const json = JSON.parse(await evalCommand(args('residual', {
      adapter: `oracle,${noise}`, format: 'json', domain: 'defects', limit: undefined, sample: 40,
    })));
    expect(json.samples).toBe(40);
    expect(json.selected_ids).toHaveLength(40);
  });

  it('receipt: says so when the tool cannot verify claims', async () => {
    await expect(evalCommand(args('receipt'))).rejects.toThrow(/receipt failed: .*does not implement verifyClaim/);
  });

  it('records what the run was given and covered, and says so in the table', async () => {
    const json = JSON.parse(await evalCommand(args('paired', { format: 'json' })));
    expect(json.eval).toBe('paired');
    expect(json.parameters).toEqual({ seed: 1 });
    expect(json.tools).toEqual([{ name: 'fixture-noise', version: expect.any(String), resources: null }]);
    expect(json.selected_ids).toHaveLength(12);
    expect(json.conditions.samples).toMatchObject({ selected: 12, scored: 12 });
    expect(json.conditions.budget).toEqual({ timeout_ms: 30_000, concurrency: 1, retries: 2 });
    expect(json.coverage.complete).toBe(false);
    expect(json.coverage.samples.evaluated).toHaveLength(12);
    expect(json.coverage.samples.not_selected).toHaveLength(corpus.length - 12);
    expect(json.usage[0]).toMatchObject({ tool: 'fixture-noise', reported: false });

    const table = await evalCommand(args('paired'));
    expect(table).toContain('Model served (fixture-noise): not reported by the adapter');
    expect(table).toContain('Conditions: 12 of 12 samples scored, timeout 30000ms, concurrency 1');
    expect(table).toContain('Coverage: INCOMPLETE');
  });

  it('a sample whose call failed is recorded as failed, not as covered', async () => {
    let calls = 0;
    registry.register(adapter('half', async () => {
      if (calls++ === 0) throw new Error('boom');
      return [];
    }));
    const json = JSON.parse(await evalCommand(args('stability', { adapter: 'half', format: 'json', runs: 2, limit: 4 })));
    expect(json.errored_ids).toHaveLength(1);
    expect(json.conditions.samples).toMatchObject({ selected: 4, scored: 3 });
    expect(json.coverage.samples.failed).toEqual(json.errored_ids);
    expect(json.coverage.incomplete_reasons.join('\n')).toMatch(/1 of 4 selected samples failed or timed out/);
    expect(json.parameters).toEqual({ runs: 2 });
  });

  it('a panel records each reviewer, and no single grant', async () => {
    registry.register(adapter('oracle', oracle.analyze, { declareResources: () => ({ tools: [], network: false }) }));
    const json = JSON.parse(await evalCommand(args('residual', { adapter: `oracle,${noise}`, format: 'json', domain: 'defects', limit: 20 })));
    expect(json.tools.map((t: { resources: unknown }) => t.resources)).toEqual([{ tools: [], network: false }, null]);
    expect(json.conditions.resources).toBeNull();
    expect(json.conditions.samples.selected).toBe(json.selected_ids.length);
  });

  it('compare: reads eval results, and refuses a different eval, setting or sample set', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-eval-compare-'));
    const write = async (name: string, command: string, extra: Record<string, unknown> = {}) => {
      const file = path.join(dir, name);
      await evalCommand(args(command, { format: 'json', output: file, ...extra }));
      return file;
    };
    const compare = (input: string, against: string, allowUnequal = false) =>
      compareCommand({ ...args('compare'), input, against, allowUnequal } as Parameters<typeof compareCommand>[0]);
    const refusal = (input: string, against: string): string => {
      try {
        compare(input, against);
      } catch (err) {
        expect(err).toMatchObject({ exitCode: 5 });
        return (err as Error).message;
      }
      throw new Error('was not refused');
    };
    try {
      const a = await write('a.json', 'stability', { runs: 2 });
      const same = compare(a, await write('b.json', 'stability', { runs: 2 }));
      expect(same).toContain('CONDITIONS NOT FULLY VERIFIED');
      expect(same).toContain('| stability | fixture-noise');
      expect(same).toMatch(/\| identical_rate \| 1 \| 1 \|/);

      expect(refusal(a, await write('c.json', 'stability', { runs: 3 }))).toContain('eval settings');
      expect(refusal(a, await write('d.json', 'stability', { runs: 2, limit: 6 }))).toContain('samples selected');
      expect(refusal(a, await write('e.json', 'stability', { runs: 2, timeout: 5000 }))).toContain('timeout');
      const paired = await write('f.json', 'paired');
      expect(refusal(a, paired)).toContain('eval: stability vs paired');
      expect(compare(a, paired, true)).toContain('WARNING: UNEQUAL CONDITIONS');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the record of a paired run changes when a fixed file does', () => {
    const selected = withFix.slice(0, 3);
    const record = (samples: CorpusSample[], kind: 'paired' | 'stability') => describeEvalRun({
      kind, adapters: [oracle], corpus: samples, selectedIds: samples.map((s) => s.id), erroredIds: [],
      timeout_ms: 1000, concurrency: 1,
    });
    const edited = selected.map((s, i) => (i === 0
      ? { ...s, fix: { ...s.fix!, files: s.fix!.files.map((f) => ({ ...f, content: `${f.content}\n` })) } }
      : s));
    expect(record(edited, 'paired').inputs_digest).not.toBe(record(selected, 'paired').inputs_digest);
    expect(record(edited, 'paired').conditions).toEqual(record(selected, 'paired').conditions);
    // Stability never shows the fixed file, so it does not enter its record
    expect(record(edited, 'stability').inputs_digest).toBe(record(selected, 'stability').inputs_digest);
  });

  it('reports missing flags and unknown adapters with the usual exit codes', async () => {
    await expect(evalCommand(args('paired', { adapter: undefined }))).rejects.toMatchObject({ exitCode: 2 });
    await expect(evalCommand(args('paired', { corpus: undefined }))).rejects.toMatchObject({ exitCode: 2 });
    await expect(evalCommand(args('paired', { adapter: 'no-such-tool' }))).rejects.toBeInstanceOf(CliError);
    await expect(evalCommand(args('paired', { adapter: 'a,b' }))).rejects.toThrow(/exactly one adapter/);
  });
});
