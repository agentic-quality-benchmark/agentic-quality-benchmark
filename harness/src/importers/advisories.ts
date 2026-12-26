/**
 * Importer for real vulnerable code: files from open-source projects as they
 * were just before a published security fix.
 *
 * The source is the GitHub Advisory Database. A reviewed advisory names a
 * weakness class (CWE), the package's repository and, often, the commit that
 * fixed it. This importer keeps only the advisories where that gives an
 * unambiguous answer to "where was the weakness?":
 *
 *   - the CWE maps to a security category the corpus already has;
 *   - the fix changes exactly one existing source file, and nothing else but
 *     tests, documentation, changelogs and lock files;
 *   - the fix is at most three hunks, each narrow enough to point at;
 *   - the file is of moderate size and is fetched at the commit before the
 *     fix, and every line the patch shows is at the line the patch gives;
 *   - nothing in the file or its path names the advisory.
 *
 * One sample per advisory: the file before the fix, with one ground truth
 * issue per hunk at the lines the fix changed. Where a hunk only adds lines,
 * the issue is at the two lines the addition went between.
 *
 * The input is a snapshot written by `corpus/tools/fetch_advisories.py`. It
 * holds advisory metadata and patches; the code is fetched from each
 * project's own repository and stays under that project's licence.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { CorpusSample, Difficulty, GroundTruthIssue, Language, Severity } from '../types.js';
import { parsePatch } from './bugsinpy.js';
import type { PatchFile, PatchHunk } from './bugsinpy.js';
import { applyFilePatch } from './patch-apply.js';
import { PERMISSIVE_LICENSES, rustTestModule } from './swe-tasks.js';
import { IMPORT_DATE, newReport, recordSample, shortHash, updateManifest, writeSample } from './common.js';
import type { ImportReport } from './common.js';

/** One row of the snapshot: an advisory and its fix commit. */
export interface AdvisoryFix {
  ghsa_id: string;
  cve_id: string | null;
  /** The advisory's one-line summary */
  summary: string;
  severity: string | null;
  /** Date the advisory was published, YYYY-MM-DD */
  published: string;
  /** e.g. ["CWE-79"] */
  cwes: string[];
  ecosystem: string;
  repo: string;
  fix_commit: string;
  /** The commit before the fix */
  parent: string;
  commit_date: string;
  /** SPDX id of the repository's licence, or null when none is known */
  license: string | null;
  /** Files the fix changed for which the API gave no patch (binary or too large) */
  files_without_patch: string[];
  patch: string;
}

// ─── Which weakness classes are taken ───────────────────────────────────────

/**
 * CWE id → the corpus category it belongs to and the `type` its ground truth
 * carries. Narrower ids are filed under the id the category already uses, as
 * the Juliet importer does (CWE-36 → CWE-22). A CWE that is not here has no
 * category in corpus v0.1, and its advisories are rejected.
 */
export const CWE_CATEGORY: Readonly<Record<string, { category: string; type: string }>> = {
  'CWE-22': { category: 'path-traversal', type: 'CWE-22' },
  'CWE-23': { category: 'path-traversal', type: 'CWE-22' },
  'CWE-36': { category: 'path-traversal', type: 'CWE-22' },
  'CWE-77': { category: 'command-injection', type: 'CWE-78' },
  'CWE-78': { category: 'command-injection', type: 'CWE-78' },
  'CWE-79': { category: 'xss', type: 'CWE-79' },
  'CWE-80': { category: 'xss', type: 'CWE-79' },
  'CWE-89': { category: 'sql-injection', type: 'CWE-89' },
  'CWE-90': { category: 'ldap-injection', type: 'CWE-90' },
  'CWE-113': { category: 'http-response-splitting', type: 'CWE-113' },
  'CWE-134': { category: 'format-string', type: 'CWE-134' },
  'CWE-259': { category: 'hardcoded-secrets', type: 'CWE-798' },
  'CWE-321': { category: 'hardcoded-secrets', type: 'CWE-798' },
  'CWE-327': { category: 'crypto-weakness', type: 'CWE-327' },
  'CWE-328': { category: 'crypto-weakness', type: 'CWE-328' },
  'CWE-330': { category: 'crypto-weakness', type: 'CWE-330' },
  'CWE-338': { category: 'crypto-weakness', type: 'CWE-338' },
  'CWE-470': { category: 'unsafe-reflection', type: 'CWE-470' },
  'CWE-601': { category: 'open-redirect', type: 'CWE-601' },
  'CWE-643': { category: 'xpath-injection', type: 'CWE-643' },
  'CWE-798': { category: 'hardcoded-secrets', type: 'CWE-798' },
  'CWE-918': { category: 'ssrf', type: 'CWE-918' },
};

/**
 * The category of an advisory, or null. An advisory that names weaknesses of
 * two different categories is not taken: the importer cannot tell which of
 * them the changed lines are. Nor is one that also names a race or a memory
 * error: there the injection or traversal label is most likely a slip.
 */
const OTHER_FAMILY = new Set(['CWE-119', 'CWE-120', 'CWE-125', 'CWE-190', 'CWE-362', 'CWE-366', 'CWE-415', 'CWE-416', 'CWE-476', 'CWE-787']);
export function categoryOf(cwes: string[]): { category: string; type: string } | null {
  if (cwes.some((c) => OTHER_FAMILY.has(c))) return null;
  const mapped = cwes.map((c) => CWE_CATEGORY[c]).filter((m): m is { category: string; type: string } => Boolean(m));
  if (mapped.length === 0 || mapped.some((m) => m.category !== mapped[0].category)) return null;
  return mapped[0];
}

const SEVERITY: Record<string, Severity> = { low: 'low', medium: 'medium', moderate: 'medium', high: 'high', critical: 'critical' };

// ─── Which changed files count ──────────────────────────────────────────────

const LANGUAGE_BY_EXTENSION: Array<[RegExp, Language]> = [
  [/\.tsx?$/, 'typescript'],
  [/\.(js|jsx|mjs|cjs)$/, 'javascript'],
  [/\.py$/, 'python'],
  [/\.go$/, 'go'],
  [/\.java$/, 'java'],
  [/\.rs$/, 'rust'],
];

/** The language of a source file, or null when the importer does not take it. */
export function languageOf(p: string): Language | null {
  if (p.endsWith('.d.ts') || /\.min\.[cm]?js$/.test(p)) return null;
  for (const [pattern, language] of LANGUAGE_BY_EXTENSION) if (pattern.test(p)) return language;
  return null;
}

export const isTestPath = (p: string): boolean =>
  /(^|\/)(tests?|__tests__|__mocks__|testing|testdata|test-?data|e2e|specs?|fixtures?|examples?|benches|fuzz|stories|playground|integration-tests?)\//i.test(p) ||
  /\.(test|spec|stories|e2e|test-d)\.[cm]?[jt]sx?$/.test(p) ||
  /_test\.(go|py|rs)$/.test(p) ||
  /(^|\/)(test_[^/]*|conftest)\.py$/.test(p) ||
  /(Tests?|IT|TestCase)\.java$/.test(p) ||
  /(^|\/|_)tests?\.rs$/.test(p);

/** Files a fix may change alongside the source file without blurring where the weakness was. */
export const isIncidentalPath = (p: string): boolean =>
  /\.(md|mdx|markdown|txt|rst|adoc|lock|snap)$/i.test(p) ||
  /(^|\/)(CHANGELOG|CHANGES|NEWS|HISTORY|RELEASES|RELEASE_NOTES)(\.[a-z]+)?$/i.test(p) ||
  /(^|\/)(\.changeset|changelog\.d|changes|newsfragments|docs?)\//.test(p) ||
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|bun\.lockb?|go\.sum)$/.test(p);

// ─── Does the file name its own advisory? ───────────────────────────────────

const ANY_ADVISORY_ID = /CVE-\d{4}-\d{3,}|GHSA(-[0-9a-z]{4}){3}/i;
const NEAR_WORDS = /vulnerab|exploit|CVE-/i;

/**
 * What in a file would tell a reader that it is the subject of an advisory,
 * or null. An advisory id anywhere in the path or the text counts; the words
 * "vulnerab…", "exploit…" and "CVE-" count within `reach` lines of a hunk.
 */
export function findGiveaway(filePath: string, lines: string[], hunks: Array<{ line_start: number; line_end: number }>, reach = 10): string | null {
  const id = ANY_ADVISORY_ID.exec(filePath) ?? ANY_ADVISORY_ID.exec(lines.join('\n'));
  if (id) return id[0];
  for (const h of hunks) {
    const from = Math.max(1, h.line_start - reach);
    const to = Math.min(lines.length, h.line_end + reach);
    for (let n = from; n <= to; n++) {
      const word = NEAR_WORDS.exec(lines[n - 1]);
      if (word) return word[0];
    }
  }
  return null;
}

// ─── Hunks that only change imports or comments ─────────────────────────────

/** The lines each hunk of one file adds, hunk by hunk, in patch order. */
export function addedLinesByHunk(patch: string, filePath: string): string[][] {
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  let i = lines.findIndex((l) => l.startsWith('+++ ') && l.slice(4).trim().replace(/^b\//, '') === filePath);
  const out: string[][] = [];
  if (i < 0) return out;
  for (i++; i < lines.length && !lines[i].startsWith('diff --git') && !lines[i].startsWith('--- '); i++) {
    if (lines[i].startsWith('@@')) out.push([]);
    else if (lines[i].startsWith('+') && out.length > 0) out[out.length - 1].push(lines[i].slice(1));
  }
  return out;
}

const IMPORT_LINE: Record<string, RegExp> = {
  python: /^\s*(import\s+[\w.]+|from\s+[\w.]+\s+import\s)/,
  typescript: /^\s*(import\s|(const|let|var)\s+[\w{}, ]+=\s*require\()/,
  javascript: /^\s*(import\s|(const|let|var)\s+[\w{}, ]+=\s*require\()/,
  go: /^\s*(import\s|(\w+\s+)?"[\w./-]+"\s*$)/,
  java: /^import\s/,
  rust: /^\s*(pub\s+)?use\s/,
};

const COMMENT_LINE: Record<string, RegExp> = { python: /^\s*#/ };
const SLASH_COMMENT = /^\s*(\/\/|\/\*|\*\/|\*(\s|$))/;

/**
 * True when a hunk changes nothing but import statements and comments. Such
 * a hunk comes with a fix (the new check needs a module, or a comment is
 * brought up to date) but is not where the weakness was, so it gets no
 * ground truth issue.
 */
export function isImportOrCommentOnly(language: Language, removed: string[], added: string[]): boolean {
  const imports = IMPORT_LINE[language];
  const comment = COMMENT_LINE[language] ?? SLASH_COMMENT;
  const changed = [...removed, ...added].filter((l) => l.trim() !== '');
  return Boolean(imports) && changed.length > 0 && changed.every((l) => imports.test(l) || comment.test(l));
}

// ─── Import ─────────────────────────────────────────────────────────────────

export interface AdvisoriesImportOptions {
  /** Directory of `*.jsonl` snapshot files written by corpus/tools/fetch_advisories.py */
  sourceDir: string;
  corpusDir: string;
  /** Where fetched files are cached (default: a folder in the OS temp dir) */
  cacheDir?: string;
  /** Maximum samples per project (default 3) */
  maxPerRepo?: number;
  /** Maximum samples per language (default 20) */
  maxPerLanguage?: number;
  /** Maximum samples per category, so that one weakness class does not crowd out the rest (default 20) */
  maxPerCategory?: number;
  /** Largest file, in lines, that becomes a sample (default 800) */
  maxFileLines?: number;
  /** Most hunks a fix may have (default 3) */
  maxHunks?: number;
  /** Widest hunk, in pre-fix lines, that is still a pointable weakness (default 15) */
  maxHunkLines?: number;
  /** Most lines a hunk may add (default 30) */
  maxAddedLines?: number;
  /** Number of the first sample id in each category (default 401) */
  firstId?: number;
  /** Fetch a URL as text; null when it does not exist. Injectable for tests. */
  fetchText?: (url: string) => Promise<string | null>;
}

async function defaultFetch(url: string): Promise<string | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url);
      if (response.status === 404) return null;
      if (response.ok) return response.text();
      if (attempt >= 3 || response.status < 500) throw new Error(`GET ${url} returned ${response.status}`);
    } catch (err) {
      if (attempt >= 3) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
  }
}

/** Read every `*.jsonl` file of a snapshot directory. */
export function readAdvisorySnapshot(sourceDir: string): AdvisoryFix[] {
  if (!fs.existsSync(sourceDir)) throw new Error(`Snapshot directory does not exist: ${sourceDir}`);
  const files = fs.readdirSync(sourceDir).filter((f) => f.endsWith('.jsonl')).sort();
  if (files.length === 0) throw new Error(`No .jsonl snapshot files in ${sourceDir}`);
  const rows: AdvisoryFix[] = [];
  for (const file of files) {
    for (const line of fs.readFileSync(path.join(sourceDir, file), 'utf-8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line) as AdvisoryFix);
    }
  }
  return rows;
}

const VERIFIED_BY = ['upstream:github-advisory-database', 'importer:advisories-v1'];

export async function importAdvisories(options: AdvisoriesImportOptions): Promise<ImportReport> {
  const all = readAdvisorySnapshot(options.sourceDir);
  const cacheDir = options.cacheDir ?? path.join(os.tmpdir(), 'aqb-advisories-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const fetchText = options.fetchText ?? defaultFetch;
  const maxPerRepo = options.maxPerRepo ?? 3;
  const maxPerLanguage = options.maxPerLanguage ?? 20;
  const maxPerCategory = options.maxPerCategory ?? 20;
  const maxFileLines = options.maxFileLines ?? 800;
  const maxHunks = options.maxHunks ?? 3;
  const maxHunkLines = options.maxHunkLines ?? 15;
  const maxAddedLines = options.maxAddedLines ?? 30;

  const report = newReport('advisories');

  const cachedFetch = async (url: string): Promise<string | null> => {
    const file = path.join(cacheDir, `${shortHash(url, 24)}.txt`);
    const missing = `${file}.404`;
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf-8');
    if (fs.existsSync(missing)) return null;
    const text = await fetchText(url);
    if (text === null) fs.writeFileSync(missing, '', 'utf-8');
    else fs.writeFileSync(file, text, 'utf-8');
    return text;
  };

  // Newest first, so that the per-project and per-language limits keep the
  // advisories a model is least likely to have seen. Ties are fixed by id.
  const rows = [...all].sort((a, b) =>
    a.published < b.published ? 1 : a.published > b.published ? -1 : a.ghsa_id < b.ghsa_id ? -1 : a.ghsa_id > b.ghsa_id ? 1 : 0);

  const seen = new Set<string>();
  const seenCommits = new Set<string>();
  // samples taken so far, by project and by language or category name
  const perRepo = new Map<string, number>();
  const taken = new Map<string, number>();
  const accepted: CorpusSample[] = [];

  for (const row of rows) {
    const reject = (reason: string) => report.rejected.push({ item: row.ghsa_id, reason });

    if (!/^GHSA(-[0-9a-z]{4}){3}$/.test(row.ghsa_id) || seen.has(row.ghsa_id)) {
      reject('advisory id malformed or repeated');
      continue;
    }
    seen.add(row.ghsa_id);
    if (!/^[0-9a-f]{40}$/.test(row.parent) || !/^[0-9a-f]{40}$/.test(row.fix_commit) || !/^[\w.-]+\/[\w.-]+$/.test(row.repo)) {
      reject('repository or commit id malformed');
      continue;
    }
    const cwe = categoryOf(row.cwes ?? []);
    if (!cwe) {
      reject('CWE has no security category in the corpus, or the advisory names weaknesses of two kinds');
      continue;
    }
    const severity = SEVERITY[(row.severity ?? '').toLowerCase()];
    if (!severity) {
      reject('advisory has no severity');
      continue;
    }
    if (!row.license || !PERMISSIVE_LICENSES.has(row.license)) {
      reject('licence is missing or not on the allow-list');
      continue;
    }
    const repoKey = row.repo.toLowerCase();
    if (seenCommits.has(`${repoKey}@${row.fix_commit}`)) {
      reject('same fix commit already taken for another advisory');
      continue;
    }

    const plain = (p: string) => p.replace(/^\(new\) /, '');
    const counts = (p: string) => !isTestPath(p) && !isIncidentalPath(p);
    const changed: PatchFile[] = parsePatch(row.patch).filter((f) => counts(plain(f.path)));
    const sources = changed.filter((f) => !f.path.startsWith('(new)') && languageOf(f.path) !== null);
    if (changed.length !== 1 || sources.length !== 1 || (row.files_without_patch ?? []).some(counts)) {
      reject('fix does not touch exactly one existing source file');
      continue;
    }
    const target = sources[0];
    const language = languageOf(target.path) as Language;
    if (target.path.includes('..') || target.path.startsWith('/')) {
      reject('unsafe file path in patch');
      continue;
    }
    if (target.hunks.length > maxHunks) {
      reject(`fix is more than ${maxHunks} hunks`);
      continue;
    }
    if ((taken.get(language) ?? 0) >= maxPerLanguage) {
      reject(`language already has ${maxPerLanguage} samples`);
      continue;
    }
    if ((taken.get(cwe.category) ?? 0) >= maxPerCategory) {
      reject(`category already has ${maxPerCategory} samples`);
      continue;
    }
    if ((perRepo.get(repoKey) ?? 0) >= maxPerRepo) {
      reject(`project already has ${maxPerRepo} samples`);
      continue;
    }

    const content = await cachedFetch(`https://raw.githubusercontent.com/${row.repo}/${row.parent}/${target.path}`);
    if (content === null) {
      reject('file not found at the commit before the fix');
      continue;
    }
    if (content.includes('\r')) {
      reject('file has carriage returns');
      continue;
    }
    const fileLines = content.split('\n');
    if (fileLines.length > maxFileLines) {
      reject(`file is longer than ${maxFileLines} lines`);
      continue;
    }
    if (fileLines.some((l) => l.length > 400)) {
      reject('file has a line longer than 400 characters (generated or minified)');
      continue;
    }

    // Leave out hunks inside a Rust file's own unit-test module: they are the
    // tests added with the fix, not the weakness.
    let hunks: PatchHunk[] = target.hunks;
    if (language === 'rust') {
      const tests = rustTestModule(fileLines);
      if (tests) {
        if (hunks.some((h) => h.line_start > tests.end || (h.line_start < tests.start && h.line_end >= tests.start))) {
          reject('cannot separate the fix from the unit tests in the same file');
          continue;
        }
        hunks = hunks.filter((h) => h.line_start < tests.start);
      }
    }
    const additions = addedLinesByHunk(row.patch, target.path);
    hunks = hunks.filter((h) => !isImportOrCommentOnly(language, h.removed.map((r) => r.text), additions[target.hunks.indexOf(h)] ?? []));
    if (hunks.length === 0) {
      reject('fix changes only imports, comments or unit tests');
      continue;
    }
    if (hunks.some((h) => h.line_end - h.line_start + 1 > maxHunkLines)) {
      reject(`a hunk is wider than ${maxHunkLines} lines`);
      continue;
    }
    if (hunks.some((h) => h.added > maxAddedLines)) {
      reject(`a hunk adds more than ${maxAddedLines} lines`);
      continue;
    }
    const applies = target.hunks.every((h) => {
      const shown = [...h.removed, ...h.context];
      return shown.length > 0 && shown.every((r) => fileLines[r.line - 1] === r.text);
    });
    const applied = applies ? applyFilePatch(content, row.patch, target.path) : null;
    if (!applied || applied.hunks.length !== target.hunks.length) {
      reject('patch does not apply at the recorded lines of the fetched file');
      continue;
    }
    const giveaway = findGiveaway(target.path, fileLines, hunks);
    if (giveaway || content.toLowerCase().includes(row.ghsa_id.toLowerCase()) || (row.cve_id && content.toLowerCase().includes(row.cve_id.toLowerCase()))) {
      reject('file or path names an advisory, or has a giveaway word near the changed lines');
      continue;
    }

    const fixUrl = `https://github.com/${row.repo}/commit/${row.fix_commit}`;
    const issues: GroundTruthIssue[] = hunks.map((h) => ({
      type: cwe.type,
      severity,
      location: { file: target.path, line_start: h.line_start, line_end: Math.min(h.line_end, fileLines.length) },
      description: `Vulnerability corrected upstream by ${fixUrl}`,
      fix_available: true,
    }));
    const landed = applied.hunks[target.hunks.indexOf(hunks[0])];
    const difficulty: Difficulty = fileLines.length < 120 ? 3 : fileLines.length < 300 ? 4 : 5;
    const summary = (row.summary ?? '').trim();
    accepted.push({
      id: '', // numbered below, once the set for each category is known
      domain: 'security',
      category: cwe.category,
      language,
      difficulty,
      files: [{ path: target.path, content }],
      ground_truth: { issues, false_positives: [] },
      metadata: {
        source: `ghsa:${row.ghsa_id}@${row.parent.slice(0, 12)}`,
        sourcing_method: 'historical_bugfix',
        human_verified: false,
        verification_date: IMPORT_DATE,
        verified_by: VERIFIED_BY,
        license: row.license,
        source_url: fixUrl,
        source_date: row.published,
      },
      fix: {
        files: [{ path: target.path, content: applied.text }],
        // where the first issue's hunk landed: the paired fix run compares that issue with this place
        location: { file: target.path, line_start: landed.new_start, line_end: landed.new_end },
        ...(summary ? { summary } : {}),
      },
    });
    seenCommits.add(`${repoKey}@${row.fix_commit}`);
    perRepo.set(repoKey, (perRepo.get(repoKey) ?? 0) + 1);
    for (const key of [language, cwe.category]) taken.set(key, (taken.get(key) ?? 0) + 1);
  }

  // Ids follow the source name within a category, not the order of selection.
  accepted.sort((a, b) => (a.metadata.source < b.metadata.source ? -1 : a.metadata.source > b.metadata.source ? 1 : 0));
  const nextId = new Map<string, number>();
  const categories = new Set<string>();
  for (const sample of accepted) {
    const n = nextId.get(sample.category) ?? options.firstId ?? 401;
    nextId.set(sample.category, n + 1);
    sample.id = `security-${sample.category}-${String(n).padStart(3, '0')}`;
    categories.add(sample.category);
    recordSample(report, sample, writeSample(options.corpusDir, sample));
  }

  updateManifest(options.corpusDir, [...categories].map((category) => ({ domain: 'security', category })));
  return report;
}
