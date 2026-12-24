/**
 * Shared pieces for corpus importers.
 *
 * An importer turns a public, labelled dataset into AQB samples. Two rules
 * apply to every importer:
 *
 *   1. Deterministic: the same source gives byte-identical samples, so a
 *      re-run is a no-op and a diff shows only what really changed.
 *   2. No answers in the code: labels that the source carries in file names,
 *      identifiers or comments are removed, and a sample that still names
 *      its own defect is rejected, not emitted.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import type { CorpusSample } from '../types.js';

/** Date written into `verification_date` for imported samples: the import format date, not "today". */
export const IMPORT_DATE = '2026-12-23';

export interface ImportReport {
  source: string;
  written: number;
  unchanged: number;
  by_category: Record<string, { defect: number; clean: number }>;
  rejected: Array<{ item: string; reason: string }>;
}

export function newReport(source: string): ImportReport {
  return { source, written: 0, unchanged: 0, by_category: {}, rejected: [] };
}

/** Short stable hex digest of a string. */
export function shortHash(text: string, length = 8): string {
  return createHash('sha256').update(text).digest('hex').slice(0, length);
}

/** Where a sample lives: <corpus>/<domain>/<category>/<id>.json */
export function samplePath(corpusDir: string, sample: CorpusSample): string {
  return path.join(corpusDir, sample.domain, sample.category, `${sample.id}.json`);
}

/** Serialise a sample the way the corpus stores it. */
export function serialiseSample(sample: CorpusSample): string {
  return JSON.stringify(sample, null, 2) + '\n';
}

/** Write a sample if its content changed. Returns true when the file was written. */
export function writeSample(corpusDir: string, sample: CorpusSample): boolean {
  const file = samplePath(corpusDir, sample);
  const text = serialiseSample(sample);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf-8') === text) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf-8');
  return true;
}

export function recordSample(report: ImportReport, sample: CorpusSample, written: boolean): void {
  const clean = sample.metadata.sourcing_method === 'adversarial_negative';
  const key = `${sample.domain}/${clean ? sample.metadata.mimics ?? sample.category : sample.category}`;
  const row = (report.by_category[key] ??= { defect: 0, clean: 0 });
  if (clean) row.clean++;
  else row.defect++;
  if (written) report.written++;
  else report.unchanged++;
}

/**
 * Add categories to the corpus manifest and refresh its sample counts from
 * the files on disk. Keeps the manifest's CRLF line endings.
 */
export function updateManifest(corpusDir: string, categories: Array<{ domain: string; category: string }>): void {
  const file = path.join(corpusDir, 'manifest.json');
  const raw = fs.readFileSync(file, 'utf-8');
  const manifest = JSON.parse(raw) as {
    domains: Record<string, { categories: string[]; current_samples: number }>;
    total_current_samples: number;
  };

  for (const { domain, category } of categories) {
    const entry = manifest.domains[domain];
    if (!entry) throw new Error(`Manifest has no domain "${domain}"`);
    if (!entry.categories.includes(category)) entry.categories.push(category);
  }

  let total = 0;
  for (const [domain, entry] of Object.entries(manifest.domains)) {
    const dir = path.join(corpusDir, domain);
    const count = fs.existsSync(dir) ? countJson(dir) : 0;
    entry.current_samples = count;
    total += count;
  }
  manifest.total_current_samples = total;

  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2).replace(/\n/g, eol) + eol, 'utf-8');
}

function countJson(dir: string): number {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) n += countJson(path.join(dir, entry.name));
    else if (entry.isFile() && entry.name.endsWith('.json')) n++;
  }
  return n;
}

/** Words that would tell a reader what the sample is, if they survived in its code. */
const TELLTALE = /\b(bad|good)[A-Za-z0-9_]*|flaw|\bfix(ed|es)?\b|\bcwe\b|cwe[-_]?\d+|juliet|test_?case|vulnerab|incidental|\bbugs?\b|bugsinpy/i;

/** The first telltale word in the text, or null. */
export function findTelltale(text: string): string | null {
  const match = TELLTALE.exec(text);
  return match ? match[0] : null;
}
