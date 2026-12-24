/**
 * Semgrep Adapter
 *
 * AQBToolAdapter implementation for Semgrep static analysis.
 * Writes sample files to a temp directory, runs semgrep with --json output,
 * parses the structured JSON, and maps results to AQB Finding[].
 *
 * Semgrep JSON output structure:
 *   { results: [{ check_id, path, start, end, extra: { severity, message, metadata } }] }
 */

import { execFile } from 'node:child_process';
import { mkdir, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { randomUUID } from 'node:crypto';

import { BaseAdapter } from './base-adapter.js';
import type { AdapterSample, Finding, Domain, Severity, DeclaredResources } from '../types.js';
import type { RawToolOutput } from './normalizer.js';

// ─── Constants ──────────────────────────────────────────────────────────────

/** Maximum time (ms) to wait for semgrep to complete. */
const SEMGREP_TIMEOUT_MS = 30_000;

/** Map Semgrep severity strings to AQB Severity. */
const SEMGREP_SEVERITY_MAP: Record<string, Severity> = {
  ERROR: 'high',
  WARNING: 'medium',
  INFO: 'low',
};

// ─── Semgrep Result Types ───────────────────────────────────────────────────

/** Represents a single result from semgrep --json output. */
interface SemgrepResult {
  check_id: string;
  path: string;
  start: { line: number; col: number };
  end: { line: number; col: number };
  extra: {
    severity?: string;
    message?: string;
    metadata?: {
      cwe?: string | string[];
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
}

/** Top-level semgrep --json output shape. */
interface SemgrepJsonOutput {
  results: SemgrepResult[];
  errors?: unknown[];
}

// ─── Adapter ────────────────────────────────────────────────────────────────

export class SemgrepAdapter extends BaseAdapter {
  name = 'semgrep';
  version = '1.0.0';

  declareResources(): DeclaredResources {
    // `--config auto` fetches rules over the network
    return { tools: [], network: true };
  }

  /**
   * Verify semgrep is available in PATH.
   * Throws a descriptive error if semgrep is not installed.
   */
  async setup(): Promise<void> {
    try {
      await execFileAsync('semgrep', ['--version'], { timeout: 10_000 });
    } catch {
      throw new Error(
        'Semgrep is not installed or not available in PATH. '
        + 'Install it with: pip install semgrep (or see https://semgrep.dev/docs/getting-started/)',
      );
    }
  }

  /**
   * Run semgrep against sample files and return raw JSON output.
   *
   * The BaseAdapter.analyze() pipeline calls runTool() then normalize().
   * We override analyze() instead to perform Semgrep-specific mapping.
   */
  async runTool(sample: AdapterSample): Promise<RawToolOutput> {
    const tmpDir = await this.writeSampleFiles(sample);
    try {
      const output = await this.executeSemgrep(tmpDir);
      return {
        tool: 'semgrep',
        format: 'custom',
        raw: output,
      };
    } finally {
      await this.cleanupTempDir(tmpDir);
    }
  }

  /**
   * Override analyze to perform Semgrep-specific JSON → Finding[] mapping.
   * This avoids needing complex generic field mappings for Semgrep's
   * nested output structure.
   */
  async analyze(sample: AdapterSample): Promise<Finding[]> {
    const tmpDir = await this.writeSampleFiles(sample);
    try {
      const output = await this.executeSemgrep(tmpDir);
      return this.mapSemgrepResults(output, tmpDir, sample.domain);
    } finally {
      await this.cleanupTempDir(tmpDir);
    }
  }

  // ─── Private Helpers ────────────────────────────────────────────────────

  /**
   * Write all sample files to a unique temp directory.
   * Creates intermediate directories as needed.
   * Returns the path to the temp directory root.
   */
  async writeSampleFiles(sample: AdapterSample): Promise<string> {
    const tmpDir = join(tmpdir(), `aqb-semgrep-${randomUUID()}`);

    for (const file of sample.files) {
      const filePath = join(tmpDir, file.path);
      const fileDir = dirname(filePath);
      await mkdir(fileDir, { recursive: true });
      await writeFile(filePath, file.content, 'utf-8');
    }

    return tmpDir;
  }

  /**
   * Execute semgrep with --json output against the given directory.
   * Returns the parsed JSON output.
   */
  async executeSemgrep(targetDir: string): Promise<SemgrepJsonOutput> {
    const args = [
      '--json',
      '--config', 'auto',
      targetDir,
    ];

    const stdout = await execFileAsync('semgrep', args, {
      timeout: SEMGREP_TIMEOUT_MS,
    });

    try {
      return JSON.parse(stdout) as SemgrepJsonOutput;
    } catch {
      throw new Error(
        `Failed to parse semgrep JSON output: ${stdout.slice(0, 200)}`,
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
   * Map Semgrep JSON results to AQB Finding[].
   *
   * Mapping rules:
   *   check_id          -> category (or CWE type if available)
   *   path              -> location.file (relativized to sample root)
   *   start.line        -> location.line_start
   *   end.line          -> location.line_end
   *   extra.severity    -> severity (ERROR->high, WARNING->medium, INFO->low)
   *   extra.metadata.cwe -> category (if present, used for CWE extraction)
   *   extra.message     -> description
   */
  mapSemgrepResults(
    output: SemgrepJsonOutput,
    tmpDir: string,
    sampleDomain: Domain = 'security',
  ): Finding[] {
    if (!output.results || !Array.isArray(output.results)) {
      return [];
    }

    const findings: Finding[] = [];

    for (let i = 0; i < output.results.length; i++) {
      const result = output.results[i];

      const category = this.extractCategory(result);
      const severity = this.mapSeverity(result.extra?.severity);
      const relativePath = this.relativizePath(result.path, tmpDir);
      const description = result.extra?.message ?? `Semgrep finding: ${result.check_id}`;

      const finding: Finding = {
        id: `semgrep-finding-${i + 1}`,
        domain: sampleDomain,
        category,
        severity,
        confidence: 0.8,
        location: {
          file: relativePath,
          line_start: result.start?.line ?? 0,
          line_end: result.end?.line ?? result.start?.line ?? 0,
          ...(result.start?.col !== undefined && { column_start: result.start.col }),
          ...(result.end?.col !== undefined && { column_end: result.end.col }),
        },
        description,
        metadata: {
          check_id: result.check_id,
          ...(result.extra?.metadata ? { semgrep_metadata: result.extra.metadata } : {}),
        },
      };

      findings.push(finding);
    }

    return findings;
  }

  /**
   * Extract the category from a Semgrep result.
   * Prefers CWE identifier from metadata if available, falls back to check_id.
   */
  private extractCategory(result: SemgrepResult): string {
    const cwe = result.extra?.metadata?.cwe;
    if (cwe) {
      if (Array.isArray(cwe) && cwe.length > 0) {
        return String(cwe[0]);
      }
      if (typeof cwe === 'string') {
        return cwe;
      }
    }
    return result.check_id ?? 'unknown';
  }

  /**
   * Map Semgrep severity string to AQB Severity.
   * Defaults to 'medium' for unknown values.
   */
  private mapSeverity(severity: string | undefined): Severity {
    if (!severity) return 'medium';
    return SEMGREP_SEVERITY_MAP[severity.toUpperCase()] ?? 'medium';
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
          // Semgrep exits with code 1 when it finds results;
          // only treat as error if there is no stdout.
          if (stdout && stdout.trim().length > 0) {
            resolve(stdout);
            return;
          }
          const message = stderr
            ? `Semgrep failed: ${stderr.slice(0, 500)}`
            : `Semgrep failed: ${error.message}`;
          reject(new Error(message));
          return;
        }
        resolve(stdout);
      },
    );
  });
}
