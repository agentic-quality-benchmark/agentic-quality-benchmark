/**
 * A sample the tool gave no answer for must cost it, and a leaderboard row
 * must say when its run lost or skipped samples.
 */
import { reveal } from './helpers/reveal.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { runEvaluation } from '../src/runner.js';
import { registry } from '../src/adapters/registry.js';
import { LLMRawAdapter } from '../src/adapters/llm-raw-adapter.js';
import { addToLeaderboard, coverageLabel, coverageWarnings } from '../src/leaderboard/store.js';
import { formatLeaderboardMarkdown, formatLeaderboardTable } from '../src/leaderboard/formatter.js';
import type { Leaderboard, LeaderboardEntry } from '../src/leaderboard/store.js';
import type { AQBToolAdapter, CorpusSample, Finding } from '../src/types.js';

const FIXTURE_DIR = path.join(__dirname, '__fixtures__', 'errored-corpus');

function sample(id: string, overrides: Partial<CorpusSample> = {}): CorpusSample {
  return {
    id,
    domain: 'security',
    category: 'sql-injection',
    language: 'typescript',
    difficulty: 3,
    files: [{ path: `${id}.ts`, content: 'const q = `SELECT * FROM users WHERE id = ${id}`;' }],
    ground_truth: {
      issues: [{
        type: 'CWE-89',
        severity: 'critical',
        location: { file: `${id}.ts`, line_start: 1, line_end: 1 },
        description: 'SQL injection via template literal',
        fix_available: true,
      }],
      false_positives: [],
    },
    metadata: {
      source: 'synthetic', sourcing_method: 'synthetic', human_verified: false,
      verification_date: '2026-03-01', verified_by: [],
    },
    ...overrides,
  };
}

function clean(id: string): CorpusSample {
  const base = sample(id);
  return {
    ...base,
    ground_truth: { issues: [], false_positives: [] },
    metadata: { ...base.metadata, sourcing_method: 'adversarial_negative' },
  };
}

/** Finds every issue, except on the listed samples, where it throws. */
function oracle(failOn: string[] = []): AQBToolAdapter {
  return {
    name: 'oracle',
    version: '1.0.0',
    analyze: async (redacted): Promise<Finding[]> => {
      const full = reveal(redacted);
      if (failOn.includes(full.id)) throw new Error('boom');
      return full.ground_truth.issues.map((issue, i) => ({
        id: `f-${full.id}-${i}`, domain: full.domain, category: issue.type, severity: issue.severity,
        location: { ...issue.location }, description: issue.description, confidence: 1,
      }));
    },
  };
}

function write(samples: CorpusSample[]): void {
  for (const s of samples) {
    const dir = path.join(FIXTURE_DIR, s.domain);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${s.id}.json`), JSON.stringify(s));
  }
}

const run = (adapter: AQBToolAdapter) => {
  registry.register(adapter);
  return runEvaluation({ adapter: adapter.name, corpusDir: FIXTURE_DIR, concurrency: 1, timeout: 5000 });
};

const wipe = () => fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });

describe('errored samples in the score', () => {
  beforeEach(() => { registry.clear(); wipe(); });
  afterEach(() => { registry.clear(); wipe(); });

  it('counts every issue of an errored sample as missed', async () => {
    write(['s-001', 's-002', 's-003', 's-004'].map((id) => sample(id)));
    const result = await run(oracle(['s-002']));

    expect(result.samples_failed).toBe(1);
    expect(result.raw.true_positives).toHaveLength(3);
    expect(result.raw.false_negatives).toEqual([
      expect.objectContaining({ sample_id: 's-002', domain: 'security', reason: 'sample_errored' }),
    ]);
    expect(result.scorecard.aggregate.recall).toBeCloseTo(0.75);
    expect(result.scorecard.aggregate.precision).toBe(1);
    expect(result.scorecard.errored).toEqual({ samples: 1, issues_counted_as_missed: 1 });
  });

  it('carries the miss into the domain, difficulty and language breakdowns', async () => {
    write([
      sample('s-001', { difficulty: 2 }),
      sample('s-002', { difficulty: 5, language: 'python' }),
      sample('s-003', { difficulty: 5 }),
    ]);
    const { scorecard } = await run(oracle(['s-002']));

    expect(scorecard.by_domain.security.recall).toBeCloseTo(2 / 3);
    expect(scorecard.by_difficulty[2].recall).toBe(1);
    expect(scorecard.by_difficulty[3].recall).toBe(0);
    expect(scorecard.by_difficulty[5].recall).toBe(0.5);
    expect(scorecard.by_language.typescript.recall).toBe(1);
    expect(scorecard.by_language.python.recall).toBe(0);
  });

  it('scores a tool that errors on everything at zero recall, not at nothing', async () => {
    write([sample('s-001'), sample('s-002')]);
    const { scorecard } = await run(oracle(['s-001', 's-002']));

    expect(scorecard.aggregate.recall).toBe(0);
    expect(scorecard.errored).toEqual({ samples: 2, issues_counted_as_missed: 2 });
    expect(scorecard.coverage?.complete).toBe(false);
  });

  it('gives no true negative for a clean sample that errored', async () => {
    write([clean('c-001'), clean('c-002')]);
    const result = await run(oracle(['c-002']));

    expect(result.raw.true_negatives).toBe(1);
    expect(result.raw.false_negatives).toHaveLength(0);
    expect(result.scorecard.errored).toEqual({ samples: 1, issues_counted_as_missed: 0 });
  });

  it('leaves a run with no errors untouched', async () => {
    write([sample('s-001'), sample('s-002')]);
    const { scorecard, raw } = await run(oracle());

    expect(scorecard.aggregate.recall).toBe(1);
    expect(scorecard.errored).toBeUndefined();
    expect(raw.false_negatives).toHaveLength(0);
  });

  it('says in the coverage reasons that the issues were counted as missed', async () => {
    write([sample('s-001'), sample('s-002')]);
    const { scorecard } = await run(oracle(['s-001']));

    expect(scorecard.coverage?.incomplete_reasons).toContain(
      '1 of 2 selected samples failed or timed out; their issues are counted as missed',
    );
  });

  it('scores llm-raw at zero recall when every call fails, where it used to look like silence', async () => {
    write([sample('s-001'), clean('c-001')]);
    const adapter = new LLMRawAdapter(
      { provider: 'anthropic', model: 'm', apiKey: 'k' },
      async () => { throw new Error('529 overloaded'); },
    );
    const result = await run(adapter);

    expect(result.samples_failed).toBe(2);
    expect(result.errors.map((e) => e.error)).toEqual([
      'LLM call failed: 529 overloaded', 'LLM call failed: 529 overloaded',
    ]);
    expect(result.raw.true_negatives).toBe(0);
    expect(result.scorecard.aggregate.recall).toBe(0);
  });
});

describe('leaderboard coverage flag', () => {
  const empty: Leaderboard = { entries: [], last_updated: '', corpus_version: 'v0.1' };
  beforeEach(() => { registry.clear(); wipe(); });
  afterEach(() => { registry.clear(); wipe(); });

  it('records failed samples on the entry and shows them in both formats', async () => {
    write(['s-001', 's-002', 's-003'].map((id) => sample(id)));
    const { scorecard } = await run(oracle(['s-003']));
    const board = addToLeaderboard(empty, scorecard);
    const [entry] = board.entries;

    expect(entry.coverage).toMatchObject({ complete: false, evaluated: 2, failed: 1, not_selected: 0, in_corpus: 3 });
    expect(coverageLabel(entry)).toBe('INCOMPLETE (1 failed)');
    expect(formatLeaderboardTable(board)).toContain('INCOMPLETE (1 failed)');
    const markdown = formatLeaderboardMarkdown(board);
    expect(markdown).toContain('| INCOMPLETE (1 failed) |');
    expect(markdown).toContain('> Warning: oracle: incomplete run (1 of 3 selected samples failed or timed out');
  });

  const entry = (coverage?: LeaderboardEntry['coverage']): LeaderboardEntry => ({
    tool_name: 't', tool_version: '1', corpus_version: 'v0.1', run_date: '', f1: 1, precision: 1, recall: 1,
    fabrication_rate: 0, severity_weighted_recall: 1, sample_count: 10, ...(coverage ? { coverage } : {}),
  });
  const cov = { complete: false, evaluated: 10, failed: 0, not_selected: 0, in_corpus: 10, incomplete_reasons: ['r'] };

  it('labels each state, and never leaves an old entry looking complete', () => {
    expect(coverageLabel(entry())).toBe('not recorded');
    expect(coverageLabel(entry({ ...cov, complete: true, incomplete_reasons: [] }))).toBe('complete');
    expect(coverageLabel(entry(cov))).toBe('INCOMPLETE');
    expect(coverageLabel(entry({ ...cov, failed: 2, not_selected: 5 }))).toBe('INCOMPLETE (2 failed, 5 not selected)');
  });

  it('warns for missing and incomplete coverage, and not for a complete run', () => {
    expect(coverageWarnings([entry()])).toEqual(['Warning: t: coverage not recorded; treat as incomplete']);
    expect(coverageWarnings([entry(cov)])).toEqual(['Warning: t: incomplete run (r)']);
    expect(coverageWarnings([entry({ ...cov, complete: true, incomplete_reasons: [] })])).toEqual([]);
  });
});
