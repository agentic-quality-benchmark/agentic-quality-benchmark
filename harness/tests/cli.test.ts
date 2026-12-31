/**
 * Unit tests for CLI entry point and formatters.
 *
 * Covers: arg parsing, output formatting (table, JSON, markdown),
 * command orchestration, error handling, help/version output.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  parseCliArgs,
  runCommand,
  scoreCommand,
  validateCorpusCommand,
  CliError,
  getHelpText,
  getVersion,
  main,
} from '../src/cli.js';
import { formatTable, formatJSON, formatMarkdown } from '../src/cli/formatters.js';
import { registry } from '../src/adapters/registry.js';
import type {
  AQBMetrics,
  DomainMetrics,
  Domain,
  Finding,
  CorpusSample,
  AQBToolAdapter,
} from '../src/types.js';

// ─── Test Fixtures ──────────────────────────────────────────────────────────

function makeMetrics(overrides: Partial<AQBMetrics> = {}): AQBMetrics {
  return {
    precision: 0.89,
    recall: 0.82,
    f1: 0.85,
    false_positive_rate: 0.11,
    fabrication_rate: 0.01,
    severity_weighted_recall: 0.78,
    mean_time_to_detect_ms: 150,
    total_latency_ms: 3000,
    token_cost_usd: 0,
    findings_per_dollar: Infinity,
    ...overrides,
  };
}

function makeDomainMetrics(): Partial<Record<Domain, DomainMetrics>> {
  return {
    security: {
      precision: 0.95,
      recall: 0.88,
      f1: 0.91,
      samples_evaluated: 10,
      avg_latency_ms: 100,
    },
    defects: {
      precision: 0.82,
      recall: 0.75,
      f1: 0.78,
      samples_evaluated: 8,
      avg_latency_ms: 120,
    },
  };
}

function makeMockAdapter(): AQBToolAdapter {
  return {
    name: 'test-adapter',
    version: '1.0.0',
    async analyze(_sample: CorpusSample): Promise<Finding[]> {
      return [
        {
          id: 'f-1',
          domain: _sample.domain,
          category: _sample.ground_truth.issues[0]?.type ?? 'unknown',
          severity: 'high',
          confidence: 0.9,
          location: _sample.ground_truth.issues[0]?.location ?? {
            file: 'src/app.ts',
            line_start: 1,
            line_end: 1,
          },
          description: 'Test finding',
        },
      ];
    },
  };
}

// ─── 1. Arg Parsing ─────────────────────────────────────────────────────────

describe('parseCliArgs', () => {
  it('should parse the run command with all flags', () => {
    const args = parseCliArgs([
      'run',
      '--adapter', 'semgrep',
      '--corpus', './corpus/v0.1/',
      '--format', 'json',
      '--output', 'results.json',
      '--domain', 'security',
      '--limit', '10',
    ]);

    expect(args.command).toBe('run');
    expect(args.adapter).toBe('semgrep');
    expect(args.corpus).toBe('./corpus/v0.1/');
    expect(args.format).toBe('json');
    expect(args.output).toBe('results.json');
    expect(args.domain).toBe('security');
    expect(args.limit).toBe(10);
  });

  it('should parse short flags', () => {
    const args = parseCliArgs([
      'run',
      '-a', 'aqe',
      '-c', './corpus/',
      '-f', 'markdown',
      '-o', 'out.md',
    ]);

    expect(args.adapter).toBe('aqe');
    expect(args.corpus).toBe('./corpus/');
    expect(args.format).toBe('markdown');
    expect(args.output).toBe('out.md');
  });

  it('should parse help flag', () => {
    const args = parseCliArgs(['--help']);
    expect(args.help).toBe(true);
  });

  it('should parse version flag', () => {
    const args = parseCliArgs(['--version']);
    expect(args.version).toBe(true);
  });

  it('should parse score command with input', () => {
    const args = parseCliArgs(['score', '--input', 'results.json']);
    expect(args.command).toBe('score');
    expect(args.input).toBe('results.json');
  });

  it('should parse validate-corpus command', () => {
    const args = parseCliArgs(['validate-corpus', '--corpus', './corpus/']);
    expect(args.command).toBe('validate-corpus');
    expect(args.corpus).toBe('./corpus/');
  });

  it('should default format to table', () => {
    const args = parseCliArgs(['run', '-a', 'test', '-c', './corpus/']);
    expect(args.format).toBe('table');
  });

  it('should return undefined command when no positional given', () => {
    const args = parseCliArgs([]);
    expect(args.command).toBeUndefined();
  });

  it('should handle invalid limit gracefully', () => {
    const args = parseCliArgs(['run', '--limit', 'abc']);
    expect(args.limit).toBeUndefined();
  });
});

// ─── 2. Table Formatter ─────────────────────────────────────────────────────

describe('formatTable', () => {
  it('should produce a table with header and aggregate row', () => {
    const metrics = makeMetrics();
    const output = formatTable(metrics);

    expect(output).toContain('Domain');
    expect(output).toContain('Precision');
    expect(output).toContain('Recall');
    expect(output).toContain('F1');
    expect(output).toContain('Fabrication Rate');
    expect(output).toContain('AGGREGATE');
    expect(output).toContain('0.89');
    expect(output).toContain('0.82');
    expect(output).toContain('0.85');
    expect(output).toContain('0.01');
  });

  it('should include domain rows when domain metrics provided', () => {
    const metrics = makeMetrics();
    const domainMet = makeDomainMetrics();
    const output = formatTable(metrics, domainMet);

    expect(output).toContain('security');
    expect(output).toContain('defects');
    expect(output).toContain('0.95');
    expect(output).toContain('0.88');
    expect(output).toContain('0.91');
    expect(output).toContain('AGGREGATE');
  });

  it('should use box-drawing separators', () => {
    const output = formatTable(makeMetrics());
    const lines = output.split('\n');

    // First and last lines should be separators
    expect(lines[0]).toMatch(/^\+[-+]+\+$/);
    expect(lines[lines.length - 1]).toMatch(/^\+[-+]+\+$/);
  });

  it('should handle metrics with zero values', () => {
    const metrics = makeMetrics({
      precision: 0,
      recall: 0,
      f1: 0,
      fabrication_rate: 0,
    });
    const output = formatTable(metrics);

    expect(output).toContain('0.00');
  });
});

// ─── 3. JSON Formatter ──────────────────────────────────────────────────────

describe('formatJSON', () => {
  it('should produce valid JSON', () => {
    const data = { metrics: makeMetrics(), domain_metrics: makeDomainMetrics() };
    const output = formatJSON(data);

    expect(() => JSON.parse(output)).not.toThrow();
  });

  it('should pretty-print with 2-space indent', () => {
    const data = { key: 'value' };
    const output = formatJSON(data);

    expect(output).toBe(JSON.stringify(data, null, 2));
  });

  it('should handle nested objects', () => {
    const data = { nested: { deep: { value: 42 } } };
    const output = formatJSON(data);
    const parsed = JSON.parse(output);

    expect(parsed.nested.deep.value).toBe(42);
  });

  it('should handle arrays', () => {
    const data = [1, 2, 3];
    const output = formatJSON(data);
    const parsed = JSON.parse(output);

    expect(parsed).toEqual([1, 2, 3]);
  });
});

// ─── 4. Markdown Formatter ──────────────────────────────────────────────────

describe('formatMarkdown', () => {
  it('should produce a valid Markdown table', () => {
    const metrics = makeMetrics();
    const output = formatMarkdown(metrics);

    expect(output).toContain('## AQB Evaluation Results');
    expect(output).toContain('| Domain | Precision | Recall | F1 | Fabrication Rate |');
    expect(output).toContain('|--------|-----------|--------|----|------------------|');
    expect(output).toContain('**AGGREGATE**');
  });

  it('should include domain rows when provided', () => {
    const output = formatMarkdown(makeMetrics(), makeDomainMetrics());

    expect(output).toContain('| security |');
    expect(output).toContain('| defects |');
  });

  it('should include additional metrics section', () => {
    const output = formatMarkdown(makeMetrics());

    expect(output).toContain('### Additional Metrics');
    expect(output).toContain('Severity-Weighted Recall');
    expect(output).toContain('False Positive Rate');
    expect(output).toContain('Total Latency');
    expect(output).toContain('Mean Time to Detect');
  });

  it('should handle Infinity findings_per_dollar gracefully', () => {
    const metrics = makeMetrics({ findings_per_dollar: Infinity });
    const output = formatMarkdown(metrics);

    // Should NOT include a line with "Findings per Dollar" when value is Infinity
    expect(output).not.toContain('Findings per Dollar');
  });

  it('should include findings_per_dollar when finite', () => {
    const metrics = makeMetrics({ findings_per_dollar: 50.5, token_cost_usd: 0.2 });
    const output = formatMarkdown(metrics);

    expect(output).toContain('Findings per Dollar');
    expect(output).toContain('50.50');
  });
});

// ─── 5. Help and Version ────────────────────────────────────────────────────

describe('Help and Version', () => {
  it('should include all commands in help text', () => {
    const help = getHelpText();

    expect(help).toContain('run');
    expect(help).toContain('score');
    expect(help).toContain('validate-corpus');
  });

  it('should include usage and options in help text', () => {
    const help = getHelpText();

    expect(help).toContain('Usage:');
    expect(help).toContain('--adapter');
    expect(help).toContain('--corpus');
    expect(help).toContain('--format');
    expect(help).toContain('--help');
    expect(help).toContain('--version');
    expect(help).toContain('aqe');
    expect(help).toContain('claude-cli');
  });

  it('should include examples in help text', () => {
    const help = getHelpText();

    expect(help).toContain('Examples:');
    expect(help).toContain('aqb run --adapter');
    expect(help).toContain('aqb score');
    expect(help).toContain('aqb validate-corpus');
  });

  it('should return a version string', () => {
    const version = getVersion();

    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

// ─── 6. Run Command ─────────────────────────────────────────────────────────

describe('runCommand', () => {
  beforeEach(() => {
    registry.clear();
  });

  afterEach(() => {
    registry.clear();
  });

  it('should throw CliError with exit code 2 when adapter flag is missing', async () => {
    const args = parseCliArgs(['run', '--corpus', './corpus/']);

    await expect(runCommand(args)).rejects.toThrow(CliError);
    try {
      await runCommand(args);
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(2);
    }
  });

  it('should throw CliError with exit code 2 when corpus flag is missing', async () => {
    const args = parseCliArgs(['run', '--adapter', 'test']);

    await expect(runCommand(args)).rejects.toThrow(CliError);
    try {
      await runCommand(args);
    } catch (err) {
      expect((err as CliError).exitCode).toBe(2);
    }
  });

  it('should throw CliError with exit code 3 when adapter not found', async () => {
    const args = parseCliArgs(['run', '--adapter', 'nonexistent', '--corpus', './corpus/']);

    await expect(runCommand(args)).rejects.toThrow(CliError);
    try {
      await runCommand(args);
    } catch (err) {
      expect((err as CliError).exitCode).toBe(3);
      expect((err as CliError).message).toContain('nonexistent');
    }
  });

  it('should include available adapters in error when adapter not found', async () => {
    registry.register(makeMockAdapter());
    const args = parseCliArgs(['run', '--adapter', 'nonexistent', '--corpus', './corpus/']);

    try {
      await runCommand(args);
    } catch (err) {
      expect((err as CliError).message).toContain('test-adapter');
    }
  });

  it('should include both TP and FP findings in JSON output', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-cli-run-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'sample.json'),
        JSON.stringify({
          id: 'security-sqli-001',
          domain: 'security',
          category: 'sql-injection',
          language: 'typescript',
          difficulty: 2,
          files: [{ path: 'src/app.ts', content: 'const q = input;\nconst x = 1;' }],
          ground_truth: {
            issues: [{
              type: 'CWE-89',
              severity: 'high',
              location: { file: 'src/app.ts', line_start: 1, line_end: 1 },
              description: 'sqli',
              fix_available: true,
            }],
            false_positives: [],
          },
          metadata: {
            source: 'synthetic',
            sourcing_method: 'synthetic',
            human_verified: false,
            verification_date: '2026-01-01',
            verified_by: ['r1', 'r2'],
          },
        }),
      );

      registry.register({
        name: 'tp-fp-adapter',
        version: '1.0.0',
        async analyze(): Promise<Finding[]> {
          return [
            {
              id: 'f-tp',
              domain: 'security',
              category: 'CWE-89',
              severity: 'high',
              confidence: 0.9,
              location: { file: 'src/app.ts', line_start: 1, line_end: 1 },
              description: 'real sqli',
            },
            {
              id: 'f-fp',
              domain: 'security',
              category: 'CWE-79',
              severity: 'low',
              confidence: 0.5,
              location: { file: 'src/app.ts', line_start: 2, line_end: 2 },
              description: 'false alarm',
            },
          ];
        },
      });

      const args = parseCliArgs([
        'run', '--adapter', 'tp-fp-adapter', '--corpus', tmpDir, '--format', 'json', '--in-process',
      ]);
      const parsed = JSON.parse(await runCommand(args)) as { findings: Finding[] };
      expect(parsed.findings).toHaveLength(2);
      expect(parsed.findings.map((f) => f.id)).toEqual(['f-tp', 'f-fp']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ─── 7. Score Command ───────────────────────────────────────────────────────

describe('scoreCommand', () => {
  it('should throw CliError with exit code 2 when input flag is missing', async () => {
    const args = parseCliArgs(['score']);

    await expect(scoreCommand(args)).rejects.toThrow(CliError);
    try {
      await scoreCommand(args);
    } catch (err) {
      expect((err as CliError).exitCode).toBe(2);
    }
  });

  it('should throw CliError with exit code 2 for non-existent file', async () => {
    const args = parseCliArgs(['score', '--input', '/tmp/nonexistent-results-file.json']);

    await expect(scoreCommand(args)).rejects.toThrow(CliError);
    try {
      await scoreCommand(args);
    } catch (err) {
      expect((err as CliError).exitCode).toBe(2);
      expect((err as CliError).message).toContain('Failed to read');
    }
  });

  it('should preserve domain sample counts, latencies, and zero-finding domains when rescoring', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-cli-score-'));
    const inputPath = path.join(tmpDir, 'result.json');
    try {
      fs.writeFileSync(
        inputPath,
        JSON.stringify({
          tool: 'test-tool',
          version: '1.0.0',
          run_id: 'run_1',
          timestamp: '2026-12-30T00:00:00.000Z',
          corpus_version: 'v0.1',
          findings: [],
          matches: {
            true_positives: [],
            false_positives: [],
            false_negatives: [{
              sample_id: 'defects-001',
              domain: 'defects',
              ground_truth: {
                type: 'null-deref',
                severity: 'high',
                location: { file: 'a.ts', line_start: 1, line_end: 1 },
                description: 'null',
                fix_available: false,
              },
            }],
            true_negatives: 0,
          },
          metrics: makeMetrics({ precision: 0.99, recall: 0.99, f1: 0.99 }),
          domain_metrics: {
            defects: { precision: 0.99, recall: 0.99, f1: 0.99, samples_evaluated: 5, avg_latency_ms: 42 },
          },
          difficulty_metrics: {},
          language_metrics: {},
        }),
      );

      const args = parseCliArgs(['score', '--input', inputPath, '--format', 'json']);
      const parsed = JSON.parse(await scoreCommand(args)) as {
        metrics: AQBMetrics;
        domain_metrics: Record<string, DomainMetrics>;
      };
      expect(parsed.metrics.recall).toBe(0);
      expect(parsed.domain_metrics.defects).toBeDefined();
      expect(parsed.domain_metrics.defects.recall).toBe(0);
      expect(parsed.domain_metrics.defects.samples_evaluated).toBe(5);
      expect(parsed.domain_metrics.defects.avg_latency_ms).toBe(42);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ─── 8. Validate-Corpus Command ─────────────────────────────────────────────

describe('validateCorpusCommand', () => {
  it('should throw CliError with exit code 2 when corpus flag is missing', async () => {
    const args = parseCliArgs(['validate-corpus']);

    await expect(validateCorpusCommand(args)).rejects.toThrow(CliError);
    try {
      await validateCorpusCommand(args);
    } catch (err) {
      expect((err as CliError).exitCode).toBe(2);
    }
  });

  it('should succeed for an empty directory (0 samples, 0 errors)', async () => {
    // Empty directory has 0 samples, which validates as valid (no errors)
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-test-'));

    try {
      const args = parseCliArgs(['validate-corpus', '--corpus', tmpDir]);
      const output = await validateCorpusCommand(args);

      expect(output).toContain('Status: VALID');
      expect(output).toContain('Total samples:   0');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('should return INVALID and throw for corpus with invalid samples', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-test-'));
    const samplePath = path.join(tmpDir, 'bad-sample.json');

    // Write an invalid sample (missing required fields)
    fs.writeFileSync(samplePath, JSON.stringify({
      id: 'bad-sample',
      domain: 'invalid-domain',
    }), 'utf-8');

    try {
      const args = parseCliArgs(['validate-corpus', '--corpus', tmpDir]);

      await expect(validateCorpusCommand(args)).rejects.toThrow(CliError);

      try {
        await validateCorpusCommand(args);
      } catch (err) {
        expect(err).toBeInstanceOf(CliError);
        expect((err as CliError).exitCode).toBe(4);
        expect((err as CliError).message).toContain('INVALID');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ─── 9. CliError ────────────────────────────────────────────────────────────

describe('CliError', () => {
  it('should carry an exit code', () => {
    const err = new CliError('test error', 3);

    expect(err.message).toBe('test error');
    expect(err.exitCode).toBe(3);
    expect(err.name).toBe('CliError');
    expect(err).toBeInstanceOf(Error);
  });
});

// ─── 10. Main entry point ───────────────────────────────────────────────────

describe('main', () => {
  let originalLog: typeof console.log;
  let originalError: typeof console.error;
  let logs: string[];
  let errors: string[];
  let originalExitCode: number | undefined;

  beforeEach(() => {
    originalLog = console.log;
    originalError = console.error;
    originalExitCode = process.exitCode;
    logs = [];
    errors = [];
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
  });

  afterEach(() => {
    console.log = originalLog;
    console.error = originalError;
    process.exitCode = originalExitCode;
    registry.clear();
  });

  it('should print help when --help flag is passed', async () => {
    await main(['--help']);

    expect(logs.length).toBeGreaterThan(0);
    expect(logs[0]).toContain('AQB');
    expect(logs[0]).toContain('Usage:');
    expect(process.exitCode).toBe(0);
  });

  it('should print version when --version flag is passed', async () => {
    await main(['--version']);

    expect(logs.length).toBe(1);
    expect(logs[0]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(process.exitCode).toBe(0);
  });

  it('should print help when no command given', async () => {
    await main([]);

    expect(logs.length).toBeGreaterThan(0);
    expect(logs[0]).toContain('Usage:');
    expect(process.exitCode).toBe(0);
  });

  it('should set exit code 2 for unknown command', async () => {
    await main(['unknown-command']);

    expect(errors.some(e => e.includes('Unknown command'))).toBe(true);
    expect(process.exitCode).toBe(2);
  });

  it('should set exit code 2 for run without required flags', async () => {
    await main(['run']);

    expect(errors.length).toBeGreaterThan(0);
    expect(process.exitCode).toBe(2);
  });

  it('should set exit code 3 when adapter not found', async () => {
    await main(['run', '--adapter', 'nonexistent', '--corpus', '/tmp']);

    expect(errors.length).toBeGreaterThan(0);
    expect(process.exitCode).toBe(3);
  });
});
