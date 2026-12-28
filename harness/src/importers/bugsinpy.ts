/**
 * BugsInPy importer: real bugs from real Python projects.
 *
 * Source: https://github.com/soarsmu/BugsInPy (bug metadata: the buggy and
 * fixed commit of each bug, and the fixing patch). The code itself is
 * fetched from each project's own repository at the buggy commit and stays
 * under that project's licence, recorded per sample.
 *
 * One sample per bug: the file as it was before the fix. Ground truth is
 * the line range each hunk of the fixing patch changed, in the buggy file's
 * line numbers. The importer checks that the lines the patch removes are
 * really at those line numbers in the fetched file, and rejects the bug if
 * they are not.
 *
 * Only bugs whose fix touches a single non-test source file of moderate
 * size are taken, so that the defect can be pointed at.
 *
 * Each sample also carries, under `fix`, the same file after the fix. It is
 * rebuilt by applying the bug's patch to the pre-fix text and must equal the
 * file in the project's repository at the fix commit, or the bug is
 * rejected. `fix.location` is one range, from the first to the last line the
 * fix changed, in the fixed file's line numbers. `fix.summary` is the
 * subject line of the fix commit, read from the GitHub API.
 *
 * No clean samples are made from the fixed versions: a file with one bug
 * fixed is not known to be free of others, and the fabrication rate needs
 * samples that are.
 *
 * Projects under GPL, or with no clear licence on GitHub, are left out.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { CorpusSample, Difficulty, GroundTruthIssue } from '../types.js';
import { applyFilePatch } from './patch-apply.js';
import { IMPORT_DATE, newReport, recordSample, shortHash, updateManifest, writeSample } from './common.js';
import type { ImportReport } from './common.js';

export interface BugsInPyProject {
  /** GitHub owner/name the code is fetched from */
  repo: string;
  /** SPDX id of the project's licence */
  license: string;
}

/** Projects imported, with the licence GitHub reports for each (checked 2026-12-23). */
export const BUGSINPY_PROJECTS: Record<string, BugsInPyProject> = {
  PySnooper: { repo: 'cool-RR/PySnooper', license: 'MIT' },
  black: { repo: 'psf/black', license: 'MIT' },
  cookiecutter: { repo: 'cookiecutter/cookiecutter', license: 'BSD-3-Clause' },
  fastapi: { repo: 'tiangolo/fastapi', license: 'MIT' },
  httpie: { repo: 'httpie/cli', license: 'BSD-3-Clause' },
  keras: { repo: 'keras-team/keras', license: 'Apache-2.0' },
  luigi: { repo: 'spotify/luigi', license: 'Apache-2.0' },
  pandas: { repo: 'pandas-dev/pandas', license: 'BSD-3-Clause' },
  sanic: { repo: 'sanic-org/sanic', license: 'MIT' },
  scrapy: { repo: 'scrapy/scrapy', license: 'BSD-3-Clause' },
  spacy: { repo: 'explosion/spaCy', license: 'MIT' },
  thefuck: { repo: 'nvbn/thefuck', license: 'MIT' },
  tornado: { repo: 'tornadoweb/tornado', license: 'Apache-2.0' },
  'youtube-dl': { repo: 'ytdl-org/youtube-dl', license: 'Unlicense' },
};

/** Left out, and why. */
export const BUGSINPY_EXCLUDED: Record<string, string> = {
  ansible: 'GPL-3.0',
  matplotlib: 'no SPDX licence reported by GitHub',
  tqdm: 'no single SPDX licence reported by GitHub',
};

// ─── Patch parsing ──────────────────────────────────────────────────────────

export interface PatchHunk {
  /** 1-based range in the pre-fix file that the hunk changes */
  line_start: number;
  line_end: number;
  /** Lines the hunk removes, with their pre-fix line numbers */
  removed: Array<{ line: number; text: string }>;
  /** Unchanged lines the hunk shows around the change, with their pre-fix line numbers */
  context: Array<{ line: number; text: string }>;
  /** Number of lines the hunk adds */
  added: number;
}

export interface PatchFile {
  path: string;
  hunks: PatchHunk[];
}

/** Parse a unified diff into per-file hunks with pre-fix line ranges. */
export function parsePatch(patch: string): PatchFile[] {
  const files: PatchFile[] = [];
  let current: PatchFile | null = null;
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('--- ')) {
      const oldPath = line.slice(4).trim().replace(/^a\//, '');
      const next = lines[i + 1] ?? '';
      const newPath = next.startsWith('+++ ') ? next.slice(4).trim().replace(/^b\//, '') : oldPath;
      current = { path: oldPath === '/dev/null' ? newPath : oldPath, hunks: [] };
      if (oldPath === '/dev/null') current.path = `(new) ${newPath}`;
      files.push(current);
      i += 2;
      continue;
    }
    const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (header && current) {
      let oldLine = parseInt(header[1], 10);
      const removed: PatchHunk['removed'] = [];
      const context: PatchHunk['context'] = [];
      let added = 0;
      let first = Infinity;
      let last = -Infinity;
      // True while inside a run of changed lines that began with a removal:
      // the additions that follow replace those lines and add no range.
      let replacing = false;
      const touch = (n: number) => {
        first = Math.min(first, n);
        last = Math.max(last, n);
      };
      i++;
      while (i < lines.length && !lines[i].startsWith('@@') && !lines[i].startsWith('diff --git') && !lines[i].startsWith('--- ')) {
        const l = lines[i];
        if (l.startsWith('-')) {
          removed.push({ line: oldLine, text: l.slice(1) });
          touch(oldLine);
          oldLine++;
          replacing = true;
        } else if (l.startsWith('+')) {
          added++;
          if (!replacing) {
            // A pure insertion sits between oldLine - 1 and oldLine
            touch(Math.max(1, oldLine - 1));
            touch(oldLine);
          }
        } else if (l.startsWith(' ') || l === '') {
          // A bare empty line is how some tools write an empty context line; the
          // split also leaves one after the patch's final newline, which is not a line.
          if (l.startsWith(' ')) context.push({ line: oldLine, text: l.slice(1) });
          oldLine++;
          replacing = false;
        }
        i++;
      }
      if (first !== Infinity) current.hunks.push({ line_start: first, line_end: last, removed, context, added });
      continue;
    }
    i++;
  }
  return files;
}

const isTestPath = (p: string) => /(^|\/)(tests?|testing)(\/|_)|(^|\/)test_[^/]*\.py$|_test\.py$|(^|\/)conftest\.py$/.test(p);

// ─── Import ─────────────────────────────────────────────────────────────────

export interface BugsInPyImportOptions {
  /** A checkout of soarsmu/BugsInPy */
  sourceDir: string;
  corpusDir: string;
  /** Where fetched files are cached (default: a folder in the OS temp dir) */
  cacheDir?: string;
  /** Maximum samples per project (default 12) */
  maxPerProject?: number;
  /** Largest file, in lines, that becomes a sample (default 500) */
  maxFileLines?: number;
  /** Widest single hunk, in lines, that is still a pointable defect (default 15) */
  maxHunkLines?: number;
  firstId?: number;
  /** Fetch a URL as text; null when it does not exist. Injectable for tests. */
  fetchText?: (url: string) => Promise<string | null>;
}

/** GitHub API calls carry GITHUB_TOKEN when it is set: without it the API allows 60 calls an hour. */
async function defaultFetch(url: string): Promise<string | null> {
  const token = url.startsWith('https://api.github.com/') ? process.env.GITHUB_TOKEN : undefined;
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const response = await fetch(url, { headers });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
  return response.text();
}

function readInfo(file: string): Record<string, string> {
  const info: Record<string, string> = {};
  for (const m of fs.readFileSync(file, 'utf-8').matchAll(/(\w+)\s*=\s*"([^"]*)"/g)) info[m[1]] = m[2];
  return info;
}

/** First line of the commit message in a GitHub API commit response; null when there is none. */
export function commitSubject(apiResponse: string): string | null {
  let message: unknown;
  try {
    message = (JSON.parse(apiResponse) as { commit?: { message?: unknown } }).commit?.message;
  } catch {
    return null;
  }
  if (typeof message !== 'string') return null;
  const subject = message.replace(/\r\n/g, '\n').split('\n')[0].trim();
  return subject === '' ? null : subject;
}

const VERIFIED_BY = ['upstream:bugsinpy', 'importer:bugsinpy-v1'];
const CATEGORY = 'logic-error';

export async function importBugsInPy(options: BugsInPyImportOptions): Promise<ImportReport> {
  const projectsDir = path.join(options.sourceDir, 'projects');
  if (!fs.existsSync(projectsDir)) {
    throw new Error(`Not a BugsInPy checkout: ${projectsDir} does not exist`);
  }
  const cacheDir = options.cacheDir ?? path.join(os.tmpdir(), 'aqb-bugsinpy-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const fetchText = options.fetchText ?? defaultFetch;
  const maxPerProject = options.maxPerProject ?? 12;
  const maxFileLines = options.maxFileLines ?? 500;
  const maxHunkLines = options.maxHunkLines ?? 15;

  const report = newReport('bugsinpy');
  let nextId = options.firstId ?? 101;

  const cachedFetch = async (url: string): Promise<string | null> => {
    const file = path.join(cacheDir, `${shortHash(url, 24)}.txt`);
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf-8');
    const text = await fetchText(url);
    if (text !== null) fs.writeFileSync(file, text, 'utf-8');
    return text;
  };

  for (const project of Object.keys(BUGSINPY_PROJECTS).sort()) {
    const { repo, license } = BUGSINPY_PROJECTS[project];
    const bugsDir = path.join(projectsDir, project, 'bugs');
    if (!fs.existsSync(bugsDir)) {
      report.rejected.push({ item: project, reason: 'project not in this checkout' });
      continue;
    }
    const bugIds = fs.readdirSync(bugsDir).filter((d) => /^\d+$/.test(d)).map(Number).sort((a, b) => a - b);
    let taken = 0;

    for (const bugId of bugIds) {
      if (taken >= maxPerProject) break;
      const item = `${project}/${bugId}`;
      const reject = (reason: string) => report.rejected.push({ item, reason });
      const bugDir = path.join(bugsDir, String(bugId));
      const infoFile = path.join(bugDir, 'bug.info');
      const patchFile = path.join(bugDir, 'bug_patch.txt');
      if (!fs.existsSync(infoFile) || !fs.existsSync(patchFile)) {
        reject('bug.info or bug_patch.txt missing');
        continue;
      }
      const info = readInfo(infoFile);
      const buggy = info.buggy_commit_id;
      const fixed = info.fixed_commit_id;
      // BugsInPy records some commits by their 7-character abbreviation
      if (!/^[0-9a-f]{7,40}$/.test(buggy ?? '') || !/^[0-9a-f]{7,40}$/.test(fixed ?? '')) {
        reject('commit ids missing or malformed');
        continue;
      }

      const patchText = fs.readFileSync(patchFile, 'utf-8');
      const changed = parsePatch(patchText).filter((f) => !isTestPath(f.path));
      const sources = changed.filter((f) => f.path.endsWith('.py') && !f.path.startsWith('(new)'));
      if (changed.length !== 1 || sources.length !== 1) {
        reject('fix does not touch exactly one existing source file');
        continue;
      }
      const target = sources[0];
      if (target.hunks.length === 0 || target.hunks.length > 3) {
        reject('fix has no hunks or more than three');
        continue;
      }
      if (target.hunks.some((h) => h.line_end - h.line_start + 1 > maxHunkLines)) {
        reject(`a hunk is wider than ${maxHunkLines} lines`);
        continue;
      }

      const content = await cachedFetch(`https://raw.githubusercontent.com/${repo}/${buggy}/${target.path}`);
      if (content === null) {
        reject('file not found at the buggy commit');
        continue;
      }
      const text = content.replace(/\r\n/g, '\n');
      const fileLines = text.split('\n');
      if (fileLines.length > maxFileLines) {
        reject(`file is longer than ${maxFileLines} lines`);
        continue;
      }
      const mismatch = target.hunks.some((h) => h.removed.some((r) => fileLines[r.line - 1] !== r.text));
      if (mismatch) {
        reject('patch does not apply at the recorded lines of the fetched file');
        continue;
      }

      // The fixed file: rebuilt from the pre-fix text and the patch, then
      // compared with the file the project has at the fix commit.
      const applied = applyFilePatch(text, patchText, target.path);
      if (!applied || applied.hunks.length === 0) {
        reject('patch could not be applied to rebuild the fixed file');
        continue;
      }
      const upstreamFixed = await cachedFetch(`https://raw.githubusercontent.com/${repo}/${fixed}/${target.path}`);
      if (upstreamFixed === null) {
        reject('file not found at the fix commit');
        continue;
      }
      if (upstreamFixed.replace(/\r\n/g, '\n') !== applied.text) {
        reject('rebuilt fixed file differs from the file at the fix commit');
        continue;
      }
      const commit = await cachedFetch(`https://api.github.com/repos/${repo}/commits/${fixed}`);
      const summary = commit === null ? null : commitSubject(commit);
      if (summary === null) {
        reject('fix commit has no message that can be read');
        continue;
      }
      // SampleFix holds one location: the span from the first to the last changed line
      const landed = {
        line_start: Math.min(...applied.hunks.map((h) => h.new_start)),
        line_end: Math.max(...applied.hunks.map((h) => h.new_end)),
      };

      const fixUrl = `https://github.com/${repo}/commit/${fixed}`;
      const issues: GroundTruthIssue[] = target.hunks.map((h) => ({
        type: CATEGORY,
        severity: 'medium',
        location: { file: target.path, line_start: h.line_start, line_end: Math.min(h.line_end, fileLines.length) },
        description: `Wrong behaviour corrected upstream by ${fixUrl}`,
        fix_available: true,
      }));

      const difficulty: Difficulty = fileLines.length < 120 ? 3 : fileLines.length < 300 ? 4 : 5;
      const sample: CorpusSample = {
        id: `defects-${CATEGORY}-${String(nextId++).padStart(3, '0')}`,
        domain: 'defects',
        category: CATEGORY,
        language: 'python',
        difficulty,
        files: [{ path: target.path, content: text }],
        ground_truth: { issues, false_positives: [] },
        metadata: {
          source: `bugsinpy:${project}/${bugId}@${buggy.slice(0, 12)}`,
          sourcing_method: 'historical_bugfix',
          human_verified: false,
          verification_date: IMPORT_DATE,
          verified_by: VERIFIED_BY,
          license,
          source_url: fixUrl,
        },
        fix: {
          files: [{ path: target.path, content: applied.text }],
          location: { file: target.path, ...landed },
          summary,
        },
      };
      recordSample(report, sample, writeSample(options.corpusDir, sample));
      taken++;
    }
  }

  updateManifest(options.corpusDir, [{ domain: 'defects', category: CATEGORY }]);
  return report;
}
