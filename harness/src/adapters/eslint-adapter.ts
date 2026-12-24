/**
 * ESLint Adapter
 *
 * AQBToolAdapter implementation for ESLint static analysis.
 * Writes sample files to a temp directory, runs eslint with --format json,
 * parses the structured JSON output, and maps results to AQB Finding[].
 *
 * ESLint JSON output structure:
 *   [{ filePath, messages: [{ ruleId, severity, line, endLine, column, endColumn, message }] }]
 */

import { execFile } from 'node:child_process';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { randomUUID } from 'node:crypto';

import { BaseAdapter } from './base-adapter.js';
import type { AdapterSample, Finding, Domain, Severity, DeclaredResources } from '../types.js';
import type { RawToolOutput } from './normalizer.js';

// ─── Constants ──────────────────────────────────────────────────────────────

/** Maximum time (ms) to wait for eslint to complete. */
const ESLINT_TIMEOUT_MS = 30_000;

/** Map ESLint numeric severity to AQB Severity. */
const ESLINT_SEVERITY_MAP: Record<number, Severity> = {
  2: 'high',   // error
  1: 'medium', // warning
};

/** Default ESLint config used when running in --no-eslintrc mode. */
const ESLINT_DEFAULT_CONFIG = JSON.stringify({
  rules: {
    'no-eval': 'error',
    'no-implied-eval': 'error',
  },
});

// ─── ESLint Result Types ────────────────────────────────────────────────────

/** A single message from an ESLint file result. */
interface ESLintMessage {
  ruleId: string | null;
  severity: number;
  message: string;
  line: number;
  endLine?: number;
  column?: number;
  endColumn?: number;
}

/** A single file result from ESLint JSON output. */
interface ESLintFileResult {
  filePath: string;
  messages: ESLintMessage[];
}

// ─── Adapter ────────────────────────────────────────────────────────────────

export class ESLintAdapter extends BaseAdapter {
  name = 'eslint';
  version = '1.0.0';

  declareResources(): DeclaredResources {
    // Network is left undeclared: npx may fetch eslint
    return { tools: [] };
  }

  /**
   * Verify eslint is available via npx.
   * Throws a descriptive error if eslint is not installed.
   */
  async setup(): Promise<void> {
    try {
      await execFileAsync('npx', ['eslint', '--version'], { timeout: 10_000 });
    } catch {
      throw new Error(
        'ESLint is not installed or not available in PATH. '
        + 'Install it with: npm install eslint (or see https://eslint.org/docs/user-guide/getting-started)',
      );
    }
  }

  /**
   * Run eslint against sample files and return raw JSON output.
   * The BaseAdapter.analyze() pipeline calls runTool() then normalize().
   * We override analyze() to perform ESLint-specific mapping.
   */
  async runTool(sample: AdapterSample): Promise<RawToolOutput> {
    const tmpDir = await this.writeSampleFiles(sample);
    try {
      const output = await this.executeESLint(tmpDir, sample);
      return {
        tool: 'eslint',
        format: 'eslint',
        raw: output,
      };
    } finally {
      await this.cleanupTempDir(tmpDir);
    }
  }

  /**
   * Override analyze to perform ESLint-specific JSON -> Finding[] mapping.
   * This provides more control over domain assignment and path relativization.
   */
  async analyze(sample: AdapterSample): Promise<Finding[]> {
    const tmpDir = await this.writeSampleFiles(sample);
    try {
      const output = await this.executeESLint(tmpDir, sample);
      return this.mapESLintResults(output, tmpDir);
    } finally {
      await this.cleanupTempDir(tmpDir);
    }
  }

  // ─── Private Helpers ────────────────────────────────────────────────────

  /**
   * Write all sample files to a unique temp directory.
   * Creates intermediate directories as needed.
   */
  async writeSampleFiles(sample: AdapterSample): Promise<string> {
    const tmpDir = join(tmpdir(), `aqb-eslint-${randomUUID()}`);

    for (const file of sample.files) {
      const filePath = join(tmpDir, file.path);
      const fileDir = dirname(filePath);
      await mkdir(fileDir, { recursive: true });
      await writeFile(filePath, file.content, 'utf-8');
    }

    return tmpDir;
  }

  /**
   * Execute eslint with --format json against the sample files.
   * Returns the parsed JSON output.
   */
  async executeESLint(
    tmpDir: string,
    sample: AdapterSample,
  ): Promise<ESLintFileResult[]> {
    const filePaths = sample.files.map((f) => join(tmpDir, f.path));
    const args = [
      'eslint',
      '--format', 'json',
      '--no-eslintrc',
      '--config', ESLINT_DEFAULT_CONFIG,
      ...filePaths,
    ];

    const stdout = await execFileAsync('npx', args, {
      timeout: ESLINT_TIMEOUT_MS,
    });

    try {
      return JSON.parse(stdout) as ESLintFileResult[];
    } catch {
      throw new Error(
        `Failed to parse ESLint JSON output: ${stdout.slice(0, 200)}`,
      );
    }
  }

  /**
   * Remove the temp directory and all its contents.
   * Silently ignores errors if the directory does not exist.
   */
  async cleanupTempDir(tmpDir: string): Promise<void> {
    try {
      await rm(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; ignore errors
    }
  }

  /**
   * Map ESLint JSON results to AQB Finding[].
   *
   * Mapping rules:
   *   ruleId       -> category
   *   severity 2   -> high, severity 1 -> medium
   *   filePath     -> location.file (relativized to sample root)
   *   line         -> location.line_start
   *   endLine      -> location.line_end (falls back to line)
   *   message      -> description
   */
  mapESLintResults(
    output: ESLintFileResult[],
    tmpDir: string,
  ): Finding[] {
    if (!Array.isArray(output)) {
      return [];
    }

    const findings: Finding[] = [];
    let index = 0;

    for (const fileResult of output) {
      if (!fileResult || !Array.isArray(fileResult.messages)) {
        continue;
      }

      const relativePath = this.relativizePath(
        fileResult.filePath,
        tmpDir,
      );

      for (const msg of fileResult.messages) {
        const ruleId = msg.ruleId ?? 'unknown-rule';
        const severity = ESLINT_SEVERITY_MAP[msg.severity] ?? 'medium';
        const line = msg.line ?? 0;
        const endLine = msg.endLine ?? line;

        const finding: Finding = {
          id: `eslint-finding-${index + 1}`,
          domain: 'quality' as Domain,
          category: ruleId,
          severity,
          confidence: 0.9,
          location: {
            file: relativePath,
            line_start: line,
            line_end: endLine,
            ...(msg.column !== undefined && { column_start: msg.column }),
            ...(msg.endColumn !== undefined && { column_end: msg.endColumn }),
          },
          description: msg.message ?? 'No description available',
          metadata: {
            ruleId,
            eslintSeverity: msg.severity,
          },
        };

        findings.push(finding);
        index++;
      }
    }

    return findings;
  }

  /**
   * Relativize an absolute file path to the temp directory root.
   * If the path is already relative or outside tmpDir, return as-is.
   */
  private relativizePath(filePath: string, tmpDir: string): string {
    if (!filePath.startsWith(tmpDir)) return filePath;
    const rel = relative(tmpDir, filePath);
    return rel || filePath;
  }
}

// ─── Utility ────────────────────────────────────────────────────────────────

/**
 * Promise-based wrapper around child_process.execFile.
 * Resolves with stdout on success, rejects on error or timeout.
 */
function execFileAsync(
  command: string,
  args: string[],
  options: { timeout?: number } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout: options.timeout,
        maxBuffer: 10 * 1024 * 1024, // 10 MB
        encoding: 'utf-8',
      },
      (error, stdout, stderr) => {
        if (error) {
          // ESLint exits with code 1 when it finds linting issues;
          // only treat as error if there is no stdout.
          if (stdout && stdout.trim().length > 0) {
            resolve(stdout);
            return;
          }
          const message = stderr
            ? `ESLint failed: ${stderr.slice(0, 500)}`
            : `ESLint failed: ${error.message}`;
          reject(new Error(message));
          return;
        }
        resolve(stdout);
      },
    );
  });
}
