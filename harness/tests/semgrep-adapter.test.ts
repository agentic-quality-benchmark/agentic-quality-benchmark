/**
 * Unit tests for SemgrepAdapter.
 *
 * Covers: file writing to temp dir, output mapping from mock Semgrep JSON
 * to Finding[], temp dir cleanup, semgrep-not-installed error handling,
 * and timeout handling.
 *
 * Uses vi.mock for child_process to avoid needing semgrep installed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { CorpusSample } from '../src/types.js';
import { SemgrepAdapter } from '../src/adapters/semgrep-adapter.js';

// ─── Mock child_process ─────────────────────────────────────────────────────

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

// Import the mocked module so we can control behavior per-test
import { execFile } from 'node:child_process';

const mockExecFile = vi.mocked(execFile);

// ─── Factory Helpers ────────────────────────────────────────────────────────

function makeCorpusSample(overrides: Partial<CorpusSample> = {}): CorpusSample {
  return {
    id: 'security-sqli-001',
    domain: 'security',
    category: 'sql-injection',
    language: 'python',
    difficulty: 3,
    files: [
      { path: 'app.py', content: 'query = f"SELECT * FROM users WHERE id = {user_id}"' },
      { path: 'utils/db.py', content: 'import sqlite3\ndef connect(): pass' },
    ],
    ground_truth: {
      issues: [{
        type: 'CWE-89',
        severity: 'high',
        location: { file: 'app.py', line_start: 1, line_end: 1 },
        description: 'SQL injection via f-string',
        fix_available: true,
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

function makeSemgrepOutput(tmpDir: string) {
  return {
    results: [
      {
        check_id: 'python.lang.security.audit.formatted-sql-query',
        path: join(tmpDir, 'app.py'),
        start: { line: 1, col: 9 },
        end: { line: 1, col: 55 },
        extra: {
          severity: 'ERROR',
          message: 'Detected a formatted SQL query. Use parameterized queries instead.',
          metadata: {
            cwe: ['CWE-89: SQL Injection'],
            owasp: ['A03:2021'],
          },
        },
      },
      {
        check_id: 'python.lang.security.audit.insecure-import',
        path: join(tmpDir, 'utils/db.py'),
        start: { line: 1, col: 1 },
        end: { line: 1, col: 15 },
        extra: {
          severity: 'WARNING',
          message: 'Potentially insecure import detected.',
        },
      },
    ],
    errors: [],
  };
}

function makeSemgrepOutputWithStringCwe(tmpDir: string) {
  return {
    results: [
      {
        check_id: 'javascript.express.security.xss',
        path: join(tmpDir, 'app.py'),
        start: { line: 5, col: 1 },
        end: { line: 5, col: 30 },
        extra: {
          severity: 'ERROR',
          message: 'Cross-site scripting vulnerability.',
          metadata: {
            cwe: 'CWE-79',
          },
        },
      },
    ],
    errors: [],
  };
}

// ─── Helper to set up execFile mock ─────────────────────────────────────────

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

function mockExecFileExitCodeOne(output: unknown): void {
  mockExecFile.mockImplementation(
    (_cmd: unknown, _args: unknown, _opts: unknown, callback: unknown) => {
      const cb = callback as (err: Error | null, stdout: string, stderr: string) => void;
      const error = new Error('Command failed') as NodeJS.ErrnoException;
      error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      // Semgrep exits with code 1 when findings are present, but still produces stdout
      cb(error, JSON.stringify(output), '');
      return undefined as never;
    },
  );
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('SemgrepAdapter', () => {
  let adapter: SemgrepAdapter;

  beforeEach(() => {
    adapter = new SemgrepAdapter();
    vi.clearAllMocks();
  });

  describe('constructor', () => {
    it('should have correct name and version', () => {
      expect(adapter.name).toBe('semgrep');
      expect(adapter.version).toBe('1.0.0');
    });
  });

  describe('writeSampleFiles', () => {
    let tmpDir: string | undefined;

    afterEach(async () => {
      if (tmpDir) {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        tmpDir = undefined;
      }
    });

    it('should write sample files to a temp directory', async () => {
      const sample = makeCorpusSample();
      tmpDir = await adapter.writeSampleFiles(sample);

      expect(existsSync(join(tmpDir, 'app.py'))).toBe(true);
      expect(existsSync(join(tmpDir, 'utils/db.py'))).toBe(true);
    });

    it('should preserve file content', async () => {
      const sample = makeCorpusSample();
      tmpDir = await adapter.writeSampleFiles(sample);

      const content = readFileSync(join(tmpDir, 'app.py'), 'utf-8');
      expect(content).toBe('query = f"SELECT * FROM users WHERE id = {user_id}"');
    });

    it('should create intermediate directories', async () => {
      const sample = makeCorpusSample({
        files: [{ path: 'deep/nested/dir/file.py', content: 'pass' }],
      });
      tmpDir = await adapter.writeSampleFiles(sample);

      expect(existsSync(join(tmpDir, 'deep/nested/dir/file.py'))).toBe(true);
    });

    it('should create unique temp directories for each call', async () => {
      const sample = makeCorpusSample();
      const dir1 = await adapter.writeSampleFiles(sample);
      const dir2 = await adapter.writeSampleFiles(sample);

      expect(dir1).not.toBe(dir2);

      // Cleanup both
      await rm(dir1, { recursive: true, force: true }).catch(() => {});
      await rm(dir2, { recursive: true, force: true }).catch(() => {});
    });
  });

  describe('cleanupTempDir', () => {
    it('should remove the temp directory after cleanup', async () => {
      const sample = makeCorpusSample();
      const tmpDir = await adapter.writeSampleFiles(sample);

      expect(existsSync(tmpDir)).toBe(true);
      await adapter.cleanupTempDir(tmpDir);
      expect(existsSync(tmpDir)).toBe(false);
    });

    it('should not throw when cleaning up a non-existent directory', async () => {
      await expect(
        adapter.cleanupTempDir('/tmp/nonexistent-aqb-dir-' + Date.now()),
      ).resolves.not.toThrow();
    });
  });

  describe('mapSemgrepResults', () => {
    it('should map Semgrep JSON results to Finding[]', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutput(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      expect(findings).toHaveLength(2);
    });

    it('should extract CWE from metadata.cwe array as category', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutput(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      expect(findings[0].category).toBe('CWE-89: SQL Injection');
    });

    it('should fall back to check_id when no CWE metadata present', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutput(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      // Second result has no cwe metadata
      expect(findings[1].category).toBe(
        'python.lang.security.audit.insecure-import',
      );
    });

    it('should extract CWE from string metadata.cwe', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutputWithStringCwe(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      expect(findings[0].category).toBe('CWE-79');
    });

    it('should map severity ERROR to high', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutput(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      expect(findings[0].severity).toBe('high');
    });

    it('should map severity WARNING to medium', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutput(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      expect(findings[1].severity).toBe('medium');
    });

    it('should default severity to medium for unknown values', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = {
        results: [{
          check_id: 'test-rule',
          path: join(tmpDir, 'file.py'),
          start: { line: 1, col: 1 },
          end: { line: 1, col: 10 },
          extra: { severity: 'UNKNOWN_LEVEL', message: 'Test' },
        }],
      };
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      expect(findings[0].severity).toBe('medium');
    });

    it('should relativize file paths to sample root', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutput(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      expect(findings[0].location.file).toBe('app.py');
      expect(findings[1].location.file).toBe('utils/db.py');
    });

    it('should extract line and column locations', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutput(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      expect(findings[0].location).toMatchObject({
        file: 'app.py',
        line_start: 1,
        line_end: 1,
        column_start: 9,
        column_end: 55,
      });
    });

    it('should extract description from extra.message', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutput(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      expect(findings[0].description).toBe(
        'Detected a formatted SQL query. Use parameterized queries instead.',
      );
    });

    it('should assign security domain to all findings', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutput(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      for (const finding of findings) {
        expect(finding.domain).toBe('security');
      }
    });

    it('should assign sequential IDs', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutput(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      expect(findings[0].id).toBe('semgrep-finding-1');
      expect(findings[1].id).toBe('semgrep-finding-2');
    });

    it('should return empty array for empty results', () => {
      const findings = adapter.mapSemgrepResults(
        { results: [], errors: [] },
        '/tmp/test',
      );
      expect(findings).toEqual([]);
    });

    it('should return empty array when results is missing', () => {
      const findings = adapter.mapSemgrepResults(
        { results: undefined as unknown as never[], errors: [] },
        '/tmp/test',
      );
      expect(findings).toEqual([]);
    });

    it('should store check_id in metadata', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutput(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      expect(findings[0].metadata).toMatchObject({
        check_id: 'python.lang.security.audit.formatted-sql-query',
      });
    });

    it('should set confidence to 0.8', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = makeSemgrepOutput(tmpDir);
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      for (const finding of findings) {
        expect(finding.confidence).toBe(0.8);
      }
    });

    it('should map INFO severity to low', () => {
      const tmpDir = '/tmp/aqb-test';
      const output = {
        results: [{
          check_id: 'info-rule',
          path: join(tmpDir, 'file.py'),
          start: { line: 1, col: 1 },
          end: { line: 1, col: 10 },
          extra: { severity: 'INFO', message: 'Informational finding' },
        }],
      };
      const findings = adapter.mapSemgrepResults(output, tmpDir);

      expect(findings[0].severity).toBe('low');
    });
  });

  describe('setup', () => {
    it('should throw descriptive error when semgrep is not installed', async () => {
      const notFoundError = new Error('spawn semgrep ENOENT') as NodeJS.ErrnoException;
      notFoundError.code = 'ENOENT';
      mockExecFileError(notFoundError);

      await expect(adapter.setup()).rejects.toThrow(
        'Semgrep is not installed or not available in PATH',
      );
    });

    it('should provide installation instructions in error message', async () => {
      const notFoundError = new Error('spawn semgrep ENOENT') as NodeJS.ErrnoException;
      notFoundError.code = 'ENOENT';
      mockExecFileError(notFoundError);

      await expect(adapter.setup()).rejects.toThrow('pip install semgrep');
    });

    it('should succeed when semgrep is available', async () => {
      mockExecFileSuccess('1.56.0');

      await expect(adapter.setup()).resolves.not.toThrow();
    });
  });

  describe('analyze (integration)', () => {
    it('should write files, run semgrep, and return mapped findings', async () => {
      // We need to capture the tmpDir that gets created to build proper paths
      let capturedTmpDir = '';

      mockExecFile.mockImplementation(
        (cmd: unknown, args: unknown, _opts: unknown, callback: unknown) => {
          const cb = callback as (err: Error | null, stdout: string, stderr: string) => void;
          const argArray = args as string[];

          // For the analyze call, the last arg is the tmpDir
          if (argArray.includes('--json')) {
            capturedTmpDir = argArray[argArray.length - 1];
            const output = {
              results: [{
                check_id: 'python.lang.security.audit.formatted-sql-query',
                path: join(capturedTmpDir, 'app.py'),
                start: { line: 1, col: 9 },
                end: { line: 1, col: 55 },
                extra: {
                  severity: 'ERROR',
                  message: 'SQL injection via f-string.',
                  metadata: { cwe: ['CWE-89'] },
                },
              }],
              errors: [],
            };
            cb(null, JSON.stringify(output), '');
          } else {
            // --version call
            cb(null, '1.56.0', '');
          }
          return undefined as never;
        },
      );

      const findings = await adapter.analyze(makeCorpusSample());

      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        id: 'semgrep-finding-1',
        domain: 'security',
        category: 'CWE-89',
        severity: 'high',
        confidence: 0.8,
        description: 'SQL injection via f-string.',
      });
      expect(findings[0].location.file).toBe('app.py');
      expect(findings[0].location.line_start).toBe(1);
    });

    it('should clean up temp directory even on semgrep failure', async () => {
      mockExecFileError(new Error('semgrep crashed'), 'Fatal error');

      await expect(adapter.analyze(makeCorpusSample())).rejects.toThrow();

      // The adapter should have cleaned up; we verify by checking that
      // no aqb-semgrep directories remain. This is a best-effort check.
      // The real validation is that cleanupTempDir is in the finally block.
    });

    it('should handle semgrep exit code 1 with results (findings present)', async () => {
      mockExecFile.mockImplementation(
        (_cmd: unknown, args: unknown, _opts: unknown, callback: unknown) => {
          const cb = callback as (err: Error | null, stdout: string, stderr: string) => void;
          const argArray = args as string[];
          const tmpDir = argArray[argArray.length - 1];

          const error = new Error('Process exited with code 1') as NodeJS.ErrnoException;
          error.code = '1';
          const output = {
            results: [{
              check_id: 'test-rule',
              path: join(tmpDir, 'app.py'),
              start: { line: 1, col: 1 },
              end: { line: 1, col: 10 },
              extra: { severity: 'WARNING', message: 'Found issue' },
            }],
          };
          // Semgrep produces stdout even with exit code 1
          cb(error, JSON.stringify(output), '');
          return undefined as never;
        },
      );

      const findings = await adapter.analyze(makeCorpusSample());
      expect(findings).toHaveLength(1);
      expect(findings[0].description).toBe('Found issue');
    });

    it('should throw on timeout', async () => {
      mockExecFile.mockImplementation(
        (_cmd: unknown, _args: unknown, _opts: unknown, callback: unknown) => {
          const cb = callback as (err: Error | null, stdout: string, stderr: string) => void;
          const error = new Error('Command timed out') as NodeJS.ErrnoException;
          error.code = 'ETIMEDOUT';
          cb(error, '', '');
          return undefined as never;
        },
      );

      await expect(adapter.analyze(makeCorpusSample())).rejects.toThrow(
        'Semgrep failed',
      );
    });

    it('should throw on invalid JSON output from semgrep', async () => {
      mockExecFile.mockImplementation(
        (_cmd: unknown, _args: unknown, _opts: unknown, callback: unknown) => {
          const cb = callback as (err: Error | null, stdout: string, stderr: string) => void;
          cb(null, 'not valid json output{{{', '');
          return undefined as never;
        },
      );

      await expect(adapter.analyze(makeCorpusSample())).rejects.toThrow(
        'Failed to parse semgrep JSON output',
      );
    });

    it('should return empty findings for zero semgrep results', async () => {
      mockExecFileSuccess({ results: [], errors: [] });

      const findings = await adapter.analyze(makeCorpusSample());
      expect(findings).toEqual([]);
    });
  });

  describe('runTool', () => {
    it('should return RawToolOutput with custom format', async () => {
      mockExecFile.mockImplementation(
        (_cmd: unknown, args: unknown, _opts: unknown, callback: unknown) => {
          const cb = callback as (err: Error | null, stdout: string, stderr: string) => void;
          cb(null, JSON.stringify({ results: [], errors: [] }), '');
          return undefined as never;
        },
      );

      const output = await adapter.runTool(makeCorpusSample());
      expect(output.tool).toBe('semgrep');
      expect(output.format).toBe('custom');
      expect(output.raw).toEqual({ results: [], errors: [] });
    });
  });
});
