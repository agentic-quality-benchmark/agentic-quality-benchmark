/**
 * Tests for CWE Taxonomy (d9l.2) and Category Normalizer (d9l.4)
 *
 * Covers: CWE Top 25 alias presence, reverse lookup, categoriesMatch,
 * normalizeCategory, categoryCompatibility, resolveAliases.
 */

import { describe, it, expect } from 'vitest';
import {
  CWE_TAXONOMY,
  CATEGORY_TO_CWE,
  resolveAliases,
  categoriesMatch,
} from '../src/cwe-taxonomy.js';
import {
  normalizeCategory,
  categoryCompatibility,
} from '../src/category-normalizer.js';
import { matchFindings } from '../src/matcher.js';
import type {
  Finding,
  CorpusSample,
  GroundTruthIssue,
  Location,
} from '../src/types.js';

// ─── Factory Helpers ──────────────────────────────────────────────────────────

function makeLocation(overrides: Partial<Location> = {}): Location {
  return { file: 'src/app.ts', line_start: 10, line_end: 10, ...overrides };
}

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: 'finding-1',
    domain: 'security',
    category: 'CWE-89',
    severity: 'high',
    confidence: 0.9,
    location: makeLocation(),
    description: 'Test finding',
    ...overrides,
  };
}

function makeGroundTruth(overrides: Partial<GroundTruthIssue> = {}): GroundTruthIssue {
  return {
    type: 'CWE-89',
    severity: 'high',
    location: makeLocation(),
    description: 'Test ground truth',
    fix_available: true,
    ...overrides,
  };
}

function makeSample(overrides: Partial<CorpusSample> = {}): CorpusSample {
  return {
    id: 'test-001',
    domain: 'security',
    category: 'sql-injection',
    language: 'typescript',
    difficulty: 3,
    files: [{ path: 'src/app.ts', content: '' }],
    ground_truth: { issues: [makeGroundTruth()], false_positives: [] },
    metadata: {
      source: 'synthetic',
      sourcing_method: 'synthetic',
      human_verified: true,
      verification_date: '2025-01-01',
      verified_by: ['r1', 'r2'],
    },
    ...overrides,
  };
}

// ─── 1. CWE Taxonomy Structure ───────────────────────────────────────────────

describe('CWE Taxonomy Structure', () => {
  it('should contain at least 50 CWE entries', () => {
    const count = Object.keys(CWE_TAXONOMY).length;
    expect(count).toBeGreaterThanOrEqual(50);
  });

  it('should have all keys in CWE-NNN format', () => {
    for (const key of Object.keys(CWE_TAXONOMY)) {
      expect(key).toMatch(/^CWE-\d+$/);
    }
  });

  it('should have non-empty alias arrays for every entry', () => {
    for (const [cwe, aliases] of Object.entries(CWE_TAXONOMY)) {
      expect(aliases.length, `${cwe} should have at least one alias`).toBeGreaterThan(0);
    }
  });
});

// ─── 2. CWE Top 25 (2024) Coverage ──────────────────────────────────────────

describe('CWE Top 25 2024 Coverage', () => {
  // CWE Top 25 Most Dangerous Software Weaknesses (2024 edition)
  const cweTop25 = [
    'CWE-787', 'CWE-79', 'CWE-89', 'CWE-416', 'CWE-78',
    'CWE-20', 'CWE-125', 'CWE-22', 'CWE-352', 'CWE-434',
    'CWE-862', 'CWE-476', 'CWE-287', 'CWE-190', 'CWE-502',
    'CWE-77', 'CWE-119', 'CWE-798', 'CWE-918', 'CWE-306',
    'CWE-362', 'CWE-269', 'CWE-94', 'CWE-863', 'CWE-276',
  ];

  for (const cwe of cweTop25) {
    it(`should have aliases for ${cwe}`, () => {
      expect(CWE_TAXONOMY[cwe], `Missing taxonomy entry for ${cwe}`).toBeDefined();
      expect(CWE_TAXONOMY[cwe].length).toBeGreaterThan(0);
    });
  }
});

// ─── 3. Reverse Lookup ──────────────────────────────────────────────────────

describe('Reverse Lookup (CATEGORY_TO_CWE)', () => {
  it('should map sql-injection back to CWE-89', () => {
    expect(CATEGORY_TO_CWE['sql-injection']).toBe('CWE-89');
  });

  it('should map sqli back to CWE-89', () => {
    expect(CATEGORY_TO_CWE['sqli']).toBe('CWE-89');
  });

  it('should map xss back to CWE-79', () => {
    expect(CATEGORY_TO_CWE['xss']).toBe('CWE-79');
  });

  it('should map csrf back to CWE-352', () => {
    expect(CATEGORY_TO_CWE['csrf']).toBe('CWE-352');
  });

  it('should map ssrf back to CWE-918', () => {
    expect(CATEGORY_TO_CWE['ssrf']).toBe('CWE-918');
  });

  it('should map deserialization back to CWE-502', () => {
    expect(CATEGORY_TO_CWE['deserialization']).toBe('CWE-502');
  });

  it('should map use-after-free back to CWE-416', () => {
    expect(CATEGORY_TO_CWE['use-after-free']).toBe('CWE-416');
  });

  it('should have an entry for every alias in the taxonomy', () => {
    for (const [cwe, aliases] of Object.entries(CWE_TAXONOMY)) {
      for (const alias of aliases) {
        expect(CATEGORY_TO_CWE[alias], `Missing reverse for ${alias} -> ${cwe}`).toBe(cwe);
      }
    }
  });
});

// ─── 4. resolveAliases ──────────────────────────────────────────────────────

describe('resolveAliases', () => {
  it('should return all aliases plus the CWE ID for a CWE input', () => {
    const aliases = resolveAliases('CWE-89');
    expect(aliases).toContain('CWE-89');
    expect(aliases).toContain('sql-injection');
    expect(aliases).toContain('sqli');
    expect(aliases).toContain('blind-sqli');
    expect(aliases).toContain('second-order-sqli');
  });

  it('should return all aliases from a category name', () => {
    const aliases = resolveAliases('sqli');
    expect(aliases).toContain('CWE-89');
    expect(aliases).toContain('sql-injection');
    expect(aliases).toContain('sqli');
  });

  it('should return empty array for unknown category', () => {
    expect(resolveAliases('totally-unknown-thing')).toEqual([]);
  });

  it('should return CWE ID as first element', () => {
    const aliases = resolveAliases('xss');
    expect(aliases[0]).toBe('CWE-79');
  });

  it('should handle trimming whitespace', () => {
    const aliases = resolveAliases('  CWE-79  ');
    expect(aliases).toContain('CWE-79');
    expect(aliases).toContain('xss');
  });
});

// ─── 5. categoriesMatch ─────────────────────────────────────────────────────

describe('categoriesMatch', () => {
  it('should match CWE-89 to sqli', () => {
    expect(categoriesMatch('CWE-89', 'sqli')).toBe(true);
  });

  it('should match sql-injection to sqli', () => {
    expect(categoriesMatch('sql-injection', 'sqli')).toBe(true);
  });

  it('should match CWE-79 to xss', () => {
    expect(categoriesMatch('CWE-79', 'xss')).toBe(true);
  });

  it('should match CWE-79 to cross-site-scripting', () => {
    expect(categoriesMatch('CWE-79', 'cross-site-scripting')).toBe(true);
  });

  it('should match identical categories', () => {
    expect(categoriesMatch('xss', 'xss')).toBe(true);
  });

  it('should not match unrelated categories', () => {
    expect(categoriesMatch('sql-injection', 'xss')).toBe(false);
  });

  it('should not match CWE-89 to CWE-79', () => {
    expect(categoriesMatch('CWE-89', 'CWE-79')).toBe(false);
  });

  it('should not match unknown categories', () => {
    expect(categoriesMatch('unknown-a', 'unknown-b')).toBe(false);
  });

  it('should match within memory safety family', () => {
    expect(categoriesMatch('buffer-overflow', 'buffer-overrun')).toBe(true);
    expect(categoriesMatch('CWE-119', 'buffer-overrun')).toBe(true);
  });

  it('should match deserialization aliases', () => {
    expect(categoriesMatch('CWE-502', 'insecure-deserialization')).toBe(true);
  });
});

// ─── 6. normalizeCategory ───────────────────────────────────────────────────

describe('normalizeCategory', () => {
  it('should lowercase input', () => {
    expect(normalizeCategory('SQL-Injection')).toBe('sql-injection');
  });

  it('should replace spaces with hyphens', () => {
    expect(normalizeCategory('sql injection')).toBe('sql-injection');
  });

  it('should replace underscores with hyphens', () => {
    expect(normalizeCategory('sql_injection')).toBe('sql-injection');
  });

  it('should handle mixed separators', () => {
    expect(normalizeCategory('SQL Injection_Test')).toBe('sql-injection-test');
  });

  it('should resolve CWE-89 to sql-injection', () => {
    expect(normalizeCategory('CWE-89')).toBe('sql-injection');
  });

  it('should resolve CWE-79 to xss (first alias)', () => {
    expect(normalizeCategory('CWE-79')).toBe('xss');
  });

  it('should resolve cwe-89 (lowercase) to sql-injection', () => {
    expect(normalizeCategory('cwe-89')).toBe('sql-injection');
  });

  it('should expand sqli abbreviation', () => {
    expect(normalizeCategory('sqli')).toBe('sql-injection');
  });

  it('should expand xss abbreviation', () => {
    expect(normalizeCategory('xss')).toBe('cross-site-scripting');
  });

  it('should expand csrf abbreviation', () => {
    expect(normalizeCategory('csrf')).toBe('cross-site-request-forgery');
  });

  it('should expand ssrf abbreviation', () => {
    expect(normalizeCategory('ssrf')).toBe('server-side-request-forgery');
  });

  it('should strip owasp- prefix', () => {
    expect(normalizeCategory('owasp-a01')).toBe('a01');
  });

  it('should strip rule- prefix', () => {
    expect(normalizeCategory('rule-no-eval')).toBe('no-eval');
  });

  it('should strip check- prefix', () => {
    expect(normalizeCategory('check-insecure-random')).toBe('insecure-random');
  });

  it('should handle unknown CWE by returning the number', () => {
    expect(normalizeCategory('CWE-99999')).toBe('99999');
  });

  it('should trim whitespace', () => {
    expect(normalizeCategory('  sqli  ')).toBe('sql-injection');
  });
});

// ─── 7. categoryCompatibility ───────────────────────────────────────────────

describe('categoryCompatibility', () => {
  it('should return 1.0 for exact match', () => {
    expect(categoryCompatibility('sql-injection', 'sql-injection')).toBe(1.0);
  });

  it('should return 1.0 for match after normalization', () => {
    // Both normalize to sql-injection
    expect(categoryCompatibility('CWE-89', 'cwe-89')).toBe(1.0);
  });

  it('should return 1.0 for abbreviation that normalizes the same', () => {
    // sqli normalizes to sql-injection, CWE-89 normalizes to sql-injection
    expect(categoryCompatibility('sqli', 'CWE-89')).toBe(1.0);
  });

  it('should return >= 0.7 for CWE alias match', () => {
    // sql-injection and blind-sqli both resolve to CWE-89
    const score = categoryCompatibility('sql-injection', 'blind-sqli');
    expect(score).toBeGreaterThanOrEqual(0.7);
  });

  it('should return >= 0.3 for same domain group', () => {
    // CWE-89 (injection) and CWE-79 (injection) are in the same domain group
    const score = categoryCompatibility('sql-injection', 'cross-site-scripting');
    expect(score).toBeGreaterThanOrEqual(0.3);
  });

  it('should return >= 0.3 for CWE IDs in the same domain group', () => {
    // CWE-119 (memory) and CWE-416 (memory)
    const score = categoryCompatibility('CWE-119', 'CWE-416');
    expect(score).toBeGreaterThanOrEqual(0.3);
  });

  it('should return 0 for unrelated categories', () => {
    expect(categoryCompatibility('sql-injection', 'use-after-free')).toBe(0.0);
  });

  it('should return 0 for unknown categories', () => {
    expect(categoryCompatibility('unknown-a', 'unknown-b')).toBe(0.0);
  });

  it('should distinguish exact vs alias: exact is higher', () => {
    const exact = categoryCompatibility('sql-injection', 'sql-injection');
    const alias = categoryCompatibility('sql-injection', 'blind-sqli');
    expect(exact).toBeGreaterThan(alias);
  });

  it('should distinguish alias vs same-domain: alias is higher', () => {
    const alias = categoryCompatibility('sql-injection', 'blind-sqli');
    const sameDomain = categoryCompatibility('sql-injection', 'cross-site-scripting');
    expect(alias).toBeGreaterThan(sameDomain);
  });
});

// ─── 8. Backward Compatibility with matcher.ts ──────────────────────────────

describe('Matcher backward compatibility', () => {
  it('should still match original 26 CWE aliases via taxonomy', () => {
    const originalAliases: [string, string[]][] = [
      ['CWE-89', ['sql-injection', 'sqli']],
      ['CWE-79', ['xss', 'cross-site-scripting']],
      ['CWE-78', ['command-injection', 'os-injection']],
      ['CWE-22', ['path-traversal', 'directory-traversal']],
      ['CWE-798', ['hardcoded-secrets', 'hardcoded-credentials']],
      ['CWE-327', ['crypto-weakness', 'weak-cryptography']],
      ['CWE-918', ['ssrf', 'server-side-request-forgery']],
      ['CWE-20', ['input-validation', 'improper-input-validation']],
      ['CWE-77', ['command-injection-generic']],
      ['CWE-94', ['code-injection']],
      ['CWE-119', ['buffer-overflow', 'buffer-overrun']],
      ['CWE-125', ['out-of-bounds-read', 'buffer-over-read']],
      ['CWE-190', ['integer-overflow', 'integer-wrap']],
      ['CWE-200', ['information-exposure', 'info-leak']],
      ['CWE-269', ['privilege-escalation', 'improper-privilege']],
      ['CWE-287', ['improper-authentication', 'auth-bypass']],
      ['CWE-306', ['missing-authentication']],
      ['CWE-352', ['csrf', 'cross-site-request-forgery']],
      ['CWE-416', ['use-after-free', 'dangling-pointer']],
      ['CWE-434', ['unrestricted-upload', 'file-upload']],
      ['CWE-476', ['null-pointer-dereference', 'null-deref']],
      ['CWE-502', ['deserialization', 'insecure-deserialization']],
      ['CWE-611', ['xxe', 'xml-external-entity']],
      ['CWE-732', ['incorrect-permission', 'permission-assignment']],
      ['CWE-787', ['out-of-bounds-write', 'buffer-overflow-write']],
      ['CWE-862', ['missing-authorization', 'authz-missing']],
      ['CWE-863', ['incorrect-authorization', 'authz-incorrect']],
    ];

    for (const [cwe, aliases] of originalAliases) {
      for (const alias of aliases) {
        const finding = makeFinding({ category: cwe });
        const sample = makeSample({
          ground_truth: {
            issues: [makeGroundTruth({ type: alias })],
            false_positives: [],
          },
        });

        const result = matchFindings([finding], sample);
        expect(
          result.true_positives.length,
          `${cwe} should match ${alias}`,
        ).toBeGreaterThanOrEqual(1);
        expect(result.true_positives[0].match_type).toBe('full');
      }
    }
  });

  it('should allow categoryAliases override to take precedence', () => {
    // Custom alias that maps CWE-89 to something unusual
    const finding = makeFinding({ category: 'CWE-89' });
    const sample = makeSample({
      ground_truth: {
        issues: [makeGroundTruth({ type: 'my-custom-alias' })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample, {
      categoryAliases: {
        'CWE-89': ['my-custom-alias'],
      },
    });

    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('full');
  });

  it('should match newly added CWE entries via the taxonomy', () => {
    // CWE-307 (brute-force) is new — was not in the original 26
    const finding = makeFinding({ category: 'CWE-307' });
    const sample = makeSample({
      ground_truth: {
        issues: [makeGroundTruth({ type: 'brute-force' })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample);
    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('full');
  });

  it('should match CWE-611 to xxe through taxonomy', () => {
    const finding = makeFinding({ category: 'xxe' });
    const sample = makeSample({
      ground_truth: {
        issues: [makeGroundTruth({ type: 'CWE-611' })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample);
    expect(result.true_positives).toHaveLength(1);
  });
});

// ─── 9. CWE Family Coverage ─────────────────────────────────────────────────

describe('CWE Family Coverage', () => {
  const families: Record<string, string[]> = {
    injection:  ['CWE-77', 'CWE-78', 'CWE-79', 'CWE-89', 'CWE-90', 'CWE-91', 'CWE-94', 'CWE-917'],
    auth:       ['CWE-287', 'CWE-306', 'CWE-307', 'CWE-384', 'CWE-522', 'CWE-798'],
    access:     ['CWE-269', 'CWE-276', 'CWE-284', 'CWE-285', 'CWE-732', 'CWE-862', 'CWE-863'],
    crypto:     ['CWE-310', 'CWE-326', 'CWE-327', 'CWE-328', 'CWE-330', 'CWE-338'],
    memory:     ['CWE-119', 'CWE-120', 'CWE-122', 'CWE-125', 'CWE-126', 'CWE-131', 'CWE-190', 'CWE-415', 'CWE-416', 'CWE-476', 'CWE-787', 'CWE-824'],
    info:       ['CWE-200', 'CWE-209', 'CWE-215', 'CWE-532', 'CWE-538'],
    file:       ['CWE-22', 'CWE-23', 'CWE-36', 'CWE-73', 'CWE-434', 'CWE-829'],
    deser:      ['CWE-502'],
    ssrf:       ['CWE-918'],
    xxe:        ['CWE-611'],
    csrf:       ['CWE-352'],
    dos:        ['CWE-400', 'CWE-770', 'CWE-834'],
  };

  for (const [family, cwes] of Object.entries(families)) {
    describe(`${family} family`, () => {
      for (const cwe of cwes) {
        it(`should include ${cwe}`, () => {
          expect(CWE_TAXONOMY[cwe], `Missing ${cwe} in ${family} family`).toBeDefined();
        });
      }
    });
  }
});
