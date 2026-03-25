#!/usr/bin/env node

/**
 * AQB CLI Entry Point
 *
 * Provides command-line access to the AQB evaluation harness.
 * Commands: run, score, validate-corpus
 *
 * Uses Node.js built-in parseArgs (no external CLI frameworks).
 */

import { parseArgs } from 'node:util';
import * as fs from 'node:fs';
import * as crypto from 'node:crypto';

import type {
  AQBResult,
  AQBMetrics,
  CorpusSample,
  Domain,
  DomainMetrics,
  Finding,
  MatchedFinding,
  UnmatchedFinding,
  MissedIssue,
} from './types.js';
import { matchFindings } from './matcher.js';
import { computeMetrics, computeDomainMetrics } from './metrics.js';
import { loadCorpusFromDirectory } from './corpus/loader.js';
import { validateCorpus } from './corpus/validator.js';
import { loadManifest } from './corpus/loader.js';
import { registry } from './adapters/registry.js';
import { formatTable, formatJSON, formatMarkdown } from './cli/formatters.js';

// ─── Version ────────────────────────────────────────────────────────────────

const PACKAGE_VERSION = '0.1.0';

// ─── Help Text ──────────────────────────────────────────────────────────────

const HELP_TEXT = `
AQB - Agentic Quality Benchmark CLI (v${PACKAGE_VERSION})

Usage: aqb <command> [options]

Commands:
  run               Run evaluation against a corpus
  score             Compute metrics from a results JSON file
  validate-corpus   Validate corpus samples

Options:
  -h, --help        Show this help message
  -v, --version     Show version number

Run Options:
  -a, --adapter <name>     Adapter name (required)
  -c, --corpus <path>      Path to corpus directory (required)
  -o, --output <path>      Save results to file (default: stdout)
  -f, --format <format>    Output format: table, json, markdown (default: table)
  --domain <domain>        Filter to specific domain
  --limit <n>              Process only first N samples

Score Options:
  --input <path>           Path to results JSON file (required)
  -f, --format <format>    Output format: table, json, markdown (default: table)

Validate-Corpus Options:
  -c, --corpus <path>      Path to corpus directory (required)

Examples:
  aqb run --adapter semgrep --corpus ./corpus/v0.1/
  aqb run --adapter aqe --corpus ./corpus/v0.1/ --format json --output results.json
  aqb score --input results.json --format table
  aqb validate-corpus --corpus ./corpus/v0.1/
`.trim();

// ─── Arg Parsing ────────────────────────────────────────────────────────────

export interface ParsedArgs {
  command: string | undefined;
  adapter?: string;
  corpus?: string;
  output?: string;
  format: string;
  help: boolean;
  version: boolean;
  input?: string;
  domain?: string;
  limit?: number;
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      adapter: { type: 'string', short: 'a' },
      corpus: { type: 'string', short: 'c' },
      output: { type: 'string', short: 'o' },
      format: { type: 'string', short: 'f', default: 'table' },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
      input: { type: 'string' },
      domain: { type: 'string' },
      limit: { type: 'string' },
    },
    allowPositionals: true,
    strict: false,
  });

  const limitStr = values.limit as string | undefined;
  const limit = limitStr ? parseInt(limitStr, 10) : undefined;

  return {
    command: positionals[0] as string | undefined,
    adapter: values.adapter as string | undefined,
    corpus: values.corpus as string | undefined,
    output: values.output as string | undefined,
    format: (values.format as string) || 'table',
    help: Boolean(values.help),
    version: Boolean(values.version),
    input: values.input as string | undefined,
    domain: values.domain as string | undefined,
    limit: limit !== undefined && !Number.isNaN(limit) ? limit : undefined,
  };
}

// ─── Commands ───────────────────────────────────────────────────────────────

/**
 * Run evaluation: load adapter, load corpus, analyze, match, compute metrics.
 *
 * Exit codes:
 *   0 = success
 *   2 = config error (missing flags)
 *   3 = adapter error (adapter not found)
 */
export async function runCommand(args: ParsedArgs): Promise<string> {
  if (!args.adapter) {
    throw new CliError('Missing required flag: --adapter <name>', 2);
  }
  if (!args.corpus) {
    throw new CliError('Missing required flag: --corpus <path>', 2);
  }

  // Resolve adapter from registry
  const adapter = registry.get(args.adapter);
  if (!adapter) {
    const available = registry.list();
    const msg = available.length > 0
      ? `Adapter "${args.adapter}" not found. Available: ${available.join(', ')}`
      : `Adapter "${args.adapter}" not found. No adapters registered.`;
    throw new CliError(msg, 3);
  }

  // Load corpus
  let samples: CorpusSample[];
  try {
    samples = loadCorpusFromDirectory(args.corpus);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`Failed to load corpus: ${message}`, 2);
  }

  if (samples.length === 0) {
    throw new CliError(`No corpus samples found in: ${args.corpus}`, 2);
  }

  // Filter by domain if specified
  if (args.domain) {
    samples = samples.filter(s => s.domain === args.domain);
    if (samples.length === 0) {
      throw new CliError(`No samples found for domain: ${args.domain}`, 2);
    }
  }

  // Apply limit
  if (args.limit !== undefined && args.limit > 0) {
    samples = samples.slice(0, args.limit);
  }

  // Setup adapter
  if (adapter.setup) {
    await adapter.setup();
  }

  // Run evaluation
  const allTP: MatchedFinding[] = [];
  const allFP: UnmatchedFinding[] = [];
  const allFN: MissedIssue[] = [];
  const domainLatencies: Record<string, number[]> = {};
  const domainSampleCounts: Record<string, number> = {};
  let totalLatencyMs = 0;

  for (const sample of samples) {
    const startTime = performance.now();
    const findings = await adapter.analyze(sample);
    const elapsed = performance.now() - startTime;
    totalLatencyMs += elapsed;

    // Track per-domain latency
    if (!domainLatencies[sample.domain]) {
      domainLatencies[sample.domain] = [];
    }
    domainLatencies[sample.domain].push(elapsed);
    domainSampleCounts[sample.domain] = (domainSampleCounts[sample.domain] || 0) + 1;

    const matchResult = matchFindings(findings, sample);
    allTP.push(...matchResult.true_positives);
    allFP.push(...matchResult.false_positives);
    allFN.push(...matchResult.false_negatives);
  }

  // Teardown adapter
  if (adapter.teardown) {
    await adapter.teardown();
  }

  // Compute metrics
  const metrics = computeMetrics({
    true_positives: allTP,
    false_positives: allFP,
    false_negatives: allFN,
    true_negatives: 0,
    total_latency_ms: totalLatencyMs,
    token_cost_usd: 0,
  });

  const domainMet = computeDomainMetrics(
    allTP,
    allFP,
    allFN,
    domainLatencies as Record<Domain, number[]>,
    domainSampleCounts as Record<Domain, number>,
  );

  // Build result
  const result: AQBResult = {
    tool: adapter.name,
    version: adapter.version,
    run_id: `run_${crypto.randomUUID().slice(0, 8)}`,
    timestamp: new Date().toISOString(),
    corpus_version: '0.1',
    findings: allTP.map(tp => tp.finding),
    matches: {
      true_positives: allTP,
      false_positives: allFP,
      false_negatives: allFN,
      true_negatives: 0,
    },
    metrics,
    domain_metrics: domainMet,
    difficulty_metrics: { 1: { recall: 0 }, 2: { recall: 0 }, 3: { recall: 0 }, 4: { recall: 0 }, 5: { recall: 0 } },
    language_metrics: {} as AQBResult['language_metrics'],
  };

  // Format output
  const output = formatOutput(args.format, metrics, domainMet, result);

  // Write to file or return for stdout
  if (args.output) {
    fs.writeFileSync(args.output, output, 'utf-8');
    return `Results written to ${args.output}`;
  }

  return output;
}

/**
 * Score command: read results JSON, compute metrics, output scorecard.
 */
export async function scoreCommand(args: ParsedArgs): Promise<string> {
  if (!args.input) {
    throw new CliError('Missing required flag: --input <path>', 2);
  }

  let raw: string;
  try {
    raw = fs.readFileSync(args.input, 'utf-8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`Failed to read results file: ${message}`, 2);
  }

  let result: AQBResult;
  try {
    result = JSON.parse(raw) as AQBResult;
  } catch (err) {
    throw new CliError(`Failed to parse results JSON: ${args.input}`, 2);
  }

  // Recompute aggregate metrics from matches
  const metrics = computeMetrics({
    true_positives: result.matches.true_positives,
    false_positives: result.matches.false_positives,
    false_negatives: result.matches.false_negatives,
    true_negatives: result.matches.true_negatives || 0,
    total_latency_ms: result.metrics.total_latency_ms || 0,
    token_cost_usd: result.metrics.token_cost_usd || 0,
  });

  // Recompute domain metrics
  const domainMet = computeDomainMetrics(
    result.matches.true_positives,
    result.matches.false_positives,
    result.matches.false_negatives,
    {} as Record<Domain, number[]>,
    {} as Record<Domain, number>,
  );

  return formatOutput(args.format, metrics, domainMet, result);
}

/**
 * Validate-corpus command: load and validate corpus, print report.
 *
 * Exit codes:
 *   0 = valid
 *   4 = invalid corpus
 */
export async function validateCorpusCommand(args: ParsedArgs): Promise<string> {
  if (!args.corpus) {
    throw new CliError('Missing required flag: --corpus <path>', 2);
  }

  let samples: CorpusSample[];
  try {
    samples = loadCorpusFromDirectory(args.corpus);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`Failed to load corpus: ${message}`, 2);
  }

  const manifest = loadManifest(args.corpus);
  const result = validateCorpus(samples, manifest ?? undefined);

  const lines: string[] = [];

  lines.push('');
  lines.push('=== AQB Corpus Validation Report ===');
  lines.push('');
  lines.push(`Status: ${result.valid ? 'VALID' : 'INVALID'}`);
  lines.push(`Total samples:   ${result.stats.total_samples}`);
  lines.push(`Valid samples:   ${result.stats.valid_samples}`);
  lines.push(`Invalid samples: ${result.stats.invalid_samples}`);
  lines.push('');

  // Domain coverage
  lines.push('--- Domain Coverage ---');
  lines.push(`Covered: ${result.stats.domains_covered.length}/14`);
  if (result.stats.domains_covered.length > 0) {
    lines.push(`  Present: ${result.stats.domains_covered.join(', ')}`);
  }
  if (result.stats.domains_missing.length > 0) {
    lines.push(`  Missing: ${result.stats.domains_missing.join(', ')}`);
  }
  lines.push('');

  // Errors
  if (result.errors.length > 0) {
    lines.push(`--- Errors (${result.errors.length}) ---`);
    for (const err of result.errors) {
      lines.push(`  [${err.sample_id}] ${err.field}: ${err.message}`);
    }
    lines.push('');
  }

  // Warnings
  if (result.warnings.length > 0) {
    lines.push(`--- Warnings (${result.warnings.length}) ---`);
    for (const warn of result.warnings) {
      lines.push(`  [${warn.sample_id}] ${warn.field}: ${warn.message}`);
    }
    lines.push('');
  }

  if (result.valid && result.warnings.length === 0) {
    lines.push('No issues found. Corpus is valid.');
  }

  const report = lines.join('\n');

  if (!result.valid) {
    throw new CliError(report, 4);
  }

  return report;
}

// ─── Output Formatting ─────────────────────────────────────────────────────

function formatOutput(
  format: string,
  metrics: AQBMetrics,
  domainMetrics: Partial<Record<Domain, DomainMetrics>>,
  result?: AQBResult,
): string {
  switch (format) {
    case 'json':
      return formatJSON(result ?? { metrics, domain_metrics: domainMetrics });
    case 'markdown':
      return formatMarkdown(metrics, domainMetrics);
    case 'table':
    default:
      return formatTable(metrics, domainMetrics);
  }
}

// ─── Error Class ────────────────────────────────────────────────────────────

export class CliError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

// ─── Main ───────────────────────────────────────────────────────────────────

export function getHelpText(): string {
  return HELP_TEXT;
}

export function getVersion(): string {
  return PACKAGE_VERSION;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = parseCliArgs(argv);

  if (args.help) {
    console.log(HELP_TEXT);
    process.exitCode = 0;
    return;
  }

  if (args.version) {
    console.log(PACKAGE_VERSION);
    process.exitCode = 0;
    return;
  }

  if (!args.command) {
    console.log(HELP_TEXT);
    process.exitCode = 0;
    return;
  }

  try {
    let output: string;

    switch (args.command) {
      case 'run':
        output = await runCommand(args);
        break;
      case 'score':
        output = await scoreCommand(args);
        break;
      case 'validate-corpus':
        output = await validateCorpusCommand(args);
        break;
      default:
        console.error(`Unknown command: ${args.command}`);
        console.log(HELP_TEXT);
        process.exitCode = 2;
        return;
    }

    console.log(output);
    process.exitCode = 0;
  } catch (err) {
    if (err instanceof CliError) {
      console.error(err.message);
      process.exitCode = err.exitCode;
    } else {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Unexpected error: ${message}`);
      process.exitCode = 1;
    }
  }
}

// Run if invoked directly
const isDirectExecution =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  (process.argv[1].endsWith('/cli.ts') || process.argv[1].endsWith('/cli.js'));

if (isDirectExecution) {
  main();
}
