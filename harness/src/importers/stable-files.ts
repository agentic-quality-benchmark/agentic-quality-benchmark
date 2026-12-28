/**
 * Importer: clean samples from long-unchanged files of real projects.
 *
 * The real bugs in the corpus had no clean counterparts, so the fabrication
 * rate said nothing about real code. This importer adds files from the same
 * projects, in the same languages, that have no known defect.
 *
 * The evidence for "no known defect" is in the snapshot written by
 * `corpus/tools/fetch_stable_files.py`: the file is the same git blob at the
 * commit a bug of that project was taken from and on the project's default
 * branch at least two years later. The importer checks the blob id of what it
 * fetches against the snapshot, so a sample is exactly that file.
 *
 * It is evidence and not proof. A finding on such a sample is counted as a
 * fabrication, and now and then it will be a real defect nobody had found.
 *
 * Files whose path names a security concern (auth, sessions, crypto,
 * escaping, permissions, secrets) go to the security domain, the rest to defects.
 *
 * Rows with `domain: "security"` are files of the projects whose published
 * security fixes are in the corpus. Their advisories are too recent for "two
 * years later" to exist, so the evidence is turned round: the file is the same
 * blob two years before the vulnerable commit, at that commit, and on the
 * default branch on the day the snapshot was written.
 *
 * The importer only adds. A sample already in the corpus keeps its id and counts
 * towards the quota and the per-project limit; a new one takes the next free id.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import type { CorpusSample, Language } from '../types.js';
import { IMPORT_DATE, newReport, recordSample, shortHash, updateManifest, writeSample } from './common.js';
import type { ImportReport } from './common.js';
import { PERMISSIVE_LICENSES } from './swe-tasks.js';

export interface StableFile {
  repo: string;
  language: 'rust' | 'typescript' | 'python' | 'go' | 'java' | 'javascript';
  license: string | null;
  path: string;
  /** Git blob id of the file, equal at both commits */
  blob: string;
  bytes: number;
  base_commit: string;
  base_date: string;
  until_commit: string;
  until_date: string;
  /** Set on a file listed beside a published security fix: it goes to this domain */
  domain?: 'security';
  /** For such a file: the commit, at least two years before `base_commit`, from which it is unchanged */
  since_commit?: string;
  since_date?: string;
}

type Target = 'defects' | 'security';
/** What a file is counted against: a domain's quota, or the quota of files beside security fixes */
type Pool = Target | 'advisory';
type Quota = Partial<Record<StableFile['language'], number>>;

export interface StableFilesImportOptions {
  /** Directory holding `stable-files.jsonl` */
  sourceDir: string;
  corpusDir: string;
  cacheDir?: string;
  /** Clean samples wanted per language, per domain */
  quota?: Partial<Record<Target, Quota>>;
  /** Clean samples wanted per language from the projects of the published security fixes */
  advisoryQuota?: Quota;
  /**
   * Most files taken from one project, per domain and language (see DEFAULT_MAX_PER_REPO).
   * A number applies to every domain and language.
   */
  maxPerRepo?: number | Partial<Record<Target, Quota>>;
  minFileLines?: number;
  maxFileLines?: number;
  /** Fewest days the file must have stayed unchanged (default 730) */
  minStableDays?: number;
  firstId?: number;
  fetchText?: (url: string) => Promise<string | null>;
}

export const DEFAULT_QUOTA: Record<Target, Quota> = {
  // TypeScript and Rust in proportion to the real bugs (200 and 109, a quarter each). Python has
  // 74 real bugs and gets half as many clean files, because few of its projects give any.
  defects: { typescript: 50, rust: 28, python: 40 },
  // Only languages in which the security domain also holds flawed samples.
  security: { typescript: 8, python: 4 },
};

/** Beside the published security fixes: the most clean files per language. The fixes in the corpus cap it further. */
export const DEFAULT_ADVISORY_QUOTA: Quota = { typescript: 18, python: 16, go: 12, java: 7, javascript: 5, rust: 2 };

/** Most files from one project where no limit is set for the domain and language. */
export const BASE_PER_REPO = 4;

/**
 * A limit above BASE_PER_REPO holds only for a project with that many flawed samples of the
 * same domain and language in the corpus: a project never gives more clean files than
 * max(BASE_PER_REPO, its flawed samples).
 */
export const DEFAULT_MAX_PER_REPO: Record<Target, Quota> = {
  defects: { python: 10 },
  security: { typescript: 3, python: 3, go: 3, java: 3, javascript: 3, rust: 3 },
};

const TARGETS = ['defects', 'security'] as const;

const SECURITY_PATH =
  /(^|[^a-z])(auth|authn|authz|oauth|jwt|password|passwd|credential|credentials|session|sessions|cookie|cookies|csrf|crypto|cipher|encrypt|decrypt|hmac|signature|sanitize|sanitizer|escape|escaping|permission|permissions|acl|secret|secrets)([^a-z]|$)/;

// Keep in step with ADVISORY_WORDS in corpus/tools/fetch_stable_files.py.
const ADVISORY_PATH = new RegExp(
  SECURITY_PATH.source.replace(
    '|secrets)',
    '|secrets|valid|validate|validator|validators|validation|guard|guards|token|tokens|login|signin' +
      '|sanitise|sanitiser|sanitization|xss|redirect|redirects|upload|uploads|tls|cert|certs|certificate|certificates|security)',
  ),
);

const GENERATED = /@generated|DO NOT EDIT|auto-?generated|generated by /i;

const VERIFIED_BY = ['upstream:project-history', 'importer:stable-files-v1'];

/** The id git gives a file's content. */
export function gitBlobId(content: string): string {
  const body = Buffer.from(content, 'utf-8');
  return createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
}

function pathWords(filePath: string): string {
  return filePath.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
}

export function isSecurityPath(filePath: string): boolean {
  return SECURITY_PATH.test(pathWords(filePath));
}

/** The path rule for files listed beside security fixes. */
export function isAdvisoryPath(filePath: string): boolean {
  return ADVISORY_PATH.test(pathWords(filePath));
}

function daysBetween(first: string, second: string): number {
  return Math.round((Date.parse(second) - Date.parse(first)) / 86_400_000);
}

export function readStableFiles(sourceDir: string): StableFile[] {
  const file = path.join(sourceDir, 'stable-files.jsonl');
  if (!fs.existsSync(file)) throw new Error(`No stable-files.jsonl in ${sourceDir}`);
  return fs.readFileSync(file, 'utf-8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as StableFile);
}

interface Existing {
  /** Id of each stable-file sample in the corpus, by `metadata.source` */
  ids: Map<string, { id: string; language: string; advisory: boolean }>;
  /** Every sample number in use in the category */
  used: Set<number>;
  /** Flawed samples per `language:repo` */
  flawed: Map<string, number>;
}

/** What the corpus already holds in one domain. */
function readExisting(corpusDir: string, target: Target): Existing {
  const existing: Existing = { ids: new Map(), used: new Set(), flawed: new Map() };
  const domainDir = path.join(corpusDir, target);
  if (!fs.existsSync(domainDir)) return existing;
  for (const category of fs.readdirSync(domainDir).sort()) {
    const folder = path.join(domainDir, category);
    if (!fs.statSync(folder).isDirectory()) continue;
    for (const name of fs.readdirSync(folder).filter((f) => f.endsWith('.json')).sort()) {
      const sample = JSON.parse(fs.readFileSync(path.join(folder, name), 'utf-8')) as CorpusSample;
      const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\//.exec(sample.metadata.source_url ?? '');
      if (repo && sample.ground_truth.issues.length > 0) {
        const key = `${sample.language}:${repo[1]}`;
        existing.flawed.set(key, (existing.flawed.get(key) ?? 0) + 1);
      }
      if (category !== 'adversarial-negatives') continue;
      const number = /-(\d+)$/.exec(sample.id);
      if (number) existing.used.add(Number(number[1]));
      if (sample.metadata.source.startsWith('stable-file:')) existing.ids.set(sample.metadata.source, { id: sample.id, language: sample.language, advisory: Boolean(sample.metadata.unchanged_since) });
    }
  }
  return existing;
}

function sourceOf(row: StableFile): string {
  return `stable-file:${row.repo}:${row.path}@${row.base_commit.slice(0, 12)}`;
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

export async function importStableFiles(options: StableFilesImportOptions): Promise<ImportReport> {
  const rows = readStableFiles(options.sourceDir);
  const cacheDir = options.cacheDir ?? path.join(os.tmpdir(), 'aqb-stable-files-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const fetchText = options.fetchText ?? defaultFetch;
  const maxPerRepo = options.maxPerRepo ?? DEFAULT_MAX_PER_REPO;
  const minFileLines = options.minFileLines ?? 40;
  const maxFileLines = options.maxFileLines ?? 800;
  const minStableDays = options.minStableDays ?? 730;
  const quota: Record<Target, Quota> = {
    defects: options.quota?.defects ?? DEFAULT_QUOTA.defects,
    security: options.quota?.security ?? DEFAULT_QUOTA.security,
  };

  const report = newReport('stable-files');
  const reject = (row: StableFile, reason: string): null => {
    report.rejected.push({ item: `${row.repo}:${row.path}`, reason });
    return null;
  };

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

  const load = async (row: StableFile): Promise<string | null> => {
    if (!row.license || !PERMISSIVE_LICENSES.has(row.license)) return reject(row, 'licence does not allow redistribution');
    const stableDays = row.domain ? daysBetween(row.since_date ?? row.base_date, row.base_date) : daysBetween(row.base_date, row.until_date);
    if (stableDays < minStableDays || row.until_date < row.base_date) return reject(row, 'unchanged for too short a time');
    if (row.domain && !isAdvisoryPath(row.path)) return reject(row, 'path names no security concern');
    const text = await cachedFetch(`https://raw.githubusercontent.com/${row.repo}/${row.base_commit}/${row.path}`);
    if (text === null) return reject(row, 'file not found at the recorded commit');
    if (gitBlobId(text) !== row.blob) return reject(row, 'fetched file is not the blob the snapshot records');
    const lines = text.split('\n');
    if (lines.length < minFileLines) return reject(row, 'file is too short');
    if (lines.length > maxFileLines) return reject(row, 'file is too long');
    if (lines.some((l) => l.length > 400)) return reject(row, 'file has a line over 400 characters');
    if (text.includes('\r')) return reject(row, 'file has carriage returns');
    if (GENERATED.test(lines.slice(0, 15).join('\n'))) return reject(row, 'file is generated');
    return text;
  };

  const existing: Record<Target, Existing> = {
    defects: readExisting(options.corpusDir, 'defects'),
    security: readExisting(options.corpusDir, 'security'),
  };
  const inCorpus = (row: StableFile): Target | null =>
    TARGETS.find((target) => existing[target].ids.has(sourceOf(row))) ?? null;
  const limitFor = (target: Target, language: StableFile['language'], repo: string): number => {
    const limit = typeof maxPerRepo === 'number' ? maxPerRepo : maxPerRepo[target]?.[language] ?? BASE_PER_REPO;
    const flawed = existing[target].flawed.get(`${language}:${repo}`) ?? 0;
    return Math.min(limit, Math.max(BASE_PER_REPO, flawed));
  };

  const accepted: Record<Target, CorpusSample[]> = { defects: [], security: [] };
  const languages = [...new Set(rows.map((r) => r.language))].sort();

  const fixesIn = (language: string): number =>
    [...existing.security.flawed].filter(([key]) => key.startsWith(`${language}:`)).reduce((sum, [, n]) => sum + n, 0);
  for (const language of languages) {
    const left: Record<Pool, number> = {
      defects: quota.defects[language] ?? 0,
      security: quota.security[language] ?? 0,
      // Never more clean files beside the fixes than there are fixes of that language in the corpus
      advisory: Math.min((options.advisoryQuota ?? DEFAULT_ADVISORY_QUOTA)[language] ?? 0, fixesIn(language)),
    };
    const open = (): boolean => left.defects + left.security + left.advisory > 0;
    const byRepo = new Map<string, StableFile[]>();
    for (const row of rows.filter((r) => r.language === language)) {
      const list = byRepo.get(row.repo) ?? [];
      list.push(row);
      byRepo.set(row.repo, list);
    }
    const repos = [...byRepo.keys()].sort();
    // Files already in the corpus first, then by path.
    const order = (row: StableFile): string => `${inCorpus(row) ? 0 : 1}:${row.path}`;
    for (const list of byRepo.values()) list.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));

    const taken = new Map<string, Record<Target, number>>();
    const takenFrom = (repo: string): Record<Target, number> => {
      if (!taken.has(repo)) taken.set(repo, { defects: 0, security: 0 });
      return taken.get(repo) as Record<Target, number>;
    };
    // A sample in the corpus whose file the snapshot no longer lists still holds its place.
    const listed = new Set(rows.map(sourceOf));
    for (const target of TARGETS) {
      for (const [source, sample] of existing[target].ids) {
        if (listed.has(source) || sample.language !== language) continue;
        takenFrom(source.split(':')[1])[target]++;
        const pool: Pool = sample.advisory ? 'advisory' : target;
        left[pool] = Math.max(0, left[pool] - 1);
      }
    }

    // One file per project and round, so that no project dominates.
    const hasFix = (repo: string): boolean =>
      [...existing.security.flawed.keys()].some((key) => key.toLowerCase().endsWith(`:${repo.toLowerCase()}`));
    for (let progress = true; progress && open(); ) {
      progress = false;
      for (const repo of repos) {
        const list = byRepo.get(repo) ?? [];
        const limit = { defects: limitFor('defects', language, repo), security: limitFor('security', language, repo) };
        const count = takenFrom(repo);
        if (count.defects + count.security >= Math.max(limit.defects, limit.security)) continue;
        while (list.length > 0 && open()) {
          const row = list.shift() as StableFile;
          const target: Target = row.domain ?? inCorpus(row) ?? (isSecurityPath(row.path) && left.security > 0 ? 'security' : 'defects');
          const pool: Pool = row.domain ? 'advisory' : target;
          // A file beside a security fix is kept only while that fix is a sample in the corpus
          if (row.domain && !hasFix(repo)) continue;
          if (left[pool] === 0 || count[target] >= limit[target]) continue;
          const text = await load(row);
          if (text === null) continue;
          accepted[target].push(toSample(row, text, target));
          left[pool]--;
          count[target]++;
          progress = true;
          break;
        }
      }
    }
  }

  for (const target of TARGETS) {
    accepted[target].sort((a, b) => (a.metadata.source < b.metadata.source ? -1 : a.metadata.source > b.metadata.source ? 1 : 0));
    const { ids, used } = existing[target];
    const numbers = [...ids.values()].map(({ id }) => Number(id.slice(id.lastIndexOf('-') + 1)));
    let nextId = Math.max(options.firstId ?? 201, ...numbers.map((n) => n + 1));
    for (const sample of accepted[target]) {
      const kept = ids.get(sample.metadata.source)?.id;
      if (!kept) while (used.has(nextId)) nextId++;
      sample.id = kept ?? `${target}-adversarial-negatives-${String(nextId++).padStart(3, '0')}`;
      recordSample(report, sample, writeSample(options.corpusDir, sample));
    }
  }

  updateManifest(options.corpusDir, []);
  return report;
}

function toSample(row: StableFile, text: string, target: Target): CorpusSample {
  return {
    id: '',
    domain: target,
    category: 'adversarial-negatives',
    language: row.language as Language,
    difficulty: 3,
    files: [{ path: row.path, content: text }],
    ground_truth: { issues: [], false_positives: [] },
    metadata: {
      source: sourceOf(row),
      sourcing_method: 'adversarial_negative',
      human_verified: false,
      verification_date: IMPORT_DATE,
      verified_by: VERIFIED_BY,
      license: row.license as string,
      source_url: `https://github.com/${row.repo}/blob/${row.base_commit}/${row.path}`,
      source_date: row.base_date,
      ...(row.since_date ? { unchanged_since: row.since_date } : {}),
      unchanged_until: row.until_date,
    },
  };
}
