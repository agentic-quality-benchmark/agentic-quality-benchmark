import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { classifyTask, importSweTasks, readSnapshot, rustTestModule, PERMISSIVE_LICENSES } from '../src/importers/swe-tasks.js';
import type { SweTask } from '../src/importers/swe-tasks.js';
import { matchFindings } from '../src/matcher.js';
import { importCommand, CliError } from '../src/cli.js';
import { shortHash } from '../src/importers/common.js';
import type { CorpusSample, Finding } from '../src/types.js';
import { validateCorpus } from '../src/corpus/validator.js';
import { loadCorpusFromDirectory } from '../src/corpus/loader.js';

// ─── Fixtures ───────────────────────────────────────────────────────────────

const RUST_FILE = [
  'pub fn clamp_index(index: usize, len: usize) -> usize {', // 1
  '    if index > len {', // 2
  '        len', // 3
  '    } else {', // 4
  '        index', // 5
  '    }', // 6
  '}', // 7
  '', // 8
  '#[cfg(test)]', // 9
  'mod tests {', // 10
  '    use super::*;', // 11
  '', // 12
  '    #[test]', // 13
  '    fn keeps_small() {', // 14
  '        assert_eq!(clamp_index(1, 4), 1);', // 15
  '    }', // 16
  '}', // 17
  '',
].join('\n');

/** Fixes lines 2-3, adds a unit test inside the file's test module, and touches a changelog and a test file. */
const RUST_PATCH = [
  'diff --git a/CHANGELOG.md b/CHANGELOG.md',
  'index 1111111..2222222 100644',
  '--- a/CHANGELOG.md',
  '+++ b/CHANGELOG.md',
  '@@ -1,1 +1,2 @@',
  ' # Changes',
  '+- clamp_index no longer returns len',
  'diff --git a/src/clamp.rs b/src/clamp.rs',
  'index 3333333..4444444 100644',
  '--- a/src/clamp.rs',
  '+++ b/src/clamp.rs',
  '@@ -1,5 +1,5 @@',
  ' pub fn clamp_index(index: usize, len: usize) -> usize {',
  '-    if index > len {',
  '-        len',
  '+    if index >= len {',
  '+        len - 1',
  '     } else {',
  '         index',
  '@@ -14,4 +14,9 @@ mod tests {',
  '     fn keeps_small() {',
  '         assert_eq!(clamp_index(1, 4), 1);',
  '     }',
  '+',
  '+    #[test]',
  '+    fn clamps_at_len() {',
  '+        assert_eq!(clamp_index(4, 4), 3);',
  '+    }',
  ' }',
  'diff --git a/tests/clamp.rs b/tests/clamp.rs',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/tests/clamp.rs',
  '@@ -0,0 +1,1 @@',
  '+// integration test',
  '',
].join('\n');

const TS_FILE = [
  'export function parsePort(value: string): number {', // 1
  '  const port = Number(value);', // 2
  '  return port;', // 3
  '}', // 4
  '',
].join('\n');

/** A fix that only adds lines, between lines 2 and 3. */
const TS_PATCH = [
  'diff --git a/packages/core/src/port.ts b/packages/core/src/port.ts',
  '--- a/packages/core/src/port.ts',
  '+++ b/packages/core/src/port.ts',
  '@@ -1,4 +1,7 @@',
  ' export function parsePort(value: string): number {',
  '   const port = Number(value);',
  '+  if (!Number.isInteger(port) || port < 1 || port > 65535) {',
  "+    throw new RangeError('invalid port');",
  '+  }',
  '   return port;',
  ' }',
  'diff --git a/packages/core/src/port.test.ts b/packages/core/src/port.test.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/packages/core/src/port.test.ts',
  '@@ -0,0 +1,1 @@',
  "+import { parsePort } from './port';",
  '',
].join('\n');

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

function rustTask(overrides: Partial<SweTask> = {}): SweTask {
  return {
    dataset: 'swe-rebench-v2',
    instance_id: 'acme__clamp-12',
    repo: 'acme/clamp',
    base_commit: COMMIT_A,
    created_at: '2025-08-01',
    language: 'rust',
    license: 'Apache-2.0',
    categories: ['minor_bug', 'regression_bug'],
    labels: null,
    title: 'clamp_index returns len for index == len',
    patch: RUST_PATCH,
    ...overrides,
  };
}

function tsTask(overrides: Partial<SweTask> = {}): SweTask {
  return {
    dataset: 'swe-bench-live',
    instance_id: 'acme__net-7',
    repo: 'acme/net',
    base_commit: COMMIT_B,
    created_at: '2026-03-02',
    language: 'typescript',
    license: 'MIT',
    categories: null,
    labels: ['bug'],
    title: 'parsePort accepts out-of-range values',
    patch: TS_PATCH,
    ...overrides,
  };
}

/** Serve the fixture files by URL, like raw.githubusercontent.com would. */
function serve(files: Record<string, string>): (url: string) => Promise<string | null> {
  return async (url) => files[url] ?? null;
}

const RUST_URL = `https://raw.githubusercontent.com/acme/clamp/${COMMIT_A}/src/clamp.rs`;
const TS_URL = `https://raw.githubusercontent.com/acme/net/${COMMIT_B}/packages/core/src/port.ts`;

// ─── classifyTask ───────────────────────────────────────────────────────────

describe('classifyTask', () => {
  it('takes a task whose dataset categories are all bug categories, at the most severe of them', () => {
    expect(classifyTask({ categories: ['minor_bug', 'regression_bug'], labels: null, title: '' })).toEqual({ bug: true, severity: 'high' });
    expect(classifyTask({ categories: ['minor_bug'], labels: null, title: '' })).toEqual({ bug: true, severity: 'low' });
    expect(classifyTask({ categories: ['critical_bug', 'edge_case_bug'], labels: null, title: '' }).severity).toBe('critical');
  });

  it('leaves out a task that the dataset also calls a feature, or does not categorise', () => {
    expect(classifyTask({ categories: ['minor_bug', 'core_feat'], labels: null, title: 'bug: crash' }).bug).toBe(false);
    expect(classifyTask({ categories: [], labels: null, title: 'bug: crash' }).bug).toBe(false);
  });

  it('without categories, takes an issue with a bug label and no feature label', () => {
    expect(classifyTask({ categories: null, labels: ['C-bug', 'A-parser'], title: 'x' }).bug).toBe(true);
    expect(classifyTask({ categories: null, labels: ['type: regression'], title: 'x' }).bug).toBe(true);
    expect(classifyTask({ categories: null, labels: ['bug', 'enhancement'], title: 'x' }).bug).toBe(false);
    expect(classifyTask({ categories: null, labels: ['feature request'], title: '[Bug] crash' }).bug).toBe(false);
  });

  it('leaves out an issue the maintainers labelled as not a bug', () => {
    expect(classifyTask({ categories: null, labels: ['not bug'], title: 'TypeError: Body is unusable' }).bug).toBe(false);
    expect(classifyTask({ categories: null, labels: ['bug', 'wontfix'], title: 'x' }).bug).toBe(false);
    expect(classifyTask({ categories: null, labels: ['invalid'], title: 'Formatter panics' }).bug).toBe(false);
  });

  it('without categories or labels, goes by a title that says bug, crash, panic or wrong result', () => {
    expect(classifyTask({ categories: null, labels: [], title: '[Bug] Duplicate error on missing return type' }).bug).toBe(true);
    expect(classifyTask({ categories: null, labels: [], title: 'Formatter panics on empty input' }).bug).toBe(true);
    expect(classifyTask({ categories: null, labels: [], title: 'Stacked charts interpolate incorrectly' }).bug).toBe(true);
    expect(classifyTask({ categories: null, labels: [], title: 'Add Vertex AI support' }).bug).toBe(false);
    expect(classifyTask({ categories: null, labels: [], title: 'Flag mixing up "flaunt" and "flout"' }).bug).toBe(false);
  });

  it('does not read "debug" or "price" as bug words', () => {
    expect(classifyTask({ categories: null, labels: ['debugger'], title: 'Improve debug output' }).bug).toBe(false);
    expect(classifyTask({ categories: null, labels: ['service'], title: 'x' }).bug).toBe(false);
  });
});

// ─── rustTestModule ─────────────────────────────────────────────────────────

describe('rustTestModule', () => {
  it('finds the line range of the unit-test module', () => {
    expect(rustTestModule(RUST_FILE.split('\n'))).toEqual({ start: 9, end: 17 });
  });

  it('is null when tests live in another file or there are none', () => {
    expect(rustTestModule(['fn a() {}', '#[cfg(test)]', 'mod tests;'])).toBeNull();
    expect(rustTestModule(['fn a() {}'])).toBeNull();
    // an attribute on a single item is not a test module
    expect(rustTestModule(['#[cfg(test)]', 'fn helper() {}'])).toBeNull();
  });
});

// ─── importSweTasks ─────────────────────────────────────────────────────────

describe('importSweTasks', () => {
  let tmp: string;
  let corpus: string;
  let snapshot: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-swe-'));
    corpus = path.join(tmp, 'corpus');
    snapshot = path.join(tmp, 'snapshot');
    fs.mkdirSync(corpus);
    fs.mkdirSync(snapshot);
    fs.writeFileSync(path.join(corpus, 'manifest.json'), JSON.stringify({
      domains: { defects: { categories: ['null-deref'], current_samples: 0 } },
      total_current_samples: 0,
    }, null, 2));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function write(name: string, tasks: SweTask[]): void {
    fs.writeFileSync(path.join(snapshot, name), tasks.map((t) => JSON.stringify(t)).join('\n') + '\n');
  }
  const run = (files: Record<string, string>, extra: Record<string, unknown> = {}) =>
    importSweTasks({ sourceDir: snapshot, corpusDir: corpus, cacheDir: path.join(tmp, 'cache'), fetchText: serve(files), ...extra });

  it('makes one Rust sample at the fixed lines and ignores the unit test added in the same file', async () => {
    write('swe-rebench-v2.rust.jsonl', [rustTask()]);
    const report = await run({ [RUST_URL]: RUST_FILE });

    expect(report.rejected).toEqual([]);
    expect(report.written).toBe(1);
    const [sample] = loadCorpusFromDirectory(corpus);
    expect(sample.id).toBe('defects-logic-error-301');
    expect(sample.language).toBe('rust');
    expect(sample.files).toEqual([{ path: 'src/clamp.rs', content: RUST_FILE }]);
    expect(sample.ground_truth.issues).toHaveLength(1);
    expect(sample.ground_truth.issues[0]).toMatchObject({
      type: 'logic-error',
      severity: 'high',
      location: { file: 'src/clamp.rs', line_start: 2, line_end: 3 },
    });
    expect(sample.metadata).toMatchObject({
      source: `swe-rebench-v2:acme__clamp-12@${COMMIT_A.slice(0, 12)}`,
      sourcing_method: 'historical_bugfix',
      human_verified: false,
      license: 'Apache-2.0',
      source_url: 'https://github.com/acme/clamp/pull/12',
      source_date: '2025-08-01',
    });

    // the fixed file is rebuilt from the patch, unit test and all, with the place the fix landed
    const fixed = sample.fix!.files[0].content.split('\n');
    expect(sample.fix!.files[0].path).toBe('src/clamp.rs');
    expect(fixed.slice(1, 3)).toEqual(['    if index >= len {', '        len - 1']);
    expect(fixed).toContain('    fn clamps_at_len() {');
    expect(fixed).toHaveLength(RUST_FILE.split('\n').length + 5);
    expect(sample.fix!.location).toEqual({ file: 'src/clamp.rs', line_start: 2, line_end: 3 });
    expect(sample.fix!.summary).toBe('clamp_index returns len for index == len');
  });

  it('makes a TypeScript sample for a fix that only adds lines, at the lines it went between', async () => {
    write('swe-bench-live.ts.jsonl', [tsTask()]);
    const report = await run({ [TS_URL]: TS_FILE });

    expect(report.rejected).toEqual([]);
    const [sample] = loadCorpusFromDirectory(corpus);
    expect(sample.id).toBe('defects-logic-error-501');
    expect(sample.language).toBe('typescript');
    expect(sample.ground_truth.issues[0].location).toEqual({ file: 'packages/core/src/port.ts', line_start: 2, line_end: 3 });
    expect(sample.fix!.location).toEqual({ file: 'packages/core/src/port.ts', line_start: 3, line_end: 5 });
    expect(sample.fix!.files[0].content.split('\n')[3]).toBe("    throw new RangeError('invalid port');");
    expect(sample.metadata).toMatchObject({ license: 'MIT', source_date: '2026-03-02', verified_by: ['upstream:swe-bench-live-multilang', 'importer:swe-tasks-v1'] });
  });

  it('writes a corpus that validates, and a second run changes nothing', async () => {
    write('swe-rebench-v2.rust.jsonl', [rustTask()]);
    write('swe-bench-live.ts.jsonl', [tsTask()]);
    const files = { [RUST_URL]: RUST_FILE, [TS_URL]: TS_FILE };
    const first = await run(files);
    expect(first.written).toBe(2);
    expect(first.by_category['defects/logic-error']).toEqual({ defect: 2, clean: 0 });

    const manifest = JSON.parse(fs.readFileSync(path.join(corpus, 'manifest.json'), 'utf-8'));
    expect(manifest.total_current_samples).toBe(2);
    expect(manifest.domains.defects.categories).toContain('logic-error');
    const samples = loadCorpusFromDirectory(corpus);
    expect(validateCorpus(samples, manifest).errors.filter((e) => e.field !== 'adversarial_negative_ratio')).toEqual([]);

    // the second run must not need the network: everything comes from the cache
    const second = await run({});
    expect(second.written).toBe(0);
    expect(second.unchanged).toBe(2);
  });

  it.each([
    ['a licence that is not on the allow-list', rustTask({ license: 'GPL-3.0' }), 'licence is missing or not on the allow-list'],
    ['no licence', rustTask({ license: null }), 'licence is missing or not on the allow-list'],
    ['a feature', rustTask({ categories: ['core_feat'] }), 'dataset does not categorise the task as only a bug fix'],
    ['an abbreviated commit id', rustTask({ base_commit: 'abc1234' }), 'repository or commit id malformed'],
    ['a second changed source file', rustTask({ patch: RUST_PATCH.replace('a/tests/clamp.rs b/tests/clamp.rs', 'a/src/other.rs b/src/other.rs').replace('--- /dev/null\n+++ b/tests/clamp.rs', '--- a/src/other.rs\n+++ b/src/other.rs') }), 'fix does not touch exactly one existing source file'],
    ['a changed build file', rustTask({ patch: RUST_PATCH.replace(/CHANGELOG\.md/g, 'Cargo.toml') }), 'fix does not touch exactly one existing source file'],
  ])('rejects %s', async (_name, task, reason) => {
    write('swe-rebench-v2.rust.jsonl', [task]);
    const report = await run({ [RUST_URL]: RUST_FILE });
    expect(report.written).toBe(0);
    expect(report.rejected).toEqual([{ item: `swe-rebench-v2:${task.instance_id}`, reason }]);
    expect(loadCorpusFromDirectory(corpus)).toEqual([]);
  });

  it('rejects a task when the fetched file does not show the lines the patch shows', async () => {
    write('swe-rebench-v2.rust.jsonl', [rustTask()]);
    // one context line differs: the removed lines still match
    const moved = RUST_FILE.replace('    } else {', '    } else { // moved');
    const report = await run({ [RUST_URL]: moved });
    expect(report.rejected.map((r) => r.reason)).toEqual(['patch does not apply at the recorded lines of the fetched file']);
  });

  it('rejects a task whose file is missing, too long, or holds a very long line', async () => {
    write('swe-rebench-v2.rust.jsonl', [rustTask()]);
    expect((await run({})).rejected[0].reason).toBe('file not found at the commit before the fix');

    fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
    expect((await run({ [RUST_URL]: RUST_FILE }, { maxFileLines: 10 })).rejected[0].reason).toBe('file is longer than 10 lines');

    fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
    const minified = RUST_FILE.replace('        index', `        index // ${'x'.repeat(400)}`);
    expect((await run({ [RUST_URL]: minified })).rejected[0].reason).toBe('file has a line longer than 400 characters (generated or minified)');
  });

  it('rejects a fix of more than one hunk, a hunk that is too wide, and a large pure addition', async () => {
    const twoHunks = RUST_PATCH.replace('@@ -14,4 +14,9 @@ mod tests {', '@@ -6,2 +6,3 @@\n     }\n+// trailing\n }\n@@ -14,4 +14,9 @@ mod tests {');
    write('swe-rebench-v2.rust.jsonl', [rustTask({ patch: twoHunks })]);
    expect((await run({ [RUST_URL]: RUST_FILE })).rejected[0].reason).toBe('fix is more than one hunk');

    write('swe-rebench-v2.rust.jsonl', [rustTask()]);
    expect((await run({ [RUST_URL]: RUST_FILE }, { maxHunkLines: 1 })).rejected[0].reason).toBe('the hunk is wider than 1 lines');

    fs.rmSync(path.join(snapshot, 'swe-rebench-v2.rust.jsonl'));
    write('swe-bench-live.ts.jsonl', [tsTask()]);
    expect((await run({ [TS_URL]: TS_FILE }, { maxAddedLines: 2 })).rejected[0].reason).toBe('fix only adds code, and more than 2 lines of it');
  });

  it('rejects a fix that puts many more lines in place of the ones it removes', async () => {
    write('swe-rebench-v2.rust.jsonl', [rustTask()]);
    const report = await run({ [RUST_URL]: RUST_FILE }, { maxReplacementLines: 1 });
    expect(report.rejected[0].reason).toBe('fix rewrites the code with more than 1 new lines');
  });

  it('rejects a fix that only changes the unit tests in the file', async () => {
    const testOnly = RUST_PATCH.replace(/@@ -1,5 \+1,5 @@[\s\S]*?(?=@@ -14,4)/, '');
    write('swe-rebench-v2.rust.jsonl', [rustTask({ patch: testOnly })]);
    expect((await run({ [RUST_URL]: RUST_FILE })).rejected[0].reason).toBe('fix only changes unit tests');
  });

  it('keeps the newest tasks when a repository has more than the limit', async () => {
    const older = rustTask({ instance_id: 'acme__clamp-3', created_at: '2024-01-05' });
    const newer = rustTask({ instance_id: 'acme__clamp-12', created_at: '2025-08-01' });
    write('swe-rebench-v2.rust.jsonl', [older, newer]);
    const report = await run({ [RUST_URL]: RUST_FILE }, { maxPerRepo: 1 });

    expect(report.written).toBe(1);
    expect(report.rejected).toEqual([{ item: 'swe-rebench-v2:acme__clamp-3', reason: 'repository already has 1 samples' }]);
    expect(loadCorpusFromDirectory(corpus)[0].metadata.source_date).toBe('2025-08-01');
  });

  it('takes a task once when two datasets carry it', async () => {
    write('swe-bench-live.rust.jsonl', [rustTask({ dataset: 'swe-bench-live', categories: null, labels: ['bug'] })]);
    write('swe-rebench-v2.rust.jsonl', [rustTask()]);
    const report = await run({ [RUST_URL]: RUST_FILE });
    expect(report.written).toBe(1);
    expect(report.rejected.map((r) => r.reason)).toEqual(['same task already taken from another dataset']);
  });

  it('stops at the per-language limit', async () => {
    write('swe-rebench-v2.rust.jsonl', [rustTask(), rustTask({ instance_id: 'acme__clamp-13', repo: 'acme/clamp2' })]);
    const files = { [RUST_URL]: RUST_FILE, [RUST_URL.replace('acme/clamp/', 'acme/clamp2/')]: RUST_FILE };
    const report = await run(files, { maxPerLanguage: 1 });
    expect(report.written).toBe(1);
  });

  it('says so when the snapshot directory is missing or empty', async () => {
    expect(() => readSnapshot(path.join(tmp, 'nope'))).toThrow(/does not exist/);
    expect(() => readSnapshot(snapshot)).toThrow(/No \.jsonl snapshot files/);
  });

  it('runs from the command line, reading fetched files from the cache directory', async () => {
    write('swe-rebench-v2.rust.jsonl', [rustTask()]);
    const cache = path.join(tmp, 'cache');
    fs.mkdirSync(cache);
    fs.writeFileSync(path.join(cache, `${shortHash(RUST_URL, 24)}.txt`), RUST_FILE);

    const args = { command: 'import-swe-tasks', source: snapshot, corpus, cache, format: 'text' };
    const output = await importCommand(args as Parameters<typeof importCommand>[0]);
    expect(output).toContain('Import: swe-tasks');
    expect(output).toContain('Written: 1   Unchanged: 0   Rejected: 0');
    expect(loadCorpusFromDirectory(corpus)).toHaveLength(1);

    await expect(importCommand({ ...args, source: undefined } as Parameters<typeof importCommand>[0])).rejects.toBeInstanceOf(CliError);
    await expect(importCommand({ ...args, source: path.join(tmp, 'nope') } as Parameters<typeof importCommand>[0])).rejects.toThrow(/Import failed: Snapshot directory does not exist/);
  });

  it('allows only licences that permit redistribution', () => {
    for (const copyleft of ['GPL-3.0', 'AGPL-3.0', 'LGPL-3.0', 'MPL-2.0', 'EUPL-1.2', 'NOASSERTION']) {
      expect(PERMISSIVE_LICENSES.has(copyleft)).toBe(false);
    }
  });
});

// ─── Scoring a label that has no class ──────────────────────────────────────

describe("matching against the catch-all 'logic-error'", () => {
  function sampleWith(type: string): CorpusSample {
    return {
      id: 'defects-x-001',
      domain: 'defects',
      category: 'logic-error',
      language: 'rust',
      difficulty: 3,
      files: [{ path: 'src/clamp.rs', content: RUST_FILE }],
      ground_truth: {
        issues: [{ type, severity: 'medium', location: { file: 'src/clamp.rs', line_start: 2, line_end: 3 }, description: 'd', fix_available: true }],
        false_positives: [],
      },
      metadata: { source: 's', sourcing_method: 'historical_bugfix', human_verified: false, verification_date: '2026-12-23', verified_by: ['a', 'b'] },
    };
  }
  function report(category: string): Finding {
    return {
      id: 'f1',
      domain: 'defects',
      category,
      severity: 'medium',
      location: { file: 'src/clamp.rs', line_start: 2, line_end: 3 },
      description: 'wrong comparison',
      confidence: 0.9,
    };
  }
  const outcome = (reported: string, truth: string) => {
    const r = matchFindings([report(reported)], sampleWith(truth));
    return { tp: r.true_positives.length, fp: r.false_positives.map((f) => f.reason) };
  };

  it('credits any defect class reported at the place where ground truth is logic-error', () => {
    expect(outcome('off-by-one', 'logic-error')).toEqual({ tp: 1, fp: [] });
    expect(outcome('Null Deref', 'logic-error')).toEqual({ tp: 1, fp: [] });
    expect(outcome('logic-error', 'logic-error')).toEqual({ tp: 1, fp: [] });
  });

  it('does not credit a label from outside the defect classes', () => {
    expect(outcome('CWE-89', 'logic-error')).toEqual({ tp: 0, fp: ['wrong_type'] });
    expect(outcome('code-smell', 'logic-error')).toEqual({ tp: 0, fp: ['wrong_type'] });
    expect(outcome('totally-unrelated-thing', 'logic-error')).toEqual({ tp: 0, fp: ['wrong_type'] });
  });

  it('does not work the other way: logic-error is not credit for a specific class', () => {
    expect(outcome('logic-error', 'off-by-one')).toEqual({ tp: 0, fp: ['wrong_type'] });
    expect(outcome('logic-error', 'CWE-89')).toEqual({ tp: 0, fp: ['wrong_type'] });
  });
});
