/**
 * Unit tests for adapter registry, normalizer, and base adapter.
 *
 * Covers: AdapterRegistry CRUD, double-register, invalid adapters,
 * SARIF/ESLint/generic JSON normalization, and BaseAdapter.analyze().
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { normalizeSarif, normalizeEslintOutput, normalizeGenericJson } from '../src/adapters/normalizer.js';
import { BaseAdapter } from '../src/adapters/base-adapter.js';
import type { AQBToolAdapter, CorpusSample } from '../src/types.js';
import type { RawToolOutput } from '../src/adapters/normalizer.js';

// ─── Factory Helpers ────────────────────────────────────────────────────────

function makeMockAdapter(overrides: Partial<AQBToolAdapter> = {}): AQBToolAdapter {
  return { name: 'mock-tool', version: '1.0.0', analyze: async () => [], ...overrides };
}

function makeCorpusSample(): CorpusSample {
  return {
    id: 'security-sqli-001', domain: 'security', category: 'sql-injection',
    language: 'typescript', difficulty: 3,
    files: [{ path: 'src/app.ts', content: 'const q = `SELECT * FROM users WHERE id = ${id}`' }],
    ground_truth: {
      issues: [{ type: 'CWE-89', severity: 'high', location: { file: 'src/app.ts', line_start: 1, line_end: 1 }, description: 'SQL injection', fix_available: true }],
      false_positives: [],
    },
    metadata: { source: 'synthetic', sourcing_method: 'synthetic', human_verified: true, verification_date: '2026-03-01', verified_by: ['reviewer-1', 'reviewer-2'] },
  };
}

// ─── AdapterRegistry ────────────────────────────────────────────────────────

describe('AdapterRegistry', () => {
  let registry: AdapterRegistry;
  beforeEach(() => { registry = new AdapterRegistry(); });

  it('should register and retrieve an adapter', () => {
    const adapter = makeMockAdapter({ name: 'semgrep' });
    registry.register(adapter);
    const retrieved = registry.get('semgrep');
    expect(retrieved).toBe(adapter);
    expect(retrieved?.name).toBe('semgrep');
  });

  it('should return undefined for unregistered adapter', () => {
    expect(registry.get('nonexistent')).toBeUndefined();
  });

  it('should report has() correctly', () => {
    expect(registry.has('eslint')).toBe(false);
    registry.register(makeMockAdapter({ name: 'eslint' }));
    expect(registry.has('eslint')).toBe(true);
  });

  it('should list registered adapter names sorted alphabetically', () => {
    registry.register(makeMockAdapter({ name: 'codeql' }));
    registry.register(makeMockAdapter({ name: 'axe' }));
    registry.register(makeMockAdapter({ name: 'semgrep' }));
    expect(registry.list()).toEqual(['axe', 'codeql', 'semgrep']);
  });

  it('should throw on double registration', () => {
    registry.register(makeMockAdapter({ name: 'dup-tool' }));
    expect(() => registry.register(makeMockAdapter({ name: 'dup-tool' }))).toThrow('Adapter "dup-tool" is already registered');
  });

  it('should unregister an adapter', () => {
    registry.register(makeMockAdapter({ name: 'remove-me' }));
    expect(registry.unregister('remove-me')).toBe(true);
    expect(registry.has('remove-me')).toBe(false);
  });

  it('should return false when unregistering a non-existent adapter', () => {
    expect(registry.unregister('ghost')).toBe(false);
  });

  it('should allow re-registration after unregister', () => {
    registry.register(makeMockAdapter({ name: 'reuse', version: '1.0.0' }));
    registry.unregister('reuse');
    registry.register(makeMockAdapter({ name: 'reuse', version: '2.0.0' }));
    expect(registry.get('reuse')?.version).toBe('2.0.0');
  });

  it('should clear all adapters', () => {
    registry.register(makeMockAdapter({ name: 'a' }));
    registry.register(makeMockAdapter({ name: 'b' }));
    registry.clear();
    expect(registry.list()).toHaveLength(0);
  });

  it('should reject null adapter', () => {
    expect(() => registry.register(null as unknown as AQBToolAdapter)).toThrow('null or undefined');
  });

  it('should reject undefined adapter', () => {
    expect(() => registry.register(undefined as unknown as AQBToolAdapter)).toThrow('null or undefined');
  });

  it('should reject adapter without name', () => {
    expect(() => registry.register({ version: '1.0', analyze: async () => [] } as unknown as AQBToolAdapter)).toThrow('non-empty "name"');
  });

  it('should reject adapter with empty name', () => {
    expect(() => registry.register({ name: '', version: '1.0', analyze: async () => [] } as unknown as AQBToolAdapter)).toThrow('non-empty "name"');
  });

  it('should reject adapter without version', () => {
    expect(() => registry.register({ name: 'x', analyze: async () => [] } as unknown as AQBToolAdapter)).toThrow('non-empty "version"');
  });

  it('should reject adapter without analyze method', () => {
    expect(() => registry.register({ name: 'x', version: '1.0' } as unknown as AQBToolAdapter)).toThrow('"analyze" method');
  });

  it('should reject non-object adapter', () => {
    expect(() => registry.register('string' as unknown as AQBToolAdapter)).toThrow('Adapter must be an object');
  });
});

// ─── SARIF Normalization ────────────────────────────────────────────────────

describe('normalizeSarif', () => {
  const mockSarif = {
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'CodeQL', version: '2.15.0',
          rules: [
            { id: 'js/sql-injection', properties: { cwe: 'CWE-89', tags: ['security', 'CWE-89'] } },
            { id: 'js/xss', properties: { tags: ['security', 'CWE-79'] } },
          ],
        },
      },
      results: [
        {
          ruleId: 'js/sql-injection', level: 'error',
          message: { text: 'SQL injection vulnerability in query builder' },
          locations: [{ physicalLocation: { artifactLocation: { uri: 'src/db.ts' }, region: { startLine: 42, endLine: 45, startColumn: 5, endColumn: 30 } } }],
        },
        {
          ruleId: 'js/xss', level: 'warning',
          message: { text: 'Potential XSS via innerHTML' },
          locations: [{ physicalLocation: { artifactLocation: { uri: 'src/render.ts' }, region: { startLine: 10, endLine: 10 } } }],
        },
      ],
    }],
  };

  it('should normalize SARIF results into Finding[]', () => {
    expect(normalizeSarif(mockSarif)).toHaveLength(2);
  });

  it('should map ruleId to CWE category from rule metadata', () => {
    const findings = normalizeSarif(mockSarif);
    expect(findings[0].category).toBe('CWE-89');
    expect(findings[1].category).toBe('CWE-79');
  });

  it('should map SARIF level to AQB severity', () => {
    const findings = normalizeSarif(mockSarif);
    expect(findings[0].severity).toBe('high');   // error -> high
    expect(findings[1].severity).toBe('medium');  // warning -> medium
  });

  it('should extract location from physicalLocation', () => {
    const findings = normalizeSarif(mockSarif);
    expect(findings[0].location).toEqual({
      file: 'src/db.ts', line_start: 42, line_end: 45, column_start: 5, column_end: 30,
    });
  });

  it('should extract description from message.text', () => {
    expect(normalizeSarif(mockSarif)[0].description).toBe('SQL injection vulnerability in query builder');
  });

  it('should return empty array for invalid SARIF input', () => {
    expect(normalizeSarif(null)).toEqual([]);
    expect(normalizeSarif(undefined)).toEqual([]);
    expect(normalizeSarif('not sarif')).toEqual([]);
    expect(normalizeSarif({})).toEqual([]);
    expect(normalizeSarif({ runs: 'not array' })).toEqual([]);
  });

  it('should handle SARIF with missing locations gracefully', () => {
    const sarif = { runs: [{ results: [{ ruleId: 'test-rule', level: 'note', message: { text: 'No location' } }] }] };
    const findings = normalizeSarif(sarif);
    expect(findings).toHaveLength(1);
    expect(findings[0].location.file).toBe('unknown');
    expect(findings[0].severity).toBe('low');
  });
});

// ─── ESLint Normalization ───────────────────────────────────────────────────

describe('normalizeEslintOutput', () => {
  const mockEslint = [
    {
      filePath: '/src/index.ts',
      messages: [
        { ruleId: 'no-eval', severity: 2, message: 'eval can be harmful', line: 15, endLine: 15, column: 1, endColumn: 20 },
        { ruleId: 'no-unused-vars', severity: 1, message: "'x' is defined but never used", line: 3, endLine: 3, column: 7, endColumn: 8 },
      ],
    },
    { filePath: '/src/util.ts', messages: [{ ruleId: 'no-console', severity: 1, message: 'Unexpected console statement', line: 22, endLine: 22 }] },
  ];

  it('should normalize ESLint output into Finding[]', () => {
    expect(normalizeEslintOutput(mockEslint)).toHaveLength(3);
  });

  it('should map ESLint severity 2 to high and 1 to medium', () => {
    const findings = normalizeEslintOutput(mockEslint);
    expect(findings[0].severity).toBe('high');
    expect(findings[1].severity).toBe('medium');
  });

  it('should use ruleId as category', () => {
    const findings = normalizeEslintOutput(mockEslint);
    expect(findings[0].category).toBe('no-eval');
    expect(findings[1].category).toBe('no-unused-vars');
  });

  it('should extract file path and location with columns', () => {
    const f = normalizeEslintOutput(mockEslint)[0];
    expect(f.location).toEqual({ file: '/src/index.ts', line_start: 15, line_end: 15, column_start: 1, column_end: 20 });
  });

  it('should handle messages from multiple files', () => {
    const files = normalizeEslintOutput(mockEslint).map((f) => f.location.file);
    expect(files).toContain('/src/index.ts');
    expect(files).toContain('/src/util.ts');
  });

  it('should return empty array for non-array input', () => {
    expect(normalizeEslintOutput(null)).toEqual([]);
    expect(normalizeEslintOutput('string')).toEqual([]);
    expect(normalizeEslintOutput(42)).toEqual([]);
  });

  it('should assign quality domain by default', () => {
    expect(normalizeEslintOutput(mockEslint)[0].domain).toBe('quality');
  });
});

// ─── Generic JSON Normalization ─────────────────────────────────────────────

describe('normalizeGenericJson', () => {
  it('should normalize an array of items with field mappings', () => {
    const json = [{ issue_id: 'vuln-1', issue_type: 'sql-injection', risk: 'critical', score: 0.95, path: 'src/db.ts', start: 10, end: 15, msg: 'SQL injection found' }];
    const mappings = {
      id: 'issue_id', category: 'issue_type', severity: 'risk',
      severityMap: { critical: 'critical' as const }, confidence: 'score',
      file: 'path', lineStart: 'start', lineEnd: 'end', description: 'msg',
      defaultDomain: 'security' as const,
    };
    const f = normalizeGenericJson(json, mappings);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ id: 'vuln-1', category: 'sql-injection', severity: 'critical', confidence: 0.95, domain: 'security', description: 'SQL injection found' });
    expect(f[0].location).toEqual({ file: 'src/db.ts', line_start: 10, line_end: 15 });
  });

  it('should support items nested under a key', () => {
    const json = { results: [{ name: 'issue-1', desc: 'A defect', sev: 'high', file: 'main.py', line: 5 }] };
    const mappings = { items: 'results', id: 'name', category: 'name', severity: 'sev', file: 'file', lineStart: 'line', description: 'desc', defaultDomain: 'defects' as const };
    const f = normalizeGenericJson(json, mappings);
    expect(f).toHaveLength(1);
    expect(f[0].domain).toBe('defects');
  });

  it('should use defaults when fields are missing', () => {
    const f = normalizeGenericJson([{ something: 'value' }], {});
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ domain: 'quality', confidence: 0.5, severity: 'medium' });
  });

  it('should return empty array for non-array, non-object input', () => {
    expect(normalizeGenericJson(null, {})).toEqual([]);
    expect(normalizeGenericJson(42, {})).toEqual([]);
    expect(normalizeGenericJson('string', {})).toEqual([]);
  });
});

// ─── BaseAdapter ────────────────────────────────────────────────────────────

describe('BaseAdapter', () => {
  it('should call runTool then normalize SARIF output via analyze()', async () => {
    const sarifRaw: RawToolOutput = {
      tool: 'test-tool', format: 'sarif',
      raw: { runs: [{ results: [{ ruleId: 'test-rule', level: 'error', message: { text: 'Test finding' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/test.ts' }, region: { startLine: 1, endLine: 1 } } }] }] }] },
    };
    class TestAdapter extends BaseAdapter {
      name = 'test-tool';
      version = '1.0.0';
      async runTool(): Promise<RawToolOutput> { return sarifRaw; }
    }
    const findings = await new TestAdapter().analyze(makeCorpusSample());
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ category: 'test-rule', severity: 'high', description: 'Test finding' });
    expect(findings[0].location.file).toBe('src/test.ts');
  });

  it('should normalize ESLint format via analyze()', async () => {
    class EslintAdapter extends BaseAdapter {
      name = 'eslint-test';
      version = '1.0.0';
      async runTool(): Promise<RawToolOutput> {
        return { tool: 'eslint', format: 'eslint', raw: [{ filePath: 'src/app.ts', messages: [{ ruleId: 'no-eval', severity: 2, message: 'eval is dangerous', line: 5, endLine: 5 }] }] };
      }
    }
    const findings = await new EslintAdapter().analyze(makeCorpusSample());
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ category: 'no-eval', severity: 'high' });
  });

  it('should return empty array for text format (not overridden)', async () => {
    class TextAdapter extends BaseAdapter {
      name = 'text-tool';
      version = '1.0.0';
      async runTool(): Promise<RawToolOutput> { return { tool: 'text-tool', format: 'text', raw: 'output' }; }
    }
    expect(await new TextAdapter().analyze(makeCorpusSample())).toEqual([]);
  });

  it('should have default no-op setup and teardown', async () => {
    class MinimalAdapter extends BaseAdapter {
      name = 'minimal';
      version = '0.1.0';
      async runTool(): Promise<RawToolOutput> { return { tool: 'minimal', format: 'json', raw: [] }; }
    }
    const adapter = new MinimalAdapter();
    await adapter.setup();
    await adapter.teardown();
  });
});
