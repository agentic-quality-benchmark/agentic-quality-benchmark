/**
 * An issue that may rightly be reported at more than one place (`also_at`).
 */

import { describe, it, expect } from 'vitest';

import { matchFindings } from '../src/matcher.js';
import { validateSample } from '../src/corpus/validator.js';
import { applyOverride } from '../src/importers/advisories.js';
import type { CorpusSample, Finding, Location } from '../src/types.js';

const at = (line_start: number, line_end = line_start, file = 'src/files.ts'): Location => ({ file, line_start, line_end });

function sample(also_at?: Location[]): CorpusSample {
  return {
    id: 'security-path-traversal-001',
    domain: 'security',
    category: 'path-traversal',
    language: 'typescript',
    difficulty: 3,
    files: [{ path: 'src/files.ts', content: Array.from({ length: 80 }, (_, i) => `const line${i} = ${i};`).join('\n') }],
    ground_truth: {
      issues: [{
        type: 'CWE-22', severity: 'high', location: at(34), description: 'The path is resolved without a containment test',
        fix_available: true, ...(also_at ? { also_at } : {}),
      }],
      false_positives: [],
    },
    metadata: {
      source: 'synthetic', sourcing_method: 'synthetic', human_verified: false, verification_date: '2026-12-28',
      verified_by: ['author:language-model', 'unreviewed'],
    },
  } as CorpusSample;
}

const finding = (location: Location, id = 'f1'): Finding => ({
  id, domain: 'security', category: 'CWE-22', severity: 'high', confidence: 0.9, location,
  title: 'Path traversal', description: 'Unchecked path reaches the file system',
} as Finding);

describe('matching an issue with other accepted places', () => {
  it('counts a finding at the other place as the issue, in full', () => {
    const result = matchFindings([finding(at(52))], sample([at(52), at(55)]));
    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('full');
    expect(result.false_negatives).toHaveLength(0);
  });

  it('without the other place the same finding is a miss and a false positive', () => {
    const result = matchFindings([finding(at(52))], sample());
    expect(result.true_positives).toHaveLength(0);
    expect(result.false_positives).toHaveLength(1);
    expect(result.false_negatives).toHaveLength(1);
  });

  it('still matches at the issue\'s own location', () => {
    expect(matchFindings([finding(at(34))], sample([at(52)])).true_positives).toHaveLength(1);
  });

  it('is one issue: a second finding at another of its places is not credited', () => {
    const result = matchFindings([finding(at(34), 'a'), finding(at(52), 'b')], sample([at(52)]));
    expect(result.true_positives).toHaveLength(1);
    expect(result.false_positives).toHaveLength(1);
  });

  it('does not accept the other place in another file', () => {
    const result = matchFindings([finding(at(52, 52, 'src/other.ts'))], sample([at(52)]));
    expect(result.true_positives).toHaveLength(0);
  });

  it('calls a finding at the other place with an unrelated type wrong_type', () => {
    const wrong = { ...finding(at(52)), category: 'CWE-476' };
    expect(matchFindings([wrong], sample([at(52)])).false_positives[0].reason).toBe('wrong_type');
  });
});

describe('validating other accepted places', () => {
  const errorsOf = (s: CorpusSample) => validateSample(s as unknown as Record<string, unknown>).errors.map((e) => e.message);

  it('accepts a well-formed list', () => {
    expect(errorsOf(sample([at(52), at(55, 56)]))).toEqual([]);
  });

  it('rejects an empty list, a bad range and a repeat of the issue\'s own location', () => {
    expect(errorsOf(sample([])).join()).toContain('non-empty list');
    expect(errorsOf(sample([at(9, 4)])).join()).toContain('not a range');
    expect(errorsOf(sample([at(34)])).join()).toContain('repeats the location');
  });
});

describe('a review adding other accepted places to a label', () => {
  const entry = { id: 'security-path-traversal-402', reason: 'r', reviewed: 'language-model, 2026-12-28' };
  const labels = [{ line_start: 30, line_end: 36, hunk: 0 }];

  it('attaches them to the label named by its range after a move', () => {
    const out = applyOverride(labels, { ...entry, move: [{ from: [30, 36], to: [34, 34] }], also_at: [{ issue: [34, 34], at: [[52, 52], [55, 55]] }] }, 'G');
    expect(out).toEqual([{ line_start: 34, line_end: 34, hunk: 0, also_at: [[52, 52], [55, 55]] }]);
  });

  it('throws when no label has that range', () => {
    expect(() => applyOverride(labels, { ...entry, also_at: [{ issue: [1, 1], at: [[2, 2]] }] }, 'GHSA-y')).toThrow('GHSA-y names a label at 1-1');
  });
});
