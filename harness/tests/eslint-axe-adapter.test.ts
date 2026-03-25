/**
 * Unit tests for ESLintAdapter and AxeAdapter.
 *
 * ESLint tests: mock execFile to simulate ESLint JSON output,
 *   test severity mapping, ruleId extraction, file writing/cleanup,
 *   and error handling.
 *
 * Axe tests: test static HTML analysis for accessibility violations
 *   including missing alt, missing labels, missing lang, empty links,
 *   heading hierarchy, invalid ARIA, and clean HTML.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { join } from 'node:path';
import type { CorpusSample } from '../src/types.js';

// ─── Mock child_process (for ESLint adapter) ─────────────────────────────────

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

import { execFile } from 'node:child_process';

const mockExecFile = vi.mocked(execFile);

// Import adapters after mocking
import { ESLintAdapter } from '../src/adapters/eslint-adapter.js';
import { AxeAdapter } from '../src/adapters/axe-adapter.js';

// ─── Factory Helpers ─────────────────────────────────────────────────────────

function makeCorpusSample(overrides: Partial<CorpusSample> = {}): CorpusSample {
  return {
    id: 'quality-eslint-001',
    domain: 'quality',
    category: 'code-quality',
    language: 'javascript',
    difficulty: 2,
    files: [
      { path: 'app.js', content: 'eval("alert(1)");\nvar x = 1;' },
    ],
    ground_truth: {
      issues: [{
        type: 'no-eval',
        severity: 'high',
        location: { file: 'app.js', line_start: 1, line_end: 1 },
        description: 'Unexpected use of eval',
        fix_available: false,
      }],
      false_positives: [],
    },
    metadata: {
      source: 'synthetic',
      sourcing_method: 'synthetic',
      human_verified: true,
      verification_date: '2026-03-01',
      verified_by: ['reviewer-1', 'reviewer-2'],
    },
    ...overrides,
  };
}

function makeAccessibilitySample(
  files: Array<{ path: string; content: string }>,
): CorpusSample {
  return {
    id: 'accessibility-test-001',
    domain: 'accessibility',
    category: 'wcag-violations',
    language: 'other',
    difficulty: 2,
    files,
    ground_truth: {
      issues: [],
      false_positives: [],
    },
    metadata: {
      source: 'synthetic',
      sourcing_method: 'synthetic',
      human_verified: true,
      verification_date: '2026-03-01',
      verified_by: ['reviewer-1', 'reviewer-2'],
    },
  };
}

// ─── ESLint Mock Helpers ─────────────────────────────────────────────────────

function makeESLintOutput(tmpDir: string) {
  return [
    {
      filePath: join(tmpDir, 'app.js'),
      messages: [
        {
          ruleId: 'no-eval',
          severity: 2,
          message: 'eval can be harmful',
          line: 1,
          endLine: 1,
          column: 1,
          endColumn: 18,
        },
        {
          ruleId: 'no-var',
          severity: 1,
          message: 'Unexpected var, use let or const instead',
          line: 2,
          endLine: 2,
          column: 1,
          endColumn: 12,
        },
      ],
    },
  ];
}

function mockExecFileSuccess(output: unknown): void {
  mockExecFile.mockImplementation(
    (_cmd: unknown, _args: unknown, _opts: unknown, callback: unknown) => {
      const cb = callback as (err: Error | null, stdout: string, stderr: string) => void;
      cb(null, JSON.stringify(output), '');
      return undefined as never;
    },
  );
}

function mockExecFileError(error: Error, stderr = ''): void {
  mockExecFile.mockImplementation(
    (_cmd: unknown, _args: unknown, _opts: unknown, callback: unknown) => {
      const cb = callback as (err: Error | null, stdout: string, stderr: string) => void;
      cb(error, '', stderr);
      return undefined as never;
    },
  );
}

// ─── ESLint Adapter Tests ────────────────────────────────────────────────────

describe('ESLintAdapter', () => {
  let adapter: ESLintAdapter;

  beforeEach(() => {
    adapter = new ESLintAdapter();
    vi.clearAllMocks();
  });

  describe('constructor', () => {
    it('should have correct name and version', () => {
      expect(adapter.name).toBe('eslint');
      expect(adapter.version).toBe('1.0.0');
    });
  });

  describe('mapESLintResults', () => {
    it('should map ESLint JSON results to Finding[]', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeESLintOutput(tmpDir);
      const findings = adapter.mapESLintResults(output, tmpDir);

      expect(findings).toHaveLength(2);
    });

    it('should map severity 2 (error) to high', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeESLintOutput(tmpDir);
      const findings = adapter.mapESLintResults(output, tmpDir);

      expect(findings[0].severity).toBe('high');
    });

    it('should map severity 1 (warning) to medium', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeESLintOutput(tmpDir);
      const findings = adapter.mapESLintResults(output, tmpDir);

      expect(findings[1].severity).toBe('medium');
    });

    it('should extract ruleId as category', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeESLintOutput(tmpDir);
      const findings = adapter.mapESLintResults(output, tmpDir);

      expect(findings[0].category).toBe('no-eval');
      expect(findings[1].category).toBe('no-var');
    });

    it('should use "unknown-rule" when ruleId is null', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = [{
        filePath: join(tmpDir, 'file.js'),
        messages: [{
          ruleId: null,
          severity: 2,
          message: 'Parsing error',
          line: 1,
          endLine: 1,
        }],
      }];
      const findings = adapter.mapESLintResults(output, tmpDir);

      expect(findings[0].category).toBe('unknown-rule');
    });

    it('should relativize file paths to temp dir root', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeESLintOutput(tmpDir);
      const findings = adapter.mapESLintResults(output, tmpDir);

      expect(findings[0].location.file).toBe('app.js');
    });

    it('should extract line and column locations', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeESLintOutput(tmpDir);
      const findings = adapter.mapESLintResults(output, tmpDir);

      expect(findings[0].location).toMatchObject({
        file: 'app.js',
        line_start: 1,
        line_end: 1,
        column_start: 1,
        column_end: 18,
      });
    });

    it('should fall back endLine to line when endLine is missing', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = [{
        filePath: join(tmpDir, 'file.js'),
        messages: [{
          ruleId: 'test-rule',
          severity: 2,
          message: 'Test',
          line: 5,
        }],
      }];
      const findings = adapter.mapESLintResults(output, tmpDir);

      expect(findings[0].location.line_start).toBe(5);
      expect(findings[0].location.line_end).toBe(5);
    });

    it('should extract description from message', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeESLintOutput(tmpDir);
      const findings = adapter.mapESLintResults(output, tmpDir);

      expect(findings[0].description).toBe('eval can be harmful');
    });

    it('should assign quality domain to all findings', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeESLintOutput(tmpDir);
      const findings = adapter.mapESLintResults(output, tmpDir);

      for (const finding of findings) {
        expect(finding.domain).toBe('quality');
      }
    });

    it('should assign sequential IDs', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeESLintOutput(tmpDir);
      const findings = adapter.mapESLintResults(output, tmpDir);

      expect(findings[0].id).toBe('eslint-finding-1');
      expect(findings[1].id).toBe('eslint-finding-2');
    });

    it('should set confidence to 0.9', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeESLintOutput(tmpDir);
      const findings = adapter.mapESLintResults(output, tmpDir);

      for (const finding of findings) {
        expect(finding.confidence).toBe(0.9);
      }
    });

    it('should return empty array for empty input', () => {
      const findings = adapter.mapESLintResults([], '/tmp/test');
      expect(findings).toEqual([]);
    });

    it('should return empty array for non-array input', () => {
      const findings = adapter.mapESLintResults(
        'not-an-array' as unknown as never[],
        '/tmp/test',
      );
      expect(findings).toEqual([]);
    });

    it('should store ruleId and eslintSeverity in metadata', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeESLintOutput(tmpDir);
      const findings = adapter.mapESLintResults(output, tmpDir);

      expect(findings[0].metadata).toMatchObject({
        ruleId: 'no-eval',
        eslintSeverity: 2,
      });
    });
  });

  describe('setup', () => {
    it('should throw descriptive error when eslint is not installed', async () => {
      const notFoundError = new Error('spawn npx ENOENT') as NodeJS.ErrnoException;
      notFoundError.code = 'ENOENT';
      mockExecFileError(notFoundError);

      await expect(adapter.setup()).rejects.toThrow(
        'ESLint is not installed or not available in PATH',
      );
    });

    it('should provide installation instructions in error message', async () => {
      const notFoundError = new Error('spawn npx ENOENT') as NodeJS.ErrnoException;
      notFoundError.code = 'ENOENT';
      mockExecFileError(notFoundError);

      await expect(adapter.setup()).rejects.toThrow('npm install eslint');
    });

    it('should succeed when eslint is available', async () => {
      mockExecFileSuccess('9.0.0');
      await expect(adapter.setup()).resolves.not.toThrow();
    });
  });

  describe('analyze (integration)', () => {
    it('should write files, run eslint, and return mapped findings', async () => {
      mockExecFile.mockImplementation(
        (_cmd: unknown, args: unknown, _opts: unknown, callback: unknown) => {
          const cb = callback as (err: Error | null, stdout: string, stderr: string) => void;
          const argArray = args as string[];

          if (argArray.includes('--format')) {
            // Find the file paths (after the config arg)
            const configIdx = argArray.indexOf('--config');
            const filePaths = argArray.slice(configIdx + 2);
            const tmpDir = join(filePaths[0], '..');

            const output = [{
              filePath: filePaths[0],
              messages: [{
                ruleId: 'no-eval',
                severity: 2,
                message: 'eval can be harmful',
                line: 1,
                endLine: 1,
                column: 1,
                endColumn: 18,
              }],
            }];
            cb(null, JSON.stringify(output), '');
          } else {
            cb(null, '9.0.0', '');
          }
          return undefined as never;
        },
      );

      const findings = await adapter.analyze(makeCorpusSample());

      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        id: 'eslint-finding-1',
        domain: 'quality',
        category: 'no-eval',
        severity: 'high',
        confidence: 0.9,
        description: 'eval can be harmful',
      });
    });

    it('should handle eslint exit code 1 (findings present)', async () => {
      mockExecFile.mockImplementation(
        (_cmd: unknown, args: unknown, _opts: unknown, callback: unknown) => {
          const cb = callback as (err: Error | null, stdout: string, stderr: string) => void;
          const argArray = args as string[];

          const configIdx = argArray.indexOf('--config');
          const filePaths = argArray.slice(configIdx + 2);

          const error = new Error('Process exited with code 1') as NodeJS.ErrnoException;
          error.code = '1';
          const output = [{
            filePath: filePaths[0],
            messages: [{
              ruleId: 'no-eval',
              severity: 2,
              message: 'eval can be harmful',
              line: 1,
              endLine: 1,
            }],
          }];
          cb(error, JSON.stringify(output), '');
          return undefined as never;
        },
      );

      const findings = await adapter.analyze(makeCorpusSample());
      expect(findings).toHaveLength(1);
    });

    it('should return empty findings for zero eslint messages', async () => {
      mockExecFileSuccess([{ filePath: '/tmp/test/app.js', messages: [] }]);

      const findings = await adapter.analyze(makeCorpusSample());
      expect(findings).toEqual([]);
    });

    it('should throw on invalid JSON output from eslint', async () => {
      mockExecFile.mockImplementation(
        (_cmd: unknown, _args: unknown, _opts: unknown, callback: unknown) => {
          const cb = callback as (err: Error | null, stdout: string, stderr: string) => void;
          cb(null, 'not valid json{{{', '');
          return undefined as never;
        },
      );

      await expect(adapter.analyze(makeCorpusSample())).rejects.toThrow(
        'Failed to parse ESLint JSON output',
      );
    });
  });

  describe('runTool', () => {
    it('should return RawToolOutput with eslint format', async () => {
      mockExecFile.mockImplementation(
        (_cmd: unknown, _args: unknown, _opts: unknown, callback: unknown) => {
          const cb = callback as (err: Error | null, stdout: string, stderr: string) => void;
          cb(null, JSON.stringify([{ filePath: '/tmp/test/app.js', messages: [] }]), '');
          return undefined as never;
        },
      );

      const output = await adapter.runTool(makeCorpusSample());
      expect(output.tool).toBe('eslint');
      expect(output.format).toBe('eslint');
    });
  });

  describe('writeSampleFiles', () => {
    it('should write files to a temp directory with aqb-eslint prefix', async () => {
      const sample = makeCorpusSample();
      const tmpDir = await adapter.writeSampleFiles(sample);

      expect(tmpDir).toContain('aqb-eslint-');

      // Cleanup
      const { rm } = await import('node:fs/promises');
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });
  });
});

// ─── Axe Adapter Tests ──────────────────────────────────────────────────────

describe('AxeAdapter', () => {
  let adapter: AxeAdapter;

  beforeEach(() => {
    adapter = new AxeAdapter();
  });

  describe('constructor', () => {
    it('should have correct name and version', () => {
      expect(adapter.name).toBe('axe');
      expect(adapter.version).toBe('1.0.0');
    });
  });

  describe('missing alt detection', () => {
    it('should detect <img> without alt attribute', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html lang="en"><body><img src="photo.jpg"></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const altViolations = violations.filter((v) => v.rule === 'image-alt');

      expect(altViolations).toHaveLength(1);
      expect(altViolations[0].wcag).toBe('WCAG 1.1.1');
      expect(altViolations[0].severity).toBe('high');
    });

    it('should not flag <img> with alt attribute', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html lang="en"><body><img src="photo.jpg" alt="A photo"></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const altViolations = violations.filter((v) => v.rule === 'image-alt');

      expect(altViolations).toHaveLength(0);
    });

    it('should not flag <img> with empty alt (decorative image)', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html lang="en"><body><img src="decoration.png" alt=""></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const altViolations = violations.filter((v) => v.rule === 'image-alt');

      expect(altViolations).toHaveLength(0);
    });

    it('should detect multiple images without alt', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: [
          '<html lang="en"><body>',
          '<img src="a.jpg">',
          '<img src="b.jpg">',
          '</body></html>',
        ].join('\n'),
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const altViolations = violations.filter((v) => v.rule === 'image-alt');

      expect(altViolations).toHaveLength(2);
    });
  });

  describe('missing label detection', () => {
    it('should detect <input> without associated <label>', () => {
      const sample = makeAccessibilitySample([{
        path: 'form.html',
        content: '<html lang="en"><body><form><input type="text"></form></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const labelViolations = violations.filter((v) => v.rule === 'label');

      expect(labelViolations).toHaveLength(1);
      expect(labelViolations[0].wcag).toBe('WCAG 1.3.1');
    });

    it('should not flag <input> with matching label[for]', () => {
      const sample = makeAccessibilitySample([{
        path: 'form.html',
        content: '<html lang="en"><body><label for="name">Name</label><input type="text" id="name"></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const labelViolations = violations.filter((v) => v.rule === 'label');

      expect(labelViolations).toHaveLength(0);
    });

    it('should not flag <input> with aria-label', () => {
      const sample = makeAccessibilitySample([{
        path: 'form.html',
        content: '<html lang="en"><body><input type="text" aria-label="Search"></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const labelViolations = violations.filter((v) => v.rule === 'label');

      expect(labelViolations).toHaveLength(0);
    });

    it('should skip hidden inputs', () => {
      const sample = makeAccessibilitySample([{
        path: 'form.html',
        content: '<html lang="en"><body><input type="hidden" name="csrf"></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const labelViolations = violations.filter((v) => v.rule === 'label');

      expect(labelViolations).toHaveLength(0);
    });
  });

  describe('missing lang detection', () => {
    it('should detect <html> without lang attribute', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html><head><title>Test</title></head><body>Content</body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const langViolations = violations.filter((v) => v.rule === 'html-has-lang');

      expect(langViolations).toHaveLength(1);
      expect(langViolations[0].wcag).toBe('WCAG 3.1.1');
    });

    it('should not flag <html> with lang attribute', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html lang="en"><body>Content</body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const langViolations = violations.filter((v) => v.rule === 'html-has-lang');

      expect(langViolations).toHaveLength(0);
    });
  });

  describe('empty link detection', () => {
    it('should detect empty <a> elements', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html lang="en"><body><a href="/home"></a></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const linkViolations = violations.filter((v) => v.rule === 'link-name');

      expect(linkViolations).toHaveLength(1);
      expect(linkViolations[0].wcag).toBe('WCAG 2.4.4');
    });

    it('should not flag links with aria-label', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html lang="en"><body><a href="/home" aria-label="Home"></a></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const linkViolations = violations.filter((v) => v.rule === 'link-name');

      expect(linkViolations).toHaveLength(0);
    });

    it('should detect empty <button> elements', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html lang="en"><body><button></button></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const buttonViolations = violations.filter((v) => v.rule === 'button-name');

      expect(buttonViolations).toHaveLength(1);
      expect(buttonViolations[0].wcag).toBe('WCAG 4.1.2');
    });
  });

  describe('heading hierarchy', () => {
    it('should detect heading level skip (h1 -> h3)', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: [
          '<html lang="en"><body>',
          '<h1>Title</h1>',
          '<h3>Subsection</h3>',
          '</body></html>',
        ].join('\n'),
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const headingViolations = violations.filter((v) => v.rule === 'heading-order');

      expect(headingViolations).toHaveLength(1);
      expect(headingViolations[0].wcag).toBe('WCAG 1.3.1');
      expect(headingViolations[0].severity).toBe('medium');
    });

    it('should not flag proper heading hierarchy (h1 -> h2 -> h3)', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: [
          '<html lang="en"><body>',
          '<h1>Title</h1>',
          '<h2>Section</h2>',
          '<h3>Subsection</h3>',
          '</body></html>',
        ].join('\n'),
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const headingViolations = violations.filter((v) => v.rule === 'heading-order');

      expect(headingViolations).toHaveLength(0);
    });

    it('should allow heading level decrease (h3 -> h1)', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: [
          '<html lang="en"><body>',
          '<h3>Subsection</h3>',
          '<h1>New section</h1>',
          '</body></html>',
        ].join('\n'),
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const headingViolations = violations.filter((v) => v.rule === 'heading-order');

      expect(headingViolations).toHaveLength(0);
    });
  });

  describe('invalid ARIA attributes', () => {
    it('should detect invalid aria-* attributes', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html lang="en"><body><div aria-foobar="true">Content</div></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const ariaViolations = violations.filter((v) => v.rule === 'aria-valid-attr');

      expect(ariaViolations).toHaveLength(1);
      expect(ariaViolations[0].wcag).toBe('WCAG 4.1.2');
    });

    it('should not flag valid aria-* attributes', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html lang="en"><body><div aria-label="Section" aria-hidden="true">Content</div></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      const ariaViolations = violations.filter((v) => v.rule === 'aria-valid-attr');

      expect(ariaViolations).toHaveLength(0);
    });
  });

  describe('clean HTML', () => {
    it('should produce no findings for accessible HTML', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: [
          '<html lang="en">',
          '<head><title>Accessible Page</title></head>',
          '<body>',
          '<h1>Main Title</h1>',
          '<h2>Section</h2>',
          '<img src="photo.jpg" alt="A descriptive alt text">',
          '<label for="search">Search</label>',
          '<input type="text" id="search">',
          '<a href="/about">About Us</a>',
          '<button>Click Me</button>',
          '<div aria-label="Content area">Content</div>',
          '</body>',
          '</html>',
        ].join('\n'),
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      expect(violations).toHaveLength(0);
    });
  });

  describe('non-HTML files', () => {
    it('should skip non-HTML files', () => {
      const sample = makeAccessibilitySample([
        { path: 'script.js', content: '<img src="fake">eval("xss")' },
        { path: 'style.css', content: 'body { color: red; }' },
        { path: 'data.json', content: '{"html": "<img src=x>"}' },
      ]);

      const violations = adapter.analyzeAccessibility(sample);
      expect(violations).toHaveLength(0);
    });

    it('should process .htm files', () => {
      const sample = makeAccessibilitySample([{
        path: 'page.htm',
        content: '<html><body><img src="x"></body></html>',
      }]);

      const violations = adapter.analyzeAccessibility(sample);
      expect(violations.length).toBeGreaterThan(0);
    });
  });

  describe('analyze', () => {
    it('should return Finding[] with accessibility domain', async () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html><body><img src="x"></body></html>',
      }]);

      const findings = await adapter.analyze(sample);

      expect(findings.length).toBeGreaterThan(0);
      for (const finding of findings) {
        expect(finding.domain).toBe('accessibility');
      }
    });

    it('should assign sequential IDs to findings', async () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: [
          '<html>',
          '<body>',
          '<img src="a.jpg">',
          '<img src="b.jpg">',
          '</body></html>',
        ].join('\n'),
      }]);

      const findings = await adapter.analyze(sample);

      // Should have at least the 2 missing-alt violations plus missing-lang
      const ids = findings.map((f) => f.id);
      expect(ids[0]).toBe('axe-finding-1');
      expect(ids[1]).toBe('axe-finding-2');
    });

    it('should set confidence to 0.85', async () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html><body><img src="x"></body></html>',
      }]);

      const findings = await adapter.analyze(sample);

      for (const finding of findings) {
        expect(finding.confidence).toBe(0.85);
      }
    });

    it('should include rule and wcag in metadata', async () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html lang="en"><body><img src="x"></body></html>',
      }]);

      const findings = await adapter.analyze(sample);
      const imgFinding = findings.find((f) => f.metadata?.rule === 'image-alt');

      expect(imgFinding).toBeDefined();
      expect(imgFinding!.metadata).toMatchObject({
        rule: 'image-alt',
        wcag: 'WCAG 1.1.1',
      });
    });
  });

  describe('runTool', () => {
    it('should return RawToolOutput with custom format', async () => {
      const sample = makeAccessibilitySample([{
        path: 'page.html',
        content: '<html lang="en"><body>Clean</body></html>',
      }]);

      const output = await adapter.runTool(sample);
      expect(output.tool).toBe('axe');
      expect(output.format).toBe('custom');
    });
  });
});
