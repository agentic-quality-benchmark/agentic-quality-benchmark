/**
 * Importer for real Rust and TypeScript bugs taken from issue-resolution
 * datasets (SWE-rebench V2 and SWE-bench-Live MultiLang).
 *
 * Those datasets pair an issue with the pull request that resolved it. This
 * importer keeps only the tasks where that pairing gives an unambiguous
 * answer to "where was the defect?":
 *
 *   - the task is a bug fix, not a feature (see `classifyTask`);
 *   - the fix changes exactly one existing source file of the language, and
 *     nothing else but tests, documentation and lock files;
 *   - outside the file's own unit tests the fix is a single hunk, narrow
 *     enough to point at, and not a rewrite;
 *   - the file is of moderate size and is fetched at the commit before the
 *     fix, and every line the patch shows for that hunk is found at the line
 *     number the patch gives.
 *
 * One sample per task: the file as it was before the fix, with one ground
 * truth issue at the lines the fix changed. Where the fix only adds lines,
 * the issue is at the two lines the addition went between.
 *
 * The input is a snapshot written by `corpus/tools/fetch_swe_tasks.py`. It
 * holds task metadata and patches; the code is fetched from each project's
 * own repository and stays under that project's licence, recorded per sample.
 *
 * No clean samples are made from the fixed versions, for the reason given in
 * the BugsInPy importer.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { CorpusSample, Difficulty, Language, Severity } from '../types.js';
import { parsePatch } from './bugsinpy.js';
import { applyFilePatch } from './patch-apply.js';
import type { PatchFile, PatchHunk } from './bugsinpy.js';
import { IMPORT_DATE, newReport, recordSample, shortHash, updateManifest, writeSample } from './common.js';
import type { ImportReport } from './common.js';

export type SweDataset = 'swe-rebench-v2' | 'swe-bench-live';

export interface SweTask {
  dataset: SweDataset;
  /** `<owner>__<repo>-<pull request number>` */
  instance_id: string;
  repo: string;
  base_commit: string;
  /** Date the issue or pull request was opened, YYYY-MM-DD */
  created_at: string;
  language: 'rust' | 'typescript';
  /** SPDX id, or null when none is known */
  license: string | null;
  /** SWE-rebench V2: the dataset's own categories for the task */
  categories: string[] | null;
  /** SWE-bench-Live: labels of the linked GitHub issues */
  labels: string[] | null;
  /** First line of the issue text */
  title: string;
  patch: string;
}

/** Licences whose code may be redistributed inside the corpus with attribution. */
export const PERMISSIVE_LICENSES: ReadonlySet<string> = new Set([
  'MIT', 'MIT-0', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'Unlicense', 'CC0-1.0', '0BSD', 'Zlib', 'BSL-1.0',
]);

// ─── Is the task a bug fix? ─────────────────────────────────────────────────

const REBENCH_SEVERITY: Record<string, Severity> = {
  critical_bug: 'critical',
  security_bug: 'high',
  major_bug: 'high',
  regression_bug: 'high',
  core_bug: 'medium',
  edge_case_bug: 'medium',
  performance_bug: 'medium',
  minor_bug: 'low',
};
const SEVERITY_RANK: Severity[] = ['info', 'low', 'medium', 'high', 'critical'];

const BUG_LABEL = /(^|[^a-z])(bug|bugs|regression|crash|panic|defect|unsound|unsoundness|ice|incorrect|wrong|broken)([^a-z]|$)/i;
const FEATURE_LABEL = /(enhancement|feature|feat\b|proposal|rfc\b|request|idea|new[ -]?(rule|lint)|improvement|question|documentation|\bdocs?\b|refactor|chore)/i;
/** Labels with which maintainers say a report is not a defect. */
const NOT_A_BUG_LABEL = /(not[ -]?a?[ -]?bug|invalid|won'?t[ -]?fix|as[ -]designed|works[ -]as[ -]intended|by[ -]design)/i;
const BUG_TITLE = /^\s*(\[?bug\]?\b|bug\s*[:(]|fix\s*[:(]|regression\b)|\b(panic|panics|panicked|crash|crashes|crashed|regression|incorrect|incorrectly|wrong|wrongly)\b/i;

export interface TaskClass {
  bug: boolean;
  severity: Severity;
  /** Why the task was not taken as a bug fix */
  reason?: string;
}

/**
 * Decide whether a task is a bug fix, from the evidence its dataset carries.
 *
 * SWE-rebench V2 labels each task with categories; the task is a bug fix
 * when every category is a bug category. The severity comes from the most
 * severe of them. (An LLM assigned those categories upstream.)
 *
 * SWE-bench-Live carries no categories. The task is a bug fix when the
 * linked issue has a bug label and no feature label, or has no feature label
 * and a title that says bug, crash, panic, regression or wrong result.
 */
export function classifyTask(task: Pick<SweTask, 'categories' | 'labels' | 'title'>): TaskClass {
  if (task.categories) {
    if (task.categories.length === 0) return { bug: false, severity: 'medium', reason: 'task has no category' };
    if (!task.categories.every((c) => c.endsWith('_bug'))) {
      return { bug: false, severity: 'medium', reason: 'dataset does not categorise the task as only a bug fix' };
    }
    let severity: Severity = 'low';
    for (const c of task.categories) {
      const s = REBENCH_SEVERITY[c] ?? 'medium';
      if (SEVERITY_RANK.indexOf(s) > SEVERITY_RANK.indexOf(severity)) severity = s;
    }
    return { bug: true, severity };
  }

  const labels = task.labels ?? [];
  if (labels.some((l) => FEATURE_LABEL.test(l) || NOT_A_BUG_LABEL.test(l))) {
    return { bug: false, severity: 'medium', reason: 'issue is labelled as a feature or other non-bug work' };
  }
  if (labels.some((l) => BUG_LABEL.test(l)) || BUG_TITLE.test(task.title)) return { bug: true, severity: 'medium' };
  return { bug: false, severity: 'medium', reason: 'nothing marks the issue as a bug' };
}

// ─── Which changed files count ──────────────────────────────────────────────

interface LanguageRules {
  language: Language;
  isSource: (p: string) => boolean;
  isTest: (p: string) => boolean;
}

const RULES: Record<SweTask['language'], LanguageRules> = {
  rust: {
    language: 'rust',
    isSource: (p) => p.endsWith('.rs'),
    isTest: (p) => /(^|\/)(tests?|benches|examples|fuzz|testdata|fixtures)\//.test(p) || /(^|\/|_)tests?\.rs$/.test(p),
  },
  typescript: {
    language: 'typescript',
    isSource: (p) => /\.tsx?$/.test(p) && !p.endsWith('.d.ts'),
    isTest: (p) =>
      /(^|\/)(tests?|__tests__|__mocks__|e2e|specs?|fixtures|examples|stories|playground)\//.test(p) ||
      /\.(test|spec|stories|e2e|test-d)\.[cm]?[jt]sx?$/.test(p),
  },
};

/** Files a fix may change alongside the source file without blurring where the defect was. */
const isIncidental = (p: string) =>
  /\.(md|mdx|markdown|txt|rst|adoc|lock|snap|stderr|stdout)$/i.test(p) ||
  /(^|\/)(CHANGELOG|CHANGES|NEWS|HISTORY|RELEASES)(\.[a-z]+)?$/i.test(p) ||
  /(^|\/)(\.changeset|changelog\.d|docs?)\//.test(p) ||
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|bun\.lockb?)$/.test(p);

// ─── Rust unit tests that live in the source file ───────────────────────────

/**
 * The 1-based line range of a top-level `#[cfg(test)] mod … { … }` block, or
 * null when the file has none. Braces are counted without parsing strings,
 * which is good enough to find where a test module ends: a wrong end only
 * makes the importer reject the task (see `importSweTasks`).
 */
export function rustTestModule(lines: string[]): { start: number; end: number } | null {
  for (let i = 0; i < lines.length; i++) {
    if (!/^#\[cfg\(test\)\]\s*$/.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && (/^\s*$/.test(lines[j]) || /^#\[/.test(lines[j]) || /^\/\//.test(lines[j]))) j++;
    if (j >= lines.length || !/^(pub(\([a-z ]+\))?\s+)?mod\s+\w+\s*\{/.test(lines[j])) continue;
    let depth = 0;
    for (let k = j; k < lines.length; k++) {
      for (const ch of lines[k]) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
      if (depth <= 0) return { start: i + 1, end: k + 1 };
    }
    return { start: i + 1, end: lines.length };
  }
  return null;
}

// ─── Import ─────────────────────────────────────────────────────────────────

export interface SweTasksImportOptions {
  /** Directory of `*.jsonl` snapshot files written by corpus/tools/fetch_swe_tasks.py */
  sourceDir: string;
  corpusDir: string;
  /** Where fetched files are cached (default: a folder in the OS temp dir) */
  cacheDir?: string;
  /** Maximum samples per repository (default 6) */
  maxPerRepo?: number;
  /** Maximum samples per language (default 200) */
  maxPerLanguage?: number;
  /** Largest file, in lines, that becomes a sample (default 800) */
  maxFileLines?: number;
  /** Widest hunk, in lines, that is still a pointable defect (default 15) */
  maxHunkLines?: number;
  /** Most lines a fix that only adds code may add (default 15) */
  maxAddedLines?: number;
  /** Most lines a fix that replaces code may put in its place (default 30) */
  maxReplacementLines?: number;
  /** Number of the first sample id per language (default: rust 301, typescript 501) */
  firstId?: Partial<Record<SweTask['language'], number>>;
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
export function readSnapshot(sourceDir: string): SweTask[] {
  if (!fs.existsSync(sourceDir)) throw new Error(`Snapshot directory does not exist: ${sourceDir}`);
  const files = fs.readdirSync(sourceDir).filter((f) => f.endsWith('.jsonl')).sort();
  if (files.length === 0) throw new Error(`No .jsonl snapshot files in ${sourceDir}`);
  const tasks: SweTask[] = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(sourceDir, file), 'utf-8');
    for (const line of text.split('\n')) {
      if (line.trim()) tasks.push(JSON.parse(line) as SweTask);
    }
  }
  return tasks;
}

const VERIFIED_BY: Record<SweDataset, string[]> = {
  'swe-rebench-v2': ['upstream:swe-rebench-v2', 'importer:swe-tasks-v1'],
  'swe-bench-live': ['upstream:swe-bench-live-multilang', 'importer:swe-tasks-v1'],
};
const CATEGORY = 'logic-error';
const DEFAULT_FIRST_ID: Record<SweTask['language'], number> = { rust: 301, typescript: 501 };

export async function importSweTasks(options: SweTasksImportOptions): Promise<ImportReport> {
  const all = readSnapshot(options.sourceDir);
  const cacheDir = options.cacheDir ?? path.join(os.tmpdir(), 'aqb-swe-tasks-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const fetchText = options.fetchText ?? defaultFetch;
  const maxPerRepo = options.maxPerRepo ?? 6;
  const maxPerLanguage = options.maxPerLanguage ?? 200;
  const maxFileLines = options.maxFileLines ?? 800;
  const maxHunkLines = options.maxHunkLines ?? 15;
  const maxAddedLines = options.maxAddedLines ?? 15;
  const maxReplacementLines = options.maxReplacementLines ?? 30;

  const report = newReport('swe-tasks');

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

  // Newest first, so that the per-repository and per-language limits keep the
  // tasks a model is least likely to have seen. Ties and order are fixed by id.
  const order = (a: SweTask, b: SweTask) =>
    a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.instance_id < b.instance_id ? -1 : a.instance_id > b.instance_id ? 1 : 0;

  const seen = new Set<string>();

  for (const lang of ['rust', 'typescript'] as const) {
    const rules = RULES[lang];
    const tasks = all.filter((t) => t.language === lang).sort(order);
    const perRepo = new Map<string, number>();
    const accepted: CorpusSample[] = [];

    for (const task of tasks) {
      if (accepted.length >= maxPerLanguage) break;
      const item = `${task.dataset}:${task.instance_id}`;
      const reject = (reason: string) => report.rejected.push({ item, reason });

      const key = task.instance_id.toLowerCase();
      if (seen.has(key)) {
        reject('same task already taken from another dataset');
        continue;
      }
      if (!task.license || !PERMISSIVE_LICENSES.has(task.license)) {
        reject('licence is missing or not on the allow-list');
        continue;
      }
      const cls = classifyTask(task);
      if (!cls.bug) {
        reject(cls.reason ?? 'not a bug fix');
        continue;
      }
      if (!/^[0-9a-f]{40}$/.test(task.base_commit) || !/^[\w.-]+\/[\w.-]+$/.test(task.repo)) {
        reject('repository or commit id malformed');
        continue;
      }
      if ((perRepo.get(task.repo.toLowerCase()) ?? 0) >= maxPerRepo) {
        reject(`repository already has ${maxPerRepo} samples`);
        continue;
      }

      const changed: PatchFile[] = parsePatch(task.patch).filter((f) => {
        const p = f.path.replace(/^\(new\) /, '');
        return !rules.isTest(p) && !isIncidental(p);
      });
      const sources = changed.filter((f) => rules.isSource(f.path) && !f.path.startsWith('(new)'));
      if (changed.length !== 1 || sources.length !== 1) {
        reject('fix does not touch exactly one existing source file');
        continue;
      }
      const target = sources[0];
      if (target.path.includes('..') || target.path.startsWith('/')) {
        reject('unsafe file path in patch');
        continue;
      }

      const content = await cachedFetch(`https://raw.githubusercontent.com/${task.repo}/${task.base_commit}/${target.path}`);
      if (content === null) {
        reject('file not found at the commit before the fix');
        continue;
      }
      const text = content.replace(/\r\n/g, '\n');
      const fileLines = text.split('\n');
      if (fileLines.length > maxFileLines) {
        reject(`file is longer than ${maxFileLines} lines`);
        continue;
      }
      if (fileLines.some((l) => l.length > 400)) {
        reject('file has a line longer than 400 characters (generated or minified)');
        continue;
      }

      // Leave out hunks inside the file's own unit-test module: they are the
      // tests added with the fix, not the defect.
      let hunks: PatchHunk[] = target.hunks;
      if (lang === 'rust') {
        const tests = rustTestModule(fileLines);
        if (tests) {
          if (hunks.some((h) => h.line_start > tests.end || (h.line_start < tests.start && h.line_end >= tests.start))) {
            reject('cannot separate the fix from the unit tests in the same file');
            continue;
          }
          hunks = hunks.filter((h) => h.line_start < tests.start);
        }
      }
      if (hunks.length !== 1) {
        reject(hunks.length === 0 ? 'fix only changes unit tests' : 'fix is more than one hunk');
        continue;
      }
      const hunk = hunks[0];
      if (hunk.line_end - hunk.line_start + 1 > maxHunkLines) {
        reject(`the hunk is wider than ${maxHunkLines} lines`);
        continue;
      }
      if (hunk.removed.length === 0 && hunk.added > maxAddedLines) {
        reject(`fix only adds code, and more than ${maxAddedLines} lines of it`);
        continue;
      }
      if (hunk.added > maxReplacementLines) {
        reject(`fix rewrites the code with more than ${maxReplacementLines} new lines`);
        continue;
      }
      const shown = [...hunk.removed, ...hunk.context];
      if (shown.length === 0 || shown.some((r) => fileLines[r.line - 1] !== r.text)) {
        reject('patch does not apply at the recorded lines of the fetched file');
        continue;
      }

      // The fixed file, rebuilt from the pre-fix text and the patch, and where the fix landed in it
      const applied = applyFilePatch(text, task.patch, target.path);
      const landed = applied?.hunks[target.hunks.indexOf(hunk)];
      if (!applied || !landed) {
        reject('patch could not be applied to rebuild the fixed file');
        continue;
      }

      const pull = /-(\d+)$/.exec(task.instance_id)?.[1];
      const fixUrl = pull ? `https://github.com/${task.repo}/pull/${pull}` : `https://github.com/${task.repo}/tree/${task.base_commit}`;
      const difficulty: Difficulty = fileLines.length < 120 ? 3 : fileLines.length < 300 ? 4 : 5;
      const sample: CorpusSample = {
        id: '', // numbered below, once the set for this language is known
        domain: 'defects',
        category: CATEGORY,
        language: rules.language,
        difficulty,
        files: [{ path: target.path, content: text }],
        ground_truth: {
          issues: [{
            type: CATEGORY,
            severity: cls.severity,
            location: { file: target.path, line_start: hunk.line_start, line_end: Math.min(hunk.line_end, fileLines.length) },
            description: `Wrong behaviour corrected upstream by ${fixUrl}`,
            fix_available: true,
          }],
          false_positives: [],
        },
        metadata: {
          source: `${task.dataset}:${task.instance_id}@${task.base_commit.slice(0, 12)}`,
          sourcing_method: 'historical_bugfix',
          human_verified: false,
          verification_date: IMPORT_DATE,
          verified_by: VERIFIED_BY[task.dataset],
          license: task.license,
          source_url: fixUrl,
          source_date: task.created_at,
        },
        fix: {
          files: [{ path: target.path, content: applied.text }],
          location: { file: target.path, line_start: landed.new_start, line_end: landed.new_end },
          ...(task.title.trim() ? { summary: task.title.trim() } : {}),
        },
      };
      accepted.push(sample);
      seen.add(key);
      perRepo.set(task.repo.toLowerCase(), (perRepo.get(task.repo.toLowerCase()) ?? 0) + 1);
    }

    // Ids follow the source name, not the order of selection, so that they
    // do not depend on dates.
    accepted.sort((a, b) => (a.metadata.source < b.metadata.source ? -1 : a.metadata.source > b.metadata.source ? 1 : 0));
    let nextId = options.firstId?.[lang] ?? DEFAULT_FIRST_ID[lang];
    for (const sample of accepted) {
      sample.id = `defects-${CATEGORY}-${String(nextId++).padStart(3, '0')}`;
      recordSample(report, sample, writeSample(options.corpusDir, sample));
    }
  }

  updateManifest(options.corpusDir, [{ domain: 'defects', category: CATEGORY }]);
  return report;
}
