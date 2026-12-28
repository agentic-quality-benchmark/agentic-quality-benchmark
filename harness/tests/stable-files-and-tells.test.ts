import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { gitBlobId, importStableFiles, isAdvisoryPath, isSecurityPath } from '../src/importers/stable-files.js';
import type { StableFile } from '../src/importers/stable-files.js';
import { commentLines, findVerdictWords, pathWords, verdictWordWarnings } from '../src/corpus/tells.js';
import { loadCorpusFromDirectory, loadManifest } from '../src/corpus/loader.js';
import { validateCorpus, validateSample } from '../src/corpus/validator.js';
import { MIN_ADVERSARIAL_RATIO } from '../src/corpus/rules.js';
import { SampleMetadataSchema } from '../src/schemas.js';
import type { CorpusSample } from '../src/types.js';

const CORPUS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../corpus/v0.1');

// ─── Verdict words ──────────────────────────────────────────────────────────

describe('verdict words', () => {
  it('splits a path into words at separators and camelCase', () => {
    expect(pathWords('src/utils/ThreadSafeCounter.java')).toEqual(['src', 'utils', 'thread', 'safe', 'counter', 'java']);
  });

  it('flags a file name that states a verdict, as a whole word only', () => {
    expect(findVerdictWords([{ path: 'src/safe-math.ts', content: '' }])).toEqual([{ file: 'src/safe-math.ts', line: 0, word: 'safe' }]);
    expect(findVerdictWords([{ path: 'src/safety/unsafely.ts', content: '' }])).toEqual([]);
    expect(findVerdictWords([{ path: 'src/goods/badge.ts', content: '' }])).toEqual([]);
  });

  it('flags a reassuring comment and a comment that announces a defect', () => {
    const content = ['const a = 1; // thread-safe by design', 'const b = 2;', '// FIXME: wrong for empty input'].join('\n');
    const hits = findVerdictWords([{ path: 'a.ts', content }]);
    expect(hits.map((h) => [h.line, h.word])).toEqual([[1, 'thread-safe'], [3, 'fixme']]);
  });

  it('reads code, strings in code and URLs as code, not as comments', () => {
    const content = ['const unsafe = load("https://example.org/safe");', 'function preventDefault() { return avoid; }'].join('\n');
    expect(findVerdictWords([{ path: 'a.ts', content }])).toEqual([]);
  });

  it('follows block comments, docstrings and markup comments across lines', () => {
    expect([...commentLines('a.java', '/**\n * Proven to end.\n */\nint x;').keys()]).toEqual([1, 2]);
    expect([...commentLines('a.py', 'def f():\n    """Avoids overflow.\n    More."""\n    return 1  # ok').keys()]).toEqual([2, 3, 4]);
    expect([...commentLines('a.html', '<p>x</p>\n<!-- secure -->').keys()]).toEqual([2]);
    expect(findVerdictWords([{ path: 'a.py', content: 'def f():\n    """Avoids overflow."""\n    return 1' }])).toHaveLength(1);
  });

  it('does not treat # in a C-like file or // in Python as a comment', () => {
    expect(commentLines('a.ts', 'const c = "#bug";').size).toBe(0);
    expect(commentLines('a.py', 'x = 7 // 2').size).toBe(0);
  });

  it('checks samples written for AQB and leaves imported code alone', () => {
    const files = [{ path: 'src/a.ts', content: '// avoids the race\nexport const a = 1;\n' }];
    const synthetic = { id: 's-1', files, metadata: { source: 'synthetic' } };
    const imported = { id: 's-2', files, metadata: { source: 'swe-rebench-v2:x@1' } };
    expect(verdictWordWarnings(synthetic)).toEqual([
      { sample_id: 's-1', field: 'verdict_word', message: 'Comment at src/a.ts:1 states a verdict ("avoids")' },
    ]);
    expect(verdictWordWarnings(imported)).toEqual([]);
  });

  it('is reported by validateSample as a warning, not an error', () => {
    const sample = {
      id: 'defects-null-deref-900', domain: 'defects', category: 'null-deref', language: 'typescript', difficulty: 2,
      files: [{ path: 'src/safe.ts', content: 'export const a = 1;\n' }],
      ground_truth: { issues: [{ type: 'null-deref', severity: 'low', location: { file: 'src/safe.ts', line_start: 1, line_end: 1 }, description: 'x', fix_available: true }], false_positives: [] },
      metadata: { source: 'synthetic', sourcing_method: 'synthetic', human_verified: false, verification_date: '2026-12-25', verified_by: ['a', 'b'] },
    };
    const result = validateSample(sample);
    expect(result.errors).toEqual([]);
    expect(result.warnings.map((w) => w.field)).toEqual(['verdict_word']);
  });
});

// ─── The committed corpus ───────────────────────────────────────────────────

describe('corpus v0.1', () => {
  const samples = loadCorpusFromDirectory(CORPUS_ROOT);
  const result = validateCorpus(samples, loadManifest(CORPUS_ROOT));

  it('is valid and has no warning left', () => {
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('holds at least 20% clean samples in every domain', () => {
    for (const [domain, ratio] of Object.entries(result.stats.adversarial_negative_ratio)) {
      expect(ratio, domain).toBeGreaterThanOrEqual(MIN_ADVERSARIAL_RATIO);
    }
  });

  it('holds clean files beside the published security fixes, unchanged for two years before and up to the fetch', () => {
    const security = samples.filter((s) => s.domain === 'security');
    const repoOf = (s: CorpusSample): string => /github\.com\/([^/]+\/[^/]+)\//.exec(s.metadata.source_url ?? '')?.[1] ?? '';
    const fixes = security.filter((s) => s.metadata.source.startsWith('ghsa:'));
    const beside = security.filter((s) => s.metadata.source.startsWith('stable-file:') && s.metadata.unchanged_since);
    const count = (list: CorpusSample[], language: string): number => list.filter((s) => s.language === language).length;
    expect(beside.length).toBe(15);
    expect(['typescript', 'java', 'go', 'python', 'javascript', 'rust'].map((l) => count(beside, l))).toEqual([4, 5, 6, 0, 0, 0]);
    const fixPaths = new Set(fixes.flatMap((s) => s.files.map((f) => `${repoOf(s)}:${f.path}`)));
    const perRepo = new Map<string, number>();
    for (const s of beside) {
      expect(fixes.some((f) => repoOf(f) === repoOf(s) && f.language === s.language), s.id).toBe(true);
      expect(fixPaths.has(`${repoOf(s)}:${s.files[0].path}`), s.id).toBe(false);
      expect(count(beside, s.language), s.language).toBeLessThanOrEqual(count(fixes, s.language));
      perRepo.set(repoOf(s), (perRepo.get(repoOf(s)) ?? 0) + 1);
      const days = (Date.parse(s.metadata.source_date as string) - Date.parse(s.metadata.unchanged_since as string)) / 86_400_000;
      expect(days, s.id).toBeGreaterThanOrEqual(730);
      expect((s.metadata.unchanged_until as string) >= (s.metadata.source_date as string), s.id).toBe(true);
      expect(isAdvisoryPath(s.files[0].path), s.id).toBe(true);
    }
    expect(Math.max(...perRepo.values())).toBeLessThanOrEqual(3);
  });

  it('holds more than 20 samples in every domain', () => {
    const counts = new Map<string, number>();
    for (const s of samples) counts.set(s.domain, (counts.get(s.domain) ?? 0) + 1);
    for (const [domain, count] of counts) {
      expect(count, domain).toBeGreaterThan(20);
    }
  });

  it('has a sample in every category of the manifest', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(CORPUS_ROOT, 'manifest.json'), 'utf-8')) as {
      domains: Record<string, { categories: string[] }>;
    };
    const present = new Set(samples.map((s) => `${s.domain}/${s.category}`));
    const missing = Object.entries(manifest.domains)
      .flatMap(([domain, entry]) => entry.categories.map((c) => `${domain}/${c}`))
      .filter((key) => !present.has(key));
    expect(missing).toEqual([]);
  });

  it('has clean real code beside the real bugs, in each of their languages', () => {
    const real = samples.filter((s) => s.domain === 'defects' && /^(stable-file|swe-|bugsinpy)/.test(s.metadata.source));
    for (const language of ['rust', 'typescript', 'python']) {
      const mine = real.filter((s) => s.language === language);
      const clean = mine.filter((s) => s.ground_truth.issues.length === 0);
      expect(clean.length, language).toBeGreaterThan(0);
      expect(clean.length / mine.length, language).toBeGreaterThan(0.1);
    }
  });

  it('holds at least 30 clean real Python files, no project giving more than 10 or more than its bugs', () => {
    const python = samples.filter((s) => s.domain === 'defects' && s.language === 'python');
    const repoOf = (s: CorpusSample): string => /github\.com\/([^/]+\/[^/]+)\//.exec(s.metadata.source_url ?? '')?.[1] ?? '';
    const tally = (list: CorpusSample[]): Map<string, number> => {
      const counts = new Map<string, number>();
      for (const s of list) counts.set(repoOf(s), (counts.get(repoOf(s)) ?? 0) + 1);
      return counts;
    };
    const clean = python.filter((s) => s.metadata.source.startsWith('stable-file:'));
    const bugs = tally(python.filter((s) => s.metadata.source.startsWith('bugsinpy')));
    expect(clean.length).toBe(35);
    for (const [repo, count] of tally(clean)) {
      expect(bugs.get(repo) ?? 0, repo).toBeGreaterThan(0);
      expect(count, repo).toBeLessThanOrEqual(Math.min(10, Math.max(4, bugs.get(repo) ?? 0)));
    }
    for (const s of clean) {
      const days = (Date.parse(s.metadata.unchanged_until as string) - Date.parse(s.metadata.source_date as string)) / 86_400_000;
      expect(days, s.id).toBeGreaterThanOrEqual(730);
    }
  });

  it('keeps every issue inside the file it points at', () => {
    const outside: string[] = [];
    for (const s of samples) {
      for (const issue of s.ground_truth.issues) {
        const file = s.files.find((f) => f.path === issue.location.file);
        if (!file || issue.location.line_end > file.content.split('\n').length) outside.push(s.id);
      }
    }
    expect(outside).toEqual([]);
  });
});

// ─── Importer ───────────────────────────────────────────────────────────────

function sourceFile(name: string, lines = 60): string {
  return Array.from({ length: lines }, (_, i) => `export const ${name}${i} = ${i};`).join('\n') + '\n';
}

describe('importStableFiles', () => {
  let dir: string;
  let corpus: string;
  let source: string;
  const contents = new Map<string, string>();

  const row = (repo: string, filePath: string, extra: Partial<StableFile> = {}): StableFile => {
    const content = sourceFile(filePath.replace(/\W/g, '_'));
    const full: StableFile = {
      repo, language: 'typescript', license: 'MIT', path: filePath, blob: gitBlobId(content), bytes: content.length,
      base_commit: 'a'.repeat(40), base_date: '2022-01-10', until_commit: 'b'.repeat(40), until_date: '2024-02-01', ...extra,
    };
    contents.set(`https://raw.githubusercontent.com/${repo}/${full.base_commit}/${filePath}`, content);
    return full;
  };
  const write = (rows: StableFile[]): void => {
    fs.writeFileSync(path.join(source, 'stable-files.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };
  const run = (quota = { defects: { typescript: 10 }, security: { typescript: 10 } }) =>
    importStableFiles({ sourceDir: source, corpusDir: corpus, cacheDir: path.join(dir, 'cache'), quota, fetchText: async (url) => contents.get(url) ?? null });
  const read = (domain: string): CorpusSample[] => {
    const folder = path.join(corpus, domain, 'adversarial-negatives');
    if (!fs.existsSync(folder)) return [];
    return fs.readdirSync(folder).sort().map((f) => JSON.parse(fs.readFileSync(path.join(folder, f), 'utf-8')) as CorpusSample);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-stable-'));
    corpus = path.join(dir, 'corpus');
    source = path.join(dir, 'snapshot');
    fs.mkdirSync(corpus);
    fs.mkdirSync(source);
    contents.clear();
    fs.writeFileSync(path.join(corpus, 'manifest.json'), JSON.stringify({
      domains: {
        defects: { categories: ['adversarial-negatives'], current_samples: 0 },
        security: { categories: ['adversarial-negatives'], current_samples: 0 },
      },
      total_current_samples: 0,
    }));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('computes the id git gives a blob', () => {
    expect(gitBlobId('hello\n')).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
  });

  it('tells a security-relevant path by whole words', () => {
    expect(isSecurityPath('src/auth/tokenStore.ts')).toBe(true);
    expect(isSecurityPath('src/PasswordField.tsx')).toBe(true);
    expect(isSecurityPath('src/author/tokenizer.ts')).toBe(false);
    expect(isAdvisoryPath('pkg/tls/CertStore.go')).toBe(true);
    expect(isAdvisoryPath('src/author/tokenizer.ts')).toBe(false);
    expect(isSecurityPath('pkg/tls/generate.go')).toBe(false);
  });

  it('writes a clean sample with the evidence in its metadata', async () => {
    write([row('acme/lib', 'src/format.ts')]);
    const report = await run();
    expect(report.written).toBe(1);
    const [sample] = read('defects');
    expect(sample.id).toBe('defects-adversarial-negatives-201');
    expect(sample.ground_truth).toEqual({ issues: [], false_positives: [] });
    expect(sample.files[0].path).toBe('src/format.ts');
    expect(sample.metadata).toMatchObject({
      source: 'stable-file:acme/lib:src/format.ts@aaaaaaaaaaaa',
      sourcing_method: 'adversarial_negative',
      human_verified: false,
      license: 'MIT',
      source_date: '2022-01-10',
      unchanged_until: '2024-02-01',
    });
    expect(validateSample(sample as unknown as Record<string, unknown>).errors).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(corpus, 'manifest.json'), 'utf-8')).total_current_samples).toBe(1);
  });

  it('sends security-relevant paths to the security domain until its quota is full', async () => {
    write([row('acme/a', 'src/auth/session.ts'), row('acme/b', 'src/crypto/hash.ts'), row('acme/c', 'src/list.ts')]);
    await run({ defects: { typescript: 10 }, security: { typescript: 1 } });
    expect(read('security').map((s) => s.files[0].path)).toEqual(['src/auth/session.ts']);
    expect(read('defects').map((s) => s.files[0].path).sort()).toEqual(['src/crypto/hash.ts', 'src/list.ts']);
  });

  it('takes one file per project in each round and stops at the per-project limit', async () => {
    write([
      row('acme/a', 'src/a1.ts'), row('acme/a', 'src/a2.ts'), row('acme/a', 'src/a3.ts'), row('acme/a', 'src/a4.ts'), row('acme/a', 'src/a5.ts'),
      row('acme/b', 'src/b1.ts'),
    ]);
    await run({ defects: { typescript: 3 }, security: {} });
    expect(read('defects').map((s) => s.files[0].path).sort()).toEqual(['src/a1.ts', 'src/a2.ts', 'src/b1.ts']);

    fs.rmSync(path.join(corpus, 'defects'), { recursive: true });
    await run({ defects: { typescript: 10 }, security: {} });
    expect(read('defects').map((s) => s.files[0].path).sort()).toEqual(['src/a1.ts', 'src/a2.ts', 'src/a3.ts', 'src/a4.ts', 'src/b1.ts']);
  });

  it('lets a domain and language have its own per-project limit, bounded by the project\'s flawed samples', async () => {
    const flawed = (id: string, repo: string): void => {
      const folder = path.join(corpus, 'defects', 'null-deref');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, `${id}.json`), JSON.stringify({
        id, domain: 'defects', category: 'null-deref', language: 'typescript', difficulty: 2,
        files: [{ path: 'src/x.ts', content: 'x\n' }],
        ground_truth: { issues: [{ type: 'null-deref' }], false_positives: [] },
        metadata: { source: `swe-x:${id}`, source_url: `https://github.com/${repo}/blob/abc/src/x.ts` },
      }));
    };
    for (let i = 0; i < 6; i++) flawed(`defects-null-deref-90${i}`, 'acme/a');
    const names = (repo: string, n: number): StableFile[] => Array.from({ length: n }, (_, i) => row(repo, `src/${repo.slice(-1)}${i}.ts`));
    write([...names('acme/a', 9), ...names('acme/b', 9)]);
    const options = { sourceDir: source, corpusDir: corpus, cacheDir: path.join(dir, 'cache'), fetchText: async (url: string) => contents.get(url) ?? null };
    await importStableFiles({ ...options, quota: { defects: { typescript: 50 }, security: {} }, maxPerRepo: { defects: { typescript: 8 } } });
    const perRepo = (repo: string): number => read('defects').filter((s) => s.metadata.source.includes(`:${repo}:`)).length;
    // acme/a has 6 flawed samples, acme/b none: 6 and the base limit of 4.
    expect([perRepo('acme/a'), perRepo('acme/b')]).toEqual([6, 4]);
  });

  it('keeps the id of a sample already in the corpus and numbers new ones after the highest', async () => {
    write([row('acme/m', 'src/m.ts'), row('acme/z', 'src/z.ts')]);
    await run();
    const before = read('defects').map((s) => [s.id, s.files[0].path]);
    expect(before).toEqual([['defects-adversarial-negatives-201', 'src/m.ts'], ['defects-adversarial-negatives-202', 'src/z.ts']]);
    // A hand-written sample holds the next number; a project that sorts first arrives later.
    const folder = path.join(corpus, 'defects', 'adversarial-negatives');
    const other = { ...read('defects')[0], id: 'defects-adversarial-negatives-203', metadata: { ...read('defects')[0].metadata, source: 'synthetic' } };
    fs.writeFileSync(path.join(folder, `${other.id}.json`), JSON.stringify(other));
    write([row('acme/a', 'src/a.ts'), row('acme/m', 'src/a-first.ts'), row('acme/m', 'src/m.ts'), row('acme/z', 'src/z.ts')]);
    const report = await run({ defects: { typescript: 3 }, security: {} });
    expect(report.written).toBe(1);
    expect(report.unchanged).toBe(2);
    const after = read('defects').filter((s) => s.metadata.source !== 'synthetic').map((s) => [s.id, s.files[0].path]);
    expect(after).toEqual([...before, ['defects-adversarial-negatives-204', 'src/a.ts']]);
  });

  it('takes a file listed beside a security fix into the security domain, with the span it was checked over', async () => {
    const beside = (repo: string, filePath: string, extra: Partial<StableFile> = {}): StableFile => row(repo, filePath, {
      language: 'go', domain: 'security', since_commit: 'c'.repeat(40), since_date: '2020-01-05', base_date: '2022-01-10', until_date: '2024-02-01', ...extra,
    });
    write([
      beside('acme/g', 'internal/auth/verify.go'),
      beside('acme/g', 'internal/session/store.go'), beside('acme/g', 'pkg/crypto/a.go'), beside('acme/g', 'pkg/crypto/b.go'),
      beside('acme/n', 'internal/render/list.go'),
      beside('acme/y', 'internal/auth/young.go', { since_date: '2021-06-01' }),
      beside('acme/h', 'internal/auth/gone.go', { until_date: '2021-12-31' }),
    ]);
    const options = { sourceDir: source, corpusDir: corpus, cacheDir: path.join(dir, 'cache'), fetchText: async (url: string) => contents.get(url) ?? null };
    // Without the fix itself in the corpus, nothing beside it is taken
    const alone = await importStableFiles({ ...options, quota: { defects: {}, security: {} }, advisoryQuota: { go: 10 } });
    expect(alone.written).toBe(0);
    const fix = (repo: string, n: number): void => {
      const folder = path.join(corpus, 'security', 'xss');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, `security-xss-40${n}.json`), JSON.stringify({
        id: `security-xss-40${n}`, domain: 'security', category: 'xss', language: 'go', difficulty: 3,
        files: [{ path: 'web/render.go', content: 'package web\n' }],
        ground_truth: { issues: [{ type: 'CWE-79', severity: 'high', location: { file: 'web/render.go', line_start: 1, line_end: 1 }, description: 'd', fix_available: true }], false_positives: [] },
        metadata: { source: `ghsa:GHSA-${n}@abc`, source_url: `https://github.com/${repo}/commit/abc` },
      }));
    };
    ['acme/g', 'acme/g', 'acme/g', 'acme/n', 'acme/y', 'acme/h'].forEach((repo, n) => fix(repo, n + 1));
    const report = await importStableFiles({ ...options, quota: { defects: {}, security: {} }, advisoryQuota: { go: 10 } });
    // Three per project; a path that names no security concern and a span under two years are dropped.
    expect(read('security').map((s) => [s.id, s.language, s.files[0].path])).toEqual([
      ['security-adversarial-negatives-201', 'go', 'internal/auth/verify.go'],
      ['security-adversarial-negatives-202', 'go', 'internal/session/store.go'],
      ['security-adversarial-negatives-203', 'go', 'pkg/crypto/a.go'],
    ]);
    expect(read('defects')).toEqual([]);
    expect(read('security')[0].metadata).toMatchObject({ source_date: '2022-01-10', unchanged_since: '2020-01-05', unchanged_until: '2024-02-01' });
    expect(validateSample(read('security')[0] as unknown as Record<string, unknown>).errors).toEqual([]);
    expect(report.rejected.map((r) => r.reason).sort()).toEqual(['path names no security concern', 'unchanged for too short a time', 'unchanged for too short a time']);
    const again = await importStableFiles({ ...options, quota: { defects: {}, security: {} }, advisoryQuota: { go: 10 } });
    expect([again.written, again.unchanged]).toEqual([0, 3]);
  });

  it('accepts unchanged_since in the sample schema only as a date', () => {
    const metadata = { source: 'stable-file:x', sourcing_method: 'adversarial_negative', human_verified: false, verification_date: '2026-12-23', verified_by: ['a', 'b'] };
    expect(SampleMetadataSchema.safeParse({ ...metadata, unchanged_since: '2020-01-05' }).success).toBe(true);
    expect(SampleMetadataSchema.safeParse({ ...metadata, unchanged_since: 'long ago' }).success).toBe(false);
  });

  it('rejects a file that is not the recorded blob, too short, generated, unlicensed or unchanged too briefly', async () => {
    const tampered = row('acme/t', 'src/t.ts');
    contents.set(`https://raw.githubusercontent.com/acme/t/${tampered.base_commit}/src/t.ts`, sourceFile('other'));
    const short = row('acme/s', 'src/s.ts');
    const shortText = sourceFile('s', 5);
    contents.set(`https://raw.githubusercontent.com/acme/s/${short.base_commit}/src/s.ts`, shortText);
    short.blob = gitBlobId(shortText);
    const generated = row('acme/g', 'src/g.ts');
    const generatedText = `// Code generated by tool. DO NOT EDIT.\n${sourceFile('g')}`;
    contents.set(`https://raw.githubusercontent.com/acme/g/${generated.base_commit}/src/g.ts`, generatedText);
    generated.blob = gitBlobId(generatedText);
    write([
      tampered, short, generated,
      row('acme/l', 'src/l.ts', { license: 'GPL-3.0' }),
      row('acme/y', 'src/y.ts', { until_date: '2023-06-01' }),
      { ...row('acme/m', 'src/m.ts'), path: 'src/missing.ts' },
    ]);
    const report = await run();
    expect(report.written).toBe(0);
    expect(report.rejected.map((r) => r.reason).sort()).toEqual([
      'fetched file is not the blob the snapshot records',
      'file is generated',
      'file is too short',
      'file not found at the recorded commit',
      'licence does not allow redistribution',
      'unchanged for too short a time',
    ]);
  });

  it('writes nothing new when run again', async () => {
    write([row('acme/a', 'src/a.ts'), row('acme/b', 'src/auth.ts')]);
    await run();
    const again = await run();
    expect(again.written).toBe(0);
    expect(again.unchanged).toBe(2);
  });
});
