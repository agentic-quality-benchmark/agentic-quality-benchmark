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
 *   - the fix is at most three hunks, each narrow, and at least one changed
 *     line is a place to point at (see `labelChanges`);
 *   - the file is of moderate size and is fetched at the commit before the
 *     fix, and every line the patch shows is at the line the patch gives;
 *   - nothing in the file or its path names the advisory.
 *
 * One sample per advisory: the file before the fix, with a ground truth issue
 * at each run of lines the fix removed or replaced. The rules are in
 * advisory-rules.ts. Corrections from a review of the labels are read from
 * `corpus/tools/advisory-overrides.json` and applied on top.
 *
 * The input is a snapshot written by `corpus/tools/fetch_advisories.py`. It
 * holds advisory metadata and patches; the code is fetched from each
 * project's own repository and stays under that project's licence.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { CorpusSample, Difficulty, GroundTruthIssue, Language, Severity } from '../types.js';
import { parsePatch } from './bugsinpy.js';
import type { PatchFile, PatchHunk } from './bugsinpy.js';
import { applyFilePatch } from './patch-apply.js';
import { PERMISSIVE_LICENSES, rustTestModule } from './swe-tasks.js';
import { IMPORT_DATE, newReport, recordSample, shortHash, updateManifest, writeSample } from './common.js';
import type { ImportReport } from './common.js';
import {
  applyOverride, categoryOf, changesOf, findGiveaway, isIncidentalPath, isTestPath, labelChanges, languageOf, readOverrides,
} from './advisory-rules.js';

export * from './advisory-rules.js';

/** The reviewed corrections that ship with the repository */
export const DEFAULT_OVERRIDES = fileURLToPath(new URL('../../../corpus/tools/advisory-overrides.json', import.meta.url));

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

const SEVERITY: Record<string, Severity> = { low: 'low', medium: 'medium', moderate: 'medium', high: 'high', critical: 'critical' };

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
  /** Most issues a sample may carry (default 3) */
  maxIssues?: number;
  /** Reviewed corrections, by advisory id (default: corpus/tools/advisory-overrides.json; null for none) */
  overridesFile?: string | null;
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
  const maxIssues = options.maxIssues ?? 3;
  const overrides = readOverrides(options.overridesFile === undefined ? DEFAULT_OVERRIDES : options.overridesFile ?? undefined);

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
    const override = overrides[row.ghsa_id];
    if (override?.drop) {
      reject('left out after a review of its label');
      continue;
    }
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
    if (hunks.length === 0) {
      reject('fix changes only unit tests');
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
    const kept = new Set(hunks.map((h) => target.hunks.indexOf(h)));
    let labels = labelChanges(language, changesOf(row.patch, target.path).filter((c) => kept.has(c.hunk)), fileLines);
    if (override) labels = applyOverride(labels, override, row.ghsa_id);
    if (labels.length === 0 || labels.length > maxIssues) {
      reject(labels.length === 0 ? 'no changed line is a place to point at' : `fix changes more than ${maxIssues} places`);
      continue;
    }
    const giveaway = findGiveaway(target.path, fileLines, [...hunks, ...labels]);
    if (giveaway || content.toLowerCase().includes(row.ghsa_id.toLowerCase()) || (row.cve_id && content.toLowerCase().includes(row.cve_id.toLowerCase()))) {
      reject('file or path names an advisory, or has a giveaway word near the changed lines');
      continue;
    }

    const fixUrl = `https://github.com/${row.repo}/commit/${row.fix_commit}`;
    const issues: GroundTruthIssue[] = labels.map((l) => ({
      type: cwe.type,
      severity,
      location: { file: target.path, line_start: l.line_start, line_end: Math.min(l.line_end, fileLines.length) },
      description: `Vulnerability corrected upstream by ${fixUrl}`,
      fix_available: true,
      ...(l.also_at ? { also_at: l.also_at.map(([a, b]) => ({ file: target.path, line_start: a, line_end: b })) } : {}),
    }));
    const landed = applied.hunks[labels[0].hunk];
    const difficulty: Difficulty = fileLines.length < 120 ? 3 : fileLines.length < 300 ? 4 : 5;
    const summary = (row.summary ?? '').trim();
    accepted.push({
      id: override?.id ?? '', // an unreviewed sample is numbered below, once the set is known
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
        verified_by: override ? [...VERIFIED_BY, 'review:language-model'] : VERIFIED_BY,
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

  // A reviewed sample keeps the id it was reviewed under. The others are numbered after every
  // id a review has used in their category, in the order of their source name.
  accepted.sort((a, b) => (a.metadata.source < b.metadata.source ? -1 : a.metadata.source > b.metadata.source ? 1 : 0));
  const nextId = new Map<string, number>();
  for (const [ghsa, entry] of Object.entries(overrides)) {
    const [, category, number] = /^security-(.+)-(\d{3})$/.exec(entry.id)!;
    nextId.set(category, Math.max(nextId.get(category) ?? 0, parseInt(number, 10) + 1));
    // the file of an advisory that a review left out
    const file = path.join(options.corpusDir, 'security', category, `${entry.id}.json`);
    if (entry.drop && fs.existsSync(file) && fs.readFileSync(file, 'utf-8').includes(`"ghsa:${ghsa}@`)) fs.rmSync(file);
  }
  const categories = new Set<string>();
  for (const sample of accepted) {
    if (!sample.id) {
      const n = Math.max(nextId.get(sample.category) ?? 0, options.firstId ?? 401);
      nextId.set(sample.category, n + 1);
      sample.id = `security-${sample.category}-${String(n).padStart(3, '0')}`;
    }
    categories.add(sample.category);
    recordSample(report, sample, writeSample(options.corpusDir, sample));
  }

  updateManifest(options.corpusDir, [...categories].map((category) => ({ domain: 'security', category })));
  return report;
}
