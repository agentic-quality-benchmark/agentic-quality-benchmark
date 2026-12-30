/** Two runs are compared only when they were given the same things. */
import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runEvaluation } from '../src/runner.js';
import { registry } from '../src/adapters/registry.js';
import { opaqueSampleId } from '../src/redact.js';
import { compareConditions, describeConditions } from '../src/conditions.js';
import type { RunConditions } from '../src/conditions.js';
import { compareResults } from '../src/cli/compare.js';
import { compareCommand, parseCliArgs } from '../src/cli.js';
import { addToLeaderboard } from '../src/leaderboard/store.js';
import { formatLeaderboardTable, formatLeaderboardMarkdown } from '../src/leaderboard/formatter.js';
import { loadCorpusFromDirectory } from '../src/corpus/loader.js';
import type { AQBResult, DeclaredResources, Scorecard } from '../src/types.js';

const harness = path.resolve(__dirname, '..');
const corpusDir = path.resolve(harness, '..', 'corpus', 'v0.1');
const samples = loadCorpusFromDirectory(corpusDir).slice(0, 6);
const full: DeclaredResources = { tools: [], network: false, token_budget_per_sample: 1000 };

const conditions = (
  resources?: DeclaredResources,
  extra: Partial<Parameters<typeof describeConditions>[0]> = {},
): RunConditions => describeConditions({
  adapter: resources ? { declareResources: () => resources } : {},
  selected: samples, timeout_ms: 1000, concurrency: 1, ...extra,
});

const result = (tool: string, c?: RunConditions): AQBResult => ({
  tool, version: '1', conditions: c,
  metrics: { precision: 1, recall: 0.5, f1: 0.66, severity_weighted_recall: 0.5, fabrication_rate: 0 },
}) as unknown as AQBResult;

describe('conditions', () => {
  it('are equal for the same samples, budget, grader and grants', () => {
    expect(compareConditions(conditions(full), conditions({ ...full })).status).toBe('equal');
  });

  it('name each thing that differs', () => {
    const differs = (b: RunConditions) => {
      const c = compareConditions(conditions(full), b);
      expect(c.status).toBe('unequal');
      return c.differences.join('\n');
    };
    expect(differs(conditions(full, { timeout_ms: 2000 }))).toContain('timeout');
    expect(differs(conditions(full, { selected: samples.slice(1) }))).toContain('samples selected');
    expect(differs(conditions(full, { scored: samples.slice(1) }))).toContain('samples scored');
    expect(differs(conditions({ ...full, network: true }))).toContain('network access');
    expect(differs(conditions({ ...full, tools: ['shell'] }))).toContain('tools granted');
  });

  it('compare the adapter call limit when both declare one, and say so when only one does', () => {
    const c = compareConditions(conditions({ ...full, call_timeout_ms: 180_000 }), conditions({ ...full, call_timeout_ms: 30_000 }));
    expect(c.status).toBe('unequal');
    expect(c.differences.join('\n')).toContain('adapter call limit');
    expect(compareConditions(conditions({ ...full, call_timeout_ms: 5 }), conditions({ ...full, call_timeout_ms: 5 })).status).toBe('equal');
    const one = compareConditions(conditions({ ...full, call_timeout_ms: 5 }), conditions(full));
    expect(one.status).toBe('unverified');
    expect(one.unverified.join('\n')).toContain('adapter call limit');
  });

  it('do not compare the model name', () => {
    const c = compareConditions(conditions({ ...full, model: 'a' }), conditions({ ...full, model: 'b' }));
    expect(c.status).toBe('equal');
  });

  it('are unverified, not equal, when a tool declares nothing or nothing was recorded', () => {
    expect(compareConditions(conditions(), conditions()).status).toBe('unverified');
    expect(compareConditions(undefined, conditions(full)).status).toBe('unverified');
  });
});

describe('comparing results', () => {
  const a = result('a', conditions(full));
  const b = result('b', conditions(full, { timeout_ms: 2000 }));

  it('refuses unequal conditions unless told otherwise, then flags them', () => {
    const refused = compareResults(a, b, false);
    expect(refused.compared).toBe(false);
    expect(refused.text).not.toContain('| Precision |');

    const flagged = compareResults(a, b, true);
    expect(flagged.compared).toBe(true);
    expect(flagged.text).toContain('WARNING: UNEQUAL CONDITIONS');
  });

  it('exits 5 from the CLI command', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-compare-'));
    const files = [a, b].map((r, i) => {
      const file = path.join(dir, `${i}.json`);
      fs.writeFileSync(file, JSON.stringify(r));
      return file;
    });
    const args = parseCliArgs(['compare', '--input', files[0], '--against', files[1]]);
    expect(() => compareCommand(args)).toThrowError(expect.objectContaining({ exitCode: 5 }));
    expect(compareCommand({ ...args, allowUnequal: true })).toContain('| Recall |');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('flags a leaderboard that ranks unequal runs', () => {
    const card = (tool: string, c: RunConditions) => ({
      tool_name: tool, tool_version: '1', corpus_version: 'v0.1', run_date: '', sample_count: 6,
      conditions: c,
      aggregate: { f1: 1, precision: 1, recall: 1, fabrication_rate: 0, severity_weighted_recall: 1 },
    }) as unknown as Scorecard;
    let board = addToLeaderboard({ entries: [], last_updated: '', corpus_version: '' }, card('a', conditions(full)));
    board = addToLeaderboard(board, card('b', conditions(full)));
    expect(formatLeaderboardTable(board)).not.toContain('UNEQUAL');
    board = addToLeaderboard(board, card('c', conditions(full, { timeout_ms: 9 })));
    expect(formatLeaderboardTable(board)).toContain('UNEQUAL');
    expect(formatLeaderboardMarkdown(board)).toContain('c vs a: unequal conditions (timeout (ms))');
  });
});

describe('what a run records and shows', () => {
  afterEach(() => registry.clear());

  it('records conditions on the scorecard, with failures counted out of the scored set', async () => {
    let calls = 0;
    registry.register({
      name: 'half', version: '0',
      analyze: async () => { if (calls++ === 0) throw new Error('boom'); return []; },
    });
    const { scorecard } = await runEvaluation({
      adapter: 'half', corpusDir, concurrency: 1, timeout: 1000, limit: 4,
    });
    const c = scorecard.conditions!;
    expect(c.samples).toMatchObject({ selected: 4, scored: 3 });
    expect(c.samples.scored_digest).not.toBe(c.samples.selected_digest);
    expect(c.budget).toEqual({ timeout_ms: 1000, concurrency: 1, retries: 2 });
    expect(c.isolation).toBe('in-process');
  });

  let dir: string;
  beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-ids-')); });
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('gives sample ids that cannot be tabulated from the public corpus', () => {
    const id = samples[0].id;
    const unsalted = createHash('sha256').update(id).digest('hex').slice(0, 12);
    expect(opaqueSampleId(id)).not.toContain(unsalted);

    // A second process derives different ids for the same sample
    const script = path.join(dir, 'id.mts');
    fs.writeFileSync(script, `
      import { opaqueSampleId } from ${JSON.stringify(path.join(harness, 'src', 'redact.ts'))};
      process.stdout.write(opaqueSampleId(${JSON.stringify(id)}));
    `);
    const other = execFileSync(path.join(harness, 'node_modules', '.bin', 'tsx'), [script]).toString();
    expect(other).toMatch(/^sample-[0-9a-f]{12}$/);
    expect(other).not.toBe(opaqueSampleId(id));
  });
});
