import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { importAdvisories } from '../src/importers/advisories.js';
import type { AdvisoryFix, AdvisoryOverride } from '../src/importers/advisories.js';
import { shortHash } from '../src/importers/common.js';
import { importCommand } from '../src/cli.js';
import { validateCorpus } from '../src/corpus/validator.js';
import { loadCorpusFromDirectory } from '../src/corpus/loader.js';

// ─── Fixtures ───────────────────────────────────────────────────────────────

const PY_FILE = [
  'import os', // 1
  '', // 2
  'ROOT = "/srv/files"', // 3
  '', // 4
  'def read(name):', // 5
  '    target = os.path.join(ROOT, name)', // 6
  '    with open(target) as handle:', // 7
  '        return handle.read()', // 8
  '',
].join('\n');

/** Adds an import (hunk 1), replaces line 6 and adds a check (hunk 2); also touches a test and a changelog. */
const PY_PATCH = [
  'diff --git a/CHANGELOG.md b/CHANGELOG.md',
  '--- a/CHANGELOG.md',
  '+++ b/CHANGELOG.md',
  '@@ -1,1 +1,2 @@',
  ' # Changes',
  '+- read() stays inside the root',
  'diff --git a/store/files.py b/store/files.py',
  '--- a/store/files.py',
  '+++ b/store/files.py',
  '@@ -1,2 +1,3 @@',
  ' import os',
  '+import pathlib',
  ' ',
  '@@ -5,4 +6,6 @@',
  ' def read(name):',
  '-    target = os.path.join(ROOT, name)',
  '+    target = os.path.realpath(os.path.join(ROOT, name))',
  '+    if not pathlib.Path(target).is_relative_to(ROOT):',
  '+        raise ValueError(name)',
  '     with open(target) as handle:',
  '         return handle.read()',
  'diff --git a/tests/test_files.py b/tests/test_files.py',
  '--- /dev/null',
  '+++ b/tests/test_files.py',
  '@@ -0,0 +1,1 @@',
  '+# test',
  '',
].join('\n');

const GO_FILE = ['package web', '', 'func Target(next string) string {', '\treturn next', '}', ''].join('\n');
/** A fix that only adds lines, between lines 3 and 4. */
const GO_PATCH = [
  'diff --git a/web/redirect.go b/web/redirect.go',
  '--- a/web/redirect.go',
  '+++ b/web/redirect.go',
  '@@ -1,5 +1,8 @@',
  ' package web',
  ' ',
  ' func Target(next string) string {',
  '+\tif len(next) < 1 || next[0] != \'/\' {',
  '+\t\treturn "/"',
  '+\t}',
  ' \treturn next',
  ' }',
  '',
].join('\n');

const PARENT_A = 'a'.repeat(40);
const PARENT_B = 'b'.repeat(40);
const FIX = 'f'.repeat(40);

function pyRow(overrides: Partial<AdvisoryFix> = {}): AdvisoryFix {
  return {
    ghsa_id: 'GHSA-aaaa-bbbb-cccc',
    cve_id: 'CVE-2026-11111',
    summary: 'store: file read outside the root directory',
    severity: 'high',
    published: '2026-05-01',
    cwes: ['CWE-22'],
    ecosystem: 'pip',
    repo: 'acme/store',
    fix_commit: FIX,
    parent: PARENT_A,
    commit_date: '2026-04-20',
    license: 'MIT',
    files_without_patch: [],
    patch: PY_PATCH,
    ...overrides,
  };
}

function goRow(overrides: Partial<AdvisoryFix> = {}): AdvisoryFix {
  return {
    ...pyRow(),
    ghsa_id: 'GHSA-dddd-eeee-ffff',
    cve_id: null,
    summary: 'web: redirect to any site',
    severity: 'moderate',
    published: '2026-06-01',
    cwes: ['CWE-601', 'CWE-20'],
    ecosystem: 'go',
    repo: 'acme/web',
    parent: PARENT_B,
    license: 'Apache-2.0',
    patch: GO_PATCH,
    ...overrides,
  };
}

const PY_URL = `https://raw.githubusercontent.com/acme/store/${PARENT_A}/store/files.py`;
const GO_URL = `https://raw.githubusercontent.com/acme/web/${PARENT_B}/web/redirect.go`;
const serve = (files: Record<string, string>) => async (url: string) => files[url] ?? null;

// ─── importAdvisories ───────────────────────────────────────────────────────

describe('importAdvisories', () => {
  let tmp: string;
  let corpus: string;
  let snapshot: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-ghsa-'));
    corpus = path.join(tmp, 'corpus');
    snapshot = path.join(tmp, 'snapshot');
    fs.mkdirSync(corpus);
    fs.mkdirSync(snapshot);
    fs.writeFileSync(path.join(corpus, 'manifest.json'), JSON.stringify({
      domains: { security: { categories: ['path-traversal', 'open-redirect', 'adversarial-negatives'], current_samples: 0 } },
      total_current_samples: 0,
    }, null, 2));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const write = (rows: AdvisoryFix[]) =>
    fs.writeFileSync(path.join(snapshot, 'advisories.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const run = (files: Record<string, string>, extra: Record<string, unknown> = {}) =>
    importAdvisories({ sourceDir: snapshot, corpusDir: corpus, cacheDir: path.join(tmp, 'cache'), fetchText: serve(files), overridesFile: null, ...extra });

  it('makes one sample per advisory, with an issue at the lines the fix replaced', async () => {
    write([pyRow()]);
    const report = await run({ [PY_URL]: PY_FILE });

    expect(report.rejected).toEqual([]);
    const [sample] = loadCorpusFromDirectory(corpus);
    expect(sample.id).toBe('security-path-traversal-401');
    expect(sample).toMatchObject({ domain: 'security', category: 'path-traversal', language: 'python' });
    expect(sample.files).toEqual([{ path: 'store/files.py', content: PY_FILE }]);
    expect(sample.ground_truth.issues).toEqual([{
      type: 'CWE-22',
      severity: 'high',
      location: { file: 'store/files.py', line_start: 6, line_end: 6 },
      description: `Vulnerability corrected upstream by https://github.com/acme/store/commit/${FIX}`,
      fix_available: true,
    }]);
    expect(sample.metadata).toEqual({
      source: `ghsa:GHSA-aaaa-bbbb-cccc@${PARENT_A.slice(0, 12)}`,
      sourcing_method: 'historical_bugfix',
      human_verified: false,
      verification_date: sample.metadata.verification_date,
      verified_by: ['upstream:github-advisory-database', 'importer:advisories-v1'],
      license: 'MIT',
      source_url: `https://github.com/acme/store/commit/${FIX}`,
      source_date: '2026-05-01',
    });

    // the fixed file is the pre-fix file with the whole patch applied, import included
    const fixed = sample.fix!.files[0].content.split('\n');
    expect(fixed[1]).toBe('import pathlib');
    expect(fixed[6]).toBe('    target = os.path.realpath(os.path.join(ROOT, name))');
    expect(sample.fix!.location).toEqual({ file: 'store/files.py', line_start: 7, line_end: 9 });
    expect(sample.fix!.summary).toBe('store: file read outside the root directory');
  });

  it('puts a fix that only adds a check on the statement the check went in front of', async () => {
    write([goRow()]);
    const report = await run({ [GO_URL]: GO_FILE });
    expect(report.rejected).toEqual([]);
    const [sample] = loadCorpusFromDirectory(corpus);
    expect(sample).toMatchObject({ id: 'security-open-redirect-401', language: 'go' });
    expect(sample.ground_truth.issues[0]).toMatchObject({ type: 'CWE-601', severity: 'medium', location: { line_start: 4, line_end: 4 } });
    expect(sample.fix!.location).toMatchObject({ line_start: 4, line_end: 6 });
  });

  it('writes a corpus that validates, and a second run writes nothing and needs no network', async () => {
    write([pyRow(), goRow()]);
    const first = await run({ [PY_URL]: PY_FILE, [GO_URL]: GO_FILE });
    expect(first.written).toBe(2);
    const manifest = JSON.parse(fs.readFileSync(path.join(corpus, 'manifest.json'), 'utf-8'));
    expect(manifest.domains.security.current_samples).toBe(2);
    expect(validateCorpus(loadCorpusFromDirectory(corpus), manifest.domains).errors).toEqual([]);

    const before = fs.readFileSync(path.join(corpus, 'security/path-traversal/security-path-traversal-401.json'), 'utf-8');
    const second = await run({});
    expect(second).toMatchObject({ written: 0, unchanged: 2 });
    expect(fs.readFileSync(path.join(corpus, 'security/path-traversal/security-path-traversal-401.json'), 'utf-8')).toBe(before);
  });

  const SOURCE_REASON = 'fix does not touch exactly one existing source file';
  const LINES_REASON = 'patch does not apply at the recorded lines of the fetched file';
  const TELL_REASON = 'file or path names an advisory, or has a giveaway word near the changed lines';
  it.each<[string, AdvisoryFix, string, string]>([
    ['a licence off the allow-list', pyRow({ license: 'AGPL-3.0' }), PY_FILE, 'licence is missing or not on the allow-list'],
    ['no licence', pyRow({ license: null }), PY_FILE, 'licence is missing or not on the allow-list'],
    ['a CWE without a category', pyRow({ cwes: ['CWE-400'] }), PY_FILE, 'CWE has no security category in the corpus, or the advisory names weaknesses of two kinds'],
    ['no severity', pyRow({ severity: null }), PY_FILE, 'advisory has no severity'],
    ['an abbreviated commit id', pyRow({ parent: 'abc1234' }), PY_FILE, 'repository or commit id malformed'],
    ['a changed build file', pyRow({ patch: PY_PATCH.replace(/CHANGELOG\.md/g, 'setup.py') }), PY_FILE, SOURCE_REASON],
    ['a changed file of another language', pyRow({ patch: PY_PATCH.replace(/store\/files\.py/g, 'store/files.rb') }), PY_FILE, SOURCE_REASON],
    ['a new source file', pyRow({ patch: PY_PATCH.replace('--- a/store/files.py', '--- /dev/null') }), PY_FILE, SOURCE_REASON],
    ['a binary change outside tests', pyRow({ files_without_patch: ['store/data.bin'] }), PY_FILE, SOURCE_REASON],
    ['a file that is not at that commit', pyRow(), '', 'file not found at the commit before the fix'],
    ['a file with carriage returns', pyRow(), PY_FILE.replace(/\n/g, '\r\n'), 'file has carriage returns'],
    ['a file that does not show the patch lines', pyRow(), PY_FILE.replace('ROOT, name', 'ROOT,  name'), LINES_REASON],
    ['a file shifted by one line', pyRow(), `# header\n${PY_FILE}`, LINES_REASON],
    ['a file longer than the limit', pyRow(), PY_FILE + 'pass\n'.repeat(800), 'file is longer than 800 lines'],
    ['a file with a very long line', pyRow(), PY_FILE + `X = "${'y'.repeat(401)}"\n`, 'file has a line longer than 400 characters (generated or minified)'],
    ['a file that names its CVE', pyRow(), PY_FILE + '# CVE-2026-11111\n', TELL_REASON],
    ['a file that names another advisory', pyRow(), PY_FILE + '# fixes GHSA-zzzz-zzzz-zzzz\n', TELL_REASON],
    ['a giveaway word next to the change', pyRow({ patch: PY_PATCH.replace(' def read(name):', ' def read(name):  # exploitable') }), PY_FILE.replace('def read(name):', 'def read(name):  # exploitable'), TELL_REASON],
    ['a path that names a CVE', pyRow({ patch: PY_PATCH.replace(/store\/files\.py/g, 'store/cve_2020_1234/CVE-2020-1234.py') }), PY_FILE, TELL_REASON],
  ])('rejects %s', async (_name, row, file, reason) => {
    write([row]);
    const url = PY_URL.replace('store/files.py', /\+\+\+ b\/(store\/\S+)/.exec(row.patch)![1]);
    const report = await run(file ? { [url]: file } : {});
    expect(report.rejected).toEqual([{ item: row.ghsa_id, reason }]);
    expect(report.written).toBe(0);
    expect(loadCorpusFromDirectory(corpus)).toEqual([]);
  });

  it('rejects more than three hunks, a wide hunk, a large addition, an import-only fix and a fix in more than three places', async () => {
    const many = Array.from({ length: 40 }, (_v, i) => `line${i + 1}`).join('\n') + '\n';
    const hunk = (n: number, minus: number, plus: number) =>
      [`@@ -${n},${minus} +${n},${plus} @@`, ...Array.from({ length: minus }, (_v, i) => `-line${n + i}`), ...Array.from({ length: plus }, (_v, i) => `+new${i}`)].join('\n');
    const patch = (...hunks: string[]) => ['--- a/store/files.py', '+++ b/store/files.py', ...hunks, ''].join('\n');
    const cases: Array<[string, string, string]> = [
      [patch(hunk(1, 1, 1), hunk(10, 1, 1), hunk(20, 1, 1), hunk(30, 1, 1)), many, 'fix is more than 3 hunks'],
      [patch(hunk(1, 16, 1)), many, 'a hunk is wider than 15 lines'],
      [patch(hunk(1, 1, 31)), many, 'a hunk adds more than 30 lines'],
      [patch('@@ -1,1 +1,2 @@', ' import os', '+import pathlib'), PY_FILE, 'no changed line is a place to point at'],
      [patch('@@ -1,7 +1,7 @@', '-line1', '+a', ' line2', '-line3', '+b', ' line4', '-line5', '+c', ' line6', '-line7', '+d'), many, 'fix changes more than 3 places'],
    ];
    for (const [p, file, reason] of cases) {
      write([pyRow({ patch: p })]);
      fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
      expect((await run({ [PY_URL]: file })).rejected.map((r) => r.reason)).toEqual([reason]);
    }
    // three hunks of fifteen lines are still taken
    write([pyRow({ patch: patch(hunk(1, 15, 1), hunk(20, 1, 1), hunk(30, 1, 30)) })]);
    fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
    const report = await run({ [PY_URL]: many });
    expect(report.rejected).toEqual([]);
    expect(loadCorpusFromDirectory(corpus)[0].ground_truth.issues.map((i) => [i.location.line_start, i.location.line_end])).toEqual([[1, 15], [20, 20], [30, 30]]);
  });

  it('keeps the newest advisories within the per-project and per-language limits', async () => {
    const rows = ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01'].map((published, i) =>
      pyRow({ ghsa_id: `GHSA-aaaa-bbbb-000${i}`, published, fix_commit: String(i).repeat(40), repo: i === 3 ? 'other/store' : 'acme/store' }));
    write(rows);
    const files = { [PY_URL]: PY_FILE, [PY_URL.replace('acme/store', 'other/store')]: PY_FILE };

    const perRepo = await run(files, { maxPerRepo: 2 });
    expect(perRepo.rejected).toEqual([{ item: 'GHSA-aaaa-bbbb-0000', reason: 'project already has 2 samples' }]);
    fs.rmSync(path.join(corpus, 'security'), { recursive: true });

    const perCategory = await run(files, { maxPerCategory: 3 });
    expect(perCategory.rejected).toEqual([{ item: 'GHSA-aaaa-bbbb-0000', reason: 'category already has 3 samples' }]);
    fs.rmSync(path.join(corpus, 'security'), { recursive: true });

    const perLanguage = await run(files, { maxPerLanguage: 2 });
    expect(perLanguage.rejected.map((r) => r.item)).toEqual(['GHSA-aaaa-bbbb-0001', 'GHSA-aaaa-bbbb-0000']);
    expect(perLanguage.rejected[0].reason).toBe('language already has 2 samples');
    // ids follow the advisory id, not the date
    expect(loadCorpusFromDirectory(corpus).map((s) => [s.id, s.metadata.source_date]).sort()).toEqual([
      ['security-path-traversal-401', '2026-03-01'],
      ['security-path-traversal-402', '2026-04-01'],
    ]);
  });

  it('takes a fix commit once when two advisories point at it', async () => {
    write([pyRow(), pyRow({ ghsa_id: 'GHSA-aaaa-bbbb-dddd', published: '2026-04-01' })]);
    const report = await run({ [PY_URL]: PY_FILE });
    expect(report.written).toBe(1);
    expect(report.rejected).toEqual([{ item: 'GHSA-aaaa-bbbb-dddd', reason: 'same fix commit already taken for another advisory' }]);
  });

  const overridesIn = (entries: Record<string, Partial<AdvisoryOverride>>): string => {
    const file = path.join(tmp, 'overrides.json');
    const full = Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, { reason: 'because', reviewed: 'language-model, 2026-12-26', ...v }]));
    fs.writeFileSync(file, JSON.stringify(full));
    return file;
  };

  it('applies a review: the sample keeps its id, its label is moved, and the review is recorded', async () => {
    write([pyRow(), goRow()]);
    const overridesFile = overridesIn({
      'GHSA-aaaa-bbbb-cccc': { id: 'security-path-traversal-407', move: [{ from: [6, 6], to: [7, 7] }], add_issues: [[8, 8]] },
    });
    const report = await run({ [PY_URL]: PY_FILE, [GO_URL]: GO_FILE }, { overridesFile });
    expect(report.rejected).toEqual([]);
    const [redirect, traversal] = loadCorpusFromDirectory(corpus).sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(traversal.id).toBe('security-path-traversal-407');
    expect(traversal.ground_truth.issues.map((i) => [i.location.line_start, i.location.line_end])).toEqual([[7, 7], [8, 8]]);
    expect(traversal.metadata.verified_by).toEqual(['upstream:github-advisory-database', 'importer:advisories-v1', 'review:language-model']);
    expect(traversal.metadata.human_verified).toBe(false);
    // the advisory nobody reviewed is untouched
    expect(redirect.id).toBe('security-open-redirect-401');
    expect(redirect.metadata.verified_by).toEqual(['upstream:github-advisory-database', 'importer:advisories-v1']);
  });

  it('leaves out an advisory a review dropped, deletes its file, and never reuses its id', async () => {
    write([pyRow(), pyRow({ ghsa_id: 'GHSA-aaaa-bbbb-dddd', repo: 'other/store', published: '2026-04-01' })]);
    const files = { [PY_URL]: PY_FILE, [PY_URL.replace('acme/store', 'other/store')]: PY_FILE };
    await run(files);
    expect(loadCorpusFromDirectory(corpus).map((s) => s.id).sort()).toEqual(['security-path-traversal-401', 'security-path-traversal-402']);

    const overridesFile = overridesIn({ 'GHSA-aaaa-bbbb-cccc': { id: 'security-path-traversal-401', drop: true } });
    const report = await run(files, { overridesFile });
    expect(report.rejected).toEqual([{ item: 'GHSA-aaaa-bbbb-cccc', reason: 'left out after a review of its label' }]);
    // the other advisory was not reviewed: it is numbered after every id a review used
    expect(loadCorpusFromDirectory(corpus).map((s) => [s.id, s.metadata.source.slice(5, 24)])).toEqual([['security-path-traversal-402', 'GHSA-aaaa-bbbb-dddd']]);
    expect((await run(files, { overridesFile })).written).toBe(0);
  });

  it('fails loudly when a review names a label the rules no longer give, or lacks a reason', async () => {
    write([pyRow()]);
    const stale = overridesIn({ 'GHSA-aaaa-bbbb-cccc': { id: 'security-path-traversal-401', drop_issues: [[2, 3]] } });
    await expect(run({ [PY_URL]: PY_FILE }, { overridesFile: stale })).rejects.toThrow(/names a label at 2-3 that the rules do not give/);
    const bare = overridesIn({ 'GHSA-aaaa-bbbb-cccc': { id: 'security-path-traversal-401', reason: '' } });
    await expect(run({ [PY_URL]: PY_FILE }, { overridesFile: bare })).rejects.toThrow(/needs an id, a reason and a reviewer/);
  });

  it('rejects an advisory when a review leaves it no label', async () => {
    write([pyRow()]);
    const overridesFile = overridesIn({ 'GHSA-aaaa-bbbb-cccc': { id: 'security-path-traversal-401', drop_issues: [[6, 6]] } });
    expect((await run({ [PY_URL]: PY_FILE }, { overridesFile })).rejected.map((r) => r.reason)).toEqual(['no changed line is a place to point at']);
  });

  it('runs from the command line, reading fetched files from the cache directory', async () => {
    write([pyRow()]);
    const cache = path.join(tmp, 'cache');
    fs.mkdirSync(cache);
    fs.writeFileSync(path.join(cache, `${shortHash(PY_URL, 24)}.txt`), PY_FILE);
    const args = { command: 'import-advisories', source: snapshot, corpus, cache, format: 'text' };
    const output = await importCommand(args as Parameters<typeof importCommand>[0]);
    expect(output).toContain('Import: advisories');
    expect(output).toContain('Written: 1   Unchanged: 0   Rejected: 0');
    await expect(importCommand({ ...args, source: path.join(tmp, 'nope') } as Parameters<typeof importCommand>[0])).rejects.toThrow(/Snapshot directory does not exist/);
  });
});

