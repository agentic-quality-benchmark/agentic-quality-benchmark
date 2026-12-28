import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CWE_CATEGORY, DEFAULT_OVERRIDES, applyOverride, categoryOf, changesOf, findGiveaway, isIncidentalChange, isIncidentalPath,
  isTestPath, labelChanges, languageOf, readOverrides,
} from '../src/importers/advisories.js';
import type { Language } from '../src/types.js';
import { PERMISSIVE_LICENSES } from '../src/importers/swe-tasks.js';
import { loadCorpusFromDirectory } from '../src/corpus/loader.js';
import { DOMAIN_ISSUE_TYPES } from '../src/issue-types.js';

const CORPUS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../corpus/v0.1');

// ─── Small rules ────────────────────────────────────────────────────────────

describe('categoryOf', () => {
  it('maps a CWE to a category the corpus has and the type that category uses', () => {
    expect(categoryOf(['CWE-79'])).toEqual({ category: 'xss', type: 'CWE-79' });
    expect(categoryOf(['CWE-36'])).toEqual({ category: 'path-traversal', type: 'CWE-22' });
    expect(categoryOf(['CWE-20', 'CWE-918'])).toEqual({ category: 'ssrf', type: 'CWE-918' });
  });

  it('is null for a CWE without a category and for an advisory that names two categories', () => {
    expect(categoryOf(['CWE-400'])).toBeNull();
    expect(categoryOf([])).toBeNull();
    expect(categoryOf(['CWE-79', 'CWE-89'])).toBeNull();
    // a race or memory error next to an injection label: the label is not trusted
    expect(categoryOf(['CWE-77', 'CWE-362'])).toBeNull();
  });

  it('only uses categories of the committed manifest and types of the security vocabulary', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(CORPUS_ROOT, 'manifest.json'), 'utf-8'));
    for (const { category, type } of Object.values(CWE_CATEGORY)) {
      expect(manifest.domains.security.categories).toContain(category);
      expect(DOMAIN_ISSUE_TYPES.security).toContain(type);
    }
  });
});

describe('file rules', () => {
  it('knows the six languages and leaves out declarations and minified files', () => {
    expect(['a.ts', 'a.tsx', 'a.mjs', 'a.py', 'a.go', 'A.java', 'a.rs'].map(languageOf))
      .toEqual(['typescript', 'typescript', 'javascript', 'python', 'go', 'java', 'rust']);
    expect(['a.d.ts', 'a.min.js', 'a.rb', 'pom.xml'].map(languageOf)).toEqual([null, null, null, null]);
  });

  it('tells tests and incidental files from source', () => {
    for (const p of ['tests/a.py', 'pkg/test_a.py', 'a_test.go', 'src/a.test.ts', 'src/test/java/ATest.java', 'src/__tests__/a.js']) {
      expect(isTestPath(p), p).toBe(true);
    }
    for (const p of ['CHANGELOG.md', 'docs/a.rst', 'Cargo.lock', 'go.sum', 'package-lock.json', '.changeset/x.md']) {
      expect(isIncidentalPath(p), p).toBe(true);
    }
    for (const p of ['src/a.py', 'package.json', 'Cargo.toml', 'pom.xml', 'src/latest.ts', 'src/contest.go']) {
      expect(isTestPath(p) || isIncidentalPath(p), p).toBe(false);
    }
  });
});

describe('findGiveaway', () => {
  const lines = ['a', 'b', 'c', '# exploitable when name is absolute', ...Array(20).fill('x'), 'end'];

  it('finds an advisory id anywhere in the path or the text', () => {
    expect(findGiveaway('src/cve-2024-12345.py', ['x'], [])).toBe('cve-2024-12345');
    expect(findGiveaway('a.py', ['x', '# see GHSA-abcd-1234-wxyz'], [])).toBe('GHSA-abcd-1234-wxyz');
  });

  it('finds a giveaway word only near a changed line', () => {
    expect(findGiveaway('a.py', lines, [{ line_start: 6, line_end: 6 }])).toBe('exploit');
    expect(findGiveaway('a.py', lines, [{ line_start: 20, line_end: 21 }])).toBeNull();
    expect(findGiveaway('a.py', ['ok'], [{ line_start: 1, line_end: 1 }])).toBeNull();
  });
});

// ─── Which changed lines become ground truth ────────────────────────────────

/** A diff of one file `f`, and the labels the rules give it. */
function labelsOf(language: Language, file: string[], ...diff: string[]): Array<[number, number]> {
  const patch = ['--- a/f', '+++ b/f', ...diff, ''].join('\n');
  return labelChanges(language, changesOf(patch, 'f'), file).map((l) => [l.line_start, l.line_end]);
}

describe('changesOf', () => {
  it('splits a hunk into its runs of changed lines, with pre-fix line numbers', () => {
    const patch = ['--- a/f', '+++ b/f', '@@ -3,5 +3,6 @@', ' c', '-d', '+D', ' e', '+new', ' f', '-g', '@@ -20,0 +21,1 @@', '+tail', ''].join('\n');
    expect(changesOf(patch, 'f')).toEqual([
      { hunk: 0, at: 4, removed: [{ line: 4, text: 'd' }], added: ['D'] },
      { hunk: 0, at: 6, removed: [], added: ['new'] },
      { hunk: 0, at: 7, removed: [{ line: 7, text: 'g' }], added: [] },
      { hunk: 1, at: 21, removed: [], added: ['tail'] },
    ]);
    expect(changesOf(patch, 'other')).toEqual([]);
  });
});

describe('isIncidentalChange', () => {
  const only = (language: Language, removed: string[], added: string[]) =>
    isIncidentalChange(language, { removed: removed.map((text, i) => ({ line: i + 1, text })), added });

  it('is true for imports, comments, log lines and blank lines', () => {
    expect(only('python', [], ['import pathlib', ''])).toBe(true);
    expect(only('go', [], ['\t"net/url"'])).toBe(true);
    expect(only('rust', ['use std::fs;'], ['use std::{fs, path::Path};'])).toBe(true);
    expect(only('typescript', [], ['  isChildPath,'])).toBe(true);
    expect(only('python', ['# old note'], ['# new note', 'import re'])).toBe(true);
    expect(only('typescript', [' * @param a'], ['  // b', ' */'])).toBe(true);
    expect(only('python', [], ['    logger.warning("refused %s", name)'])).toBe(true);
    expect(only('go', [], ['\tlogrus.Debug(resize.Args)'])).toBe(true);
    expect(only('java', [''], [])).toBe(true);
  });

  it('is false as soon as one line is code', () => {
    expect(only('python', [], ['import pathlib', 'x = 1'])).toBe(false);
    expect(only('go', [], ['*p = 1'])).toBe(false);
    expect(only('go', [], ['\tlogger := log.FromContext(ctx)'])).toBe(false);
    expect(only('python', ['# import custom instantiator'], ['    if path not in ALLOWED:'])).toBe(false);
  });
});

describe('labelChanges', () => {
  const GO = ['package web', '', 'func Target(next string) string {', '\tif next == "" {', '\t\tnext = "/"', '\t}', '\t// done', '\treturn next', '}', ''];

  it('labels a replaced run with exactly the lines it removes', () => {
    expect(labelsOf('go', GO, '@@ -3,6 +3,6 @@', ' func Target(next string) string {', '-\tif next == "" {', '-\t\tnext = "/"', '+\tif !ok(next) {', '+\t\tnext = "/"', ' \t}', ' \t// done', ' \treturn next'))
      .toEqual([[4, 5]]);
  });

  it('leaves comments, imports and blank lines off either end of the label', () => {
    expect(labelsOf('go', GO, '@@ -6,3 +6,2 @@', ' \t}', '-\t// done', '-\treturn next', '+\treturn clean(next)')).toEqual([[8, 8]]);
    expect(labelsOf('python', ['import os', 'x = os.sep', ''], '@@ -1,2 +1,2 @@', '-import os', '-x = os.sep', '+import os, re', '+x = "/"')).toEqual([[2, 2]]);
  });

  it('gives no label to an added helper or check when the fix also replaces code', () => {
    expect(labelsOf('go', GO,
      '@@ -1,3 +1,7 @@', ' package web', ' ', '+func ok(s string) bool {', '+\treturn s != ""', '+}', '+', ' func Target(next string) string {',
      '@@ -8,1 +12,1 @@', '-\treturn next', '+\treturn clean(next)')).toEqual([[8, 8]]);
  });

  it('labels a check added in a body with the statement it went in front of', () => {
    expect(labelsOf('go', GO, '@@ -6,3 +6,6 @@', ' \t}', '+\tif bad(next) {', '+\t\treturn "/"', '+\t}', ' \t// done', ' \treturn next')).toEqual([[8, 8]]);
  });

  it('labels a line added at the end of a block with the statement before it', () => {
    expect(labelsOf('go', GO, '@@ -5,2 +5,3 @@', ' \t\tnext = "/"', '+\t\tflag(next)', ' \t}')).toEqual([[5, 5]]);
  });

  it('gives no label to a new function, constant or method, and needs a class body in Java', () => {
    expect(labelsOf('go', GO, '@@ -1,3 +1,7 @@', ' package web', ' ', '+func ok(s string) bool {', '+\treturn s != ""', '+}', '+', ' func Target(next string) string {')).toEqual([]);
    expect(labelsOf('python', ['A = 1', '', 'def f():', '    return A', ''], '@@ -1,2 +1,3 @@', ' A = 1', '+ALLOWED = {"x"}', ' ')).toEqual([]);
    const java = ['class A {', '    String m() {', '        return message;', '    }', '}', ''];
    expect(labelsOf('java', java, '@@ -4,2 +4,6 @@', '     }', '+', '+    public String toString() {', '+        return "";', '+    }', ' }')).toEqual([]);
    expect(labelsOf('java', java, '@@ -2,2 +2,3 @@', '     String m() {', '+        check(message);', '         return message;')).toEqual([[3, 3]]);
  });

  it('treats code put in place of a comment as an addition', () => {
    const py = ['def load(path):', '    if path is not None:', '        # import it', '        module, name = path.rsplit(".", 1)', ''];
    expect(labelsOf('python', py, '@@ -2,3 +2,4 @@', '     if path is not None:', '-        # import it', '+        if path not in ALLOWED:', '+            raise ValueError(path)', '         module, name = path.rsplit(".", 1)'))
      .toEqual([[4, 4]]);
  });
});

describe('applyOverride', () => {
  const labels = [{ line_start: 4, line_end: 6, hunk: 0 }, { line_start: 20, line_end: 20, hunk: 1 }];
  const entry = { id: 'security-xss-401', reason: 'r', reviewed: 'language-model, 2026-12-26' };

  it('drops, moves and adds labels by their line range', () => {
    expect(applyOverride(labels, { ...entry, drop_issues: [[20, 20]], move: [{ from: [4, 6], to: [5, 5] }], add_issues: [[2, 2]] }, 'G'))
      .toEqual([{ line_start: 2, line_end: 2, hunk: 0 }, { line_start: 5, line_end: 5, hunk: 0 }]);
    expect(labels[0]).toEqual({ line_start: 4, line_end: 6, hunk: 0 });
  });

  it('throws when the range is not a label the rules gave', () => {
    expect(() => applyOverride(labels, { ...entry, drop_issues: [[4, 5]] }, 'GHSA-x')).toThrow('Override for GHSA-x names a label at 4-5');
  });
});

// ─── The committed corpus ───────────────────────────────────────────────────

describe('published security fixes in the committed corpus', () => {
  const samples = loadCorpusFromDirectory(CORPUS_ROOT).filter((s) => s.metadata.source.startsWith('ghsa:'));
  const manifest = JSON.parse(fs.readFileSync(path.join(CORPUS_ROOT, 'manifest.json'), 'utf-8'));

  const overrides = readOverrides(DEFAULT_OVERRIDES);
  const ghsaOf = (s: (typeof samples)[number]) => /GHSA(-[0-9a-z]{4}){3}/.exec(s.metadata.source)![0];

  it('holds 40 to 70 of them, over at least four languages, at most three per project and twenty per language or category', () => {
    expect(samples.length).toBeGreaterThanOrEqual(40);
    expect(samples.length).toBeLessThanOrEqual(70);
    const count = (key: (s: (typeof samples)[number]) => string) => {
      const out = new Map<string, number>();
      for (const s of samples) out.set(key(s), (out.get(key(s)) ?? 0) + 1);
      return out;
    };
    const languages = count((s) => s.language);
    expect(languages.size).toBeGreaterThanOrEqual(4);
    expect(Math.max(...languages.values())).toBeLessThanOrEqual(20);
    expect(Math.max(...count((s) => s.category).values())).toBeLessThanOrEqual(20);
    expect(Math.max(...count((s) => s.metadata.source_url!.split('/').slice(3, 5).join('/').toLowerCase()).values())).toBeLessThanOrEqual(3);
  });

  it('gives every one a CWE type of its category, a severity, and issue lines inside the file', () => {
    for (const s of samples) {
      expect(s.domain, s.id).toBe('security');
      expect(manifest.domains.security.categories, s.id).toContain(s.category);
      expect(s.files, s.id).toHaveLength(1);
      const lines = s.files[0].content.split('\n');
      expect(lines.length, s.id).toBeLessThanOrEqual(800);
      expect(s.files[0].content.includes('\r'), s.id).toBe(false);
      expect(s.ground_truth.issues.length, s.id).toBeGreaterThanOrEqual(1);
      expect(s.ground_truth.issues.length, s.id).toBeLessThanOrEqual(3);
      for (const issue of s.ground_truth.issues) {
        expect(issue.type, s.id).toMatch(/^CWE-\d+$/);
        expect(Object.values(CWE_CATEGORY), s.id).toContainEqual({ category: s.category, type: issue.type });
        expect(issue.location.file, s.id).toBe(s.files[0].path);
        expect(issue.location.line_start, s.id).toBeGreaterThanOrEqual(1);
        expect(issue.location.line_end, s.id).toBeGreaterThanOrEqual(issue.location.line_start);
        expect(issue.location.line_end, s.id).toBeLessThanOrEqual(lines.length);
        expect(issue.location.line_end - issue.location.line_start, s.id).toBeLessThan(15);
        expect(issue.description, s.id).toBe(`Vulnerability corrected upstream by ${s.metadata.source_url}`);
      }
    }
  });

  it('records licence, fix commit, date and provenance for every one', () => {
    for (const s of samples) {
      expect(PERMISSIVE_LICENSES.has(s.metadata.license!), s.id).toBe(true);
      expect(s.metadata.source, s.id).toMatch(/^ghsa:GHSA(-[0-9a-z]{4}){3}@[0-9a-f]{12}$/);
      expect(s.metadata.source_url, s.id).toMatch(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/commit\/[0-9a-f]{40}$/);
      expect(s.metadata.source_date, s.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(s.metadata).toMatchObject({ sourcing_method: 'historical_bugfix', human_verified: false });
      expect(s.metadata.verified_by.slice(0, 2), s.id).toEqual(['upstream:github-advisory-database', 'importer:advisories-v1']);
    }
  });

  it('carries the fixed file for every one, different from the file shown, with the fix inside it', () => {
    for (const s of samples) {
      expect(s.fix, s.id).toBeDefined();
      expect(s.fix!.files, s.id).toHaveLength(1);
      expect(s.fix!.files[0].path, s.id).toBe(s.files[0].path);
      expect(s.fix!.files[0].content, s.id).not.toBe(s.files[0].content);
      const fixedLines = s.fix!.files[0].content.split('\n').length;
      expect(s.fix!.location.line_start, s.id).toBeGreaterThanOrEqual(1);
      expect(s.fix!.location.line_end, s.id).toBeLessThanOrEqual(fixedLines);
    }
  });

  it('marks all 53 samples as having labels a language model reviewed, under the ids they were reviewed with', () => {
    const reviewed = samples.filter((s) => s.metadata.verified_by.includes('review:language-model'));
    expect(reviewed).toHaveLength(53);
    expect(samples).toHaveLength(53);
    for (const s of samples) {
      const entry = overrides[ghsaOf(s)];
      expect(s.metadata.verified_by.length, s.id).toBe(entry ? 3 : 2);
      if (entry) expect(s.id).toBe(entry.id);
      expect(s.metadata.human_verified, s.id).toBe(false);
    }
  });

  it('accepts other places for the weakness in four samples, each inside the file shown', () => {
    const withOthers = samples.filter((s) => s.ground_truth.issues.some((i) => i.also_at));
    expect(withOthers.map((s) => s.id).sort()).toEqual([
      'security-path-traversal-402', 'security-path-traversal-404', 'security-path-traversal-426', 'security-xss-407',
    ]);
    for (const s of withOthers) {
      const lines = s.files[0].content.split('\n').length;
      for (const place of s.ground_truth.issues.flatMap((i) => i.also_at ?? [])) {
        expect(place.file, s.id).toBe(s.files[0].path);
        expect(place.line_end, s.id).toBeLessThanOrEqual(lines);
      }
    }
  });

  it('holds none of the 13 advisories the review left out, and gives their ids to no other sample', () => {
    const dropped = Object.entries(overrides).filter(([, e]) => e.drop);
    expect(Object.keys(overrides)).toHaveLength(66);
    expect(dropped).toHaveLength(13);
    const ids = new Map(samples.map((s) => [s.id, ghsaOf(s)]));
    for (const [ghsa, entry] of dropped) {
      expect(ids.has(entry.id), entry.id).toBe(false);
      expect([...ids.values()], ghsa).not.toContain(ghsa);
    }
  });

  it('starts no label on a blank line, a lone brace or a comment', () => {
    for (const s of samples) {
      const lines = s.files[0].content.split('\n');
      for (const issue of s.ground_truth.issues) {
        const n = issue.location.line_start;
        expect(lines[n - 1], `${s.id}:${n}`).not.toMatch(/^[\s{}()[\];,]*$|^\s*(\/\/|#(?!\[)|\/\*|\*\s)/);
      }
    }
  });

  it('shows no advisory id in any file or path', () => {
    for (const s of samples) {
      const ghsa = /GHSA(-[0-9a-z]{4}){3}/.exec(s.metadata.source)![0];
      expect(findGiveaway(s.files[0].path, s.files[0].content.split('\n'), s.ground_truth.issues.map((i) => i.location)), s.id).toBeNull();
      expect(s.files[0].content.toLowerCase().includes(ghsa.toLowerCase()), s.id).toBe(false);
    }
  });

});
