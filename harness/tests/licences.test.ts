/**
 * Code copied from other projects travels with those projects' licence files.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadCorpusFromDirectory } from '../src/corpus/loader.js';

const CORPUS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'corpus', 'v0.1');
const LICENCES = path.join(CORPUS, 'licenses');

const projects = new Set(
  loadCorpusFromDirectory(CORPUS)
    .map((s) => s.metadata as { license?: string; source_url?: string })
    .filter((m) => m.license && m.source_url?.startsWith('https://github.com/'))
    .map((m) => m.source_url!.split('/').slice(3, 5).join('__')),
);

describe('licence files of copied code', () => {
  it('there is one for every project a sample was copied from', () => {
    const missing = [...projects].filter((p) => !fs.existsSync(path.join(LICENCES, `${p}.txt`)));
    expect(missing).toEqual([]);
  });

  it('there is none for a project no sample comes from', () => {
    const extra = fs.readdirSync(LICENCES).filter((f) => f.endsWith('.txt') && !projects.has(f.slice(0, -4)));
    expect(extra).toEqual([]);
  });

  it('each holds text, under a line saying where it was copied from', () => {
    for (const project of projects) {
      const text = fs.readFileSync(path.join(LICENCES, `${project}.txt`), 'utf-8');
      expect(text.split('\n')[0]).toContain(`https://github.com/${project.replace('__', '/')}`);
      expect(text.length).toBeGreaterThan(300);
    }
  });
});
