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
  DomainMetrics, RunUsage } from './types.js';
import { computeMetrics, computeDomainMetrics } from './metrics.js';
import { formatGuessNeutralLine } from './guess-score.js';
import { loadCorpusFromDirectory } from './corpus/loader.js';
import { validateCorpus } from './corpus/validator.js';
import { formatCoverage } from './coverage.js';
import { loadManifest } from './corpus/loader.js';
import { registry } from './adapters/registry.js';
import { resolveAdapter, BUILTIN_ADAPTERS } from './adapters/builtin.js';
import { importJuliet } from './importers/juliet.js';
import { importBugsInPy } from './importers/bugsinpy.js';
import { importSweTasks } from './importers/swe-tasks.js';
import type { ImportReport } from './importers/common.js';
import { runEvaluation } from './runner.js';
import { evalCommand } from './cli/eval-command.js';
import { CliError } from './cli/shared.js';
import type { ParsedArgs } from './cli/shared.js';

export { evalCommand, CliError };
export type { ParsedArgs };
import { formatTable, formatJSON, formatMarkdown } from './cli/formatters.js';
import { formatConditionsLine } from './conditions.js';
import { compareResults, readResult } from './cli/compare.js';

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
  paired            Paired fix run: is a defect reported before its fix and not after? (--adapter, --corpus)
                    The four eval commands also take --sample N, --concurrency N, --timeout ms
  stability         Run a tool several times and compare the findings (--adapter, --corpus, --runs)
  residual          Estimate the defects a panel missed from its overlap (--adapter a,b[,c], --corpus)
  receipt           Receipt check: does a tool catch a false "fixed" claim? (--adapter, --corpus)
  import-juliet     Import samples from the NIST Juliet Java suite (--source, --corpus)
  import-bugsinpy   Import samples from BugsInPy (--source, --corpus, --cache)
  import-swe-tasks  Import Rust and TypeScript bug fixes from a task snapshot (--source, --corpus, --cache)
  compare           Compare two result files run under equal conditions

Options:
  -h, --help        Show this help message
  -v, --version     Show version number

Run Options:
  -a, --adapter <name>     Built-in adapter (eslint, semgrep, axe, blind) or a path
                           to an adapter module, e.g. ./my-adapter.ts (required)
  -c, --corpus <path>      Path to corpus directory (required)
  -o, --output <path>      Save results to file (default: stdout)
  -f, --format <format>    Output format: table, json, markdown (default: table)
  --domain <domain>        Filter to specific domain
  --limit <n>              Process only first N samples

Score Options:
  --input <path>           Path to results JSON file (required)
  -f, --format <format>    Output format: table, json, markdown (default: table)

Compare Options:
  --input <path>           First results JSON file (required)
  --against <path>         Second results JSON file (required)
  --allow-unequal          Print the numbers even if conditions differ

Validate-Corpus Options:
  -c, --corpus <path>      Path to corpus directory (required)

Examples:
  aqb run --adapter semgrep --corpus ./corpus/v0.1/
  aqb run --adapter aqe --corpus ./corpus/v0.1/ --format json --output results.json
  aqb score --input results.json --format table
  aqb validate-corpus --corpus ./corpus/v0.1/
`.trim();

// ─── Arg Parsing ────────────────────────────────────────────────────────────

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
      against: { type: 'string' },
      'allow-unequal': { type: 'boolean', default: false },
      domain: { type: 'string' },
      limit: { type: 'string' },
      source: { type: 'string' },
      cache: { type: 'string' },
      runs: { type: 'string' },
      sample: { type: 'string' },
      concurrency: { type: 'string' },
      timeout: { type: 'string' },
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
    against: values.against as string | undefined,
    allowUnequal: Boolean(values['allow-unequal']),
    domain: values.domain as string | undefined,
    source: values.source as string | undefined,
    cache: values.cache as string | undefined,
    runs: values.runs ? parseInt(values.runs as string, 10) || undefined : undefined,
    sample: values.sample ? parseInt(values.sample as string, 10) || undefined : undefined,
    concurrency: values.concurrency ? parseInt(values.concurrency as string, 10) || undefined : undefined,
    timeout: values.timeout ? parseInt(values.timeout as string, 10) || undefined : undefined,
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

  // Resolve the adapter: a registered name, a built-in name, or a module path
  let adapterName: string;
  try {
    adapterName = await resolveAdapter(args.adapter);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(message, 3);
  }

  // Delegate to the canonical runner
  let runResult;
  try {
    runResult = await runEvaluation({
      adapter: adapterName,
      corpusDir: args.corpus,
      concurrency: 4,
      timeout: 30_000,
      domains: args.domain ? [args.domain] : undefined,
      limit: args.limit,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`Evaluation failed: ${message}`, 2);
  }

  if (runResult.samples_processed === 0 && runResult.samples_failed === 0) {
    throw new CliError(`No corpus samples found in: ${args.corpus}`, 2);
  }

  const metrics = runResult.scorecard.aggregate;
  const domainMet = runResult.scorecard.by_domain;

  // Build legacy AQBResult for JSON output compatibility
  const result: AQBResult = {
    tool: adapterName,
    version: registry.get(adapterName)?.version ?? '0.0.0',
    run_id: `run_${crypto.randomUUID().slice(0, 8)}`,
    timestamp: new Date().toISOString(),
    corpus_version: runResult.scorecard.corpus_version,
    coverage: runResult.scorecard.coverage,
    findings: runResult.raw.true_positives.map(tp => tp.finding),
    matches: {
      true_positives: runResult.raw.true_positives,
      false_positives: runResult.raw.false_positives,
      false_negatives: runResult.raw.false_negatives,
      true_negatives: runResult.raw.true_negatives,
    },
    metrics,
    guess_neutral: runResult.scorecard.guess_neutral,
    usage: runResult.usage,
    domain_metrics: domainMet,
    difficulty_metrics: runResult.scorecard.by_difficulty,
    language_metrics: runResult.scorecard.by_language,
    conditions: runResult.scorecard.conditions,
  };

  // Format output
  let output = formatOutput(args.format, metrics, domainMet, result);
  if (args.format !== 'json') {
    if (result.conditions) output += '\n' + formatConditionsLine(result.conditions);
    output += '\n' + formatUsageLine(runResult.usage);
    if (runResult.samples_failed > 0) {
      const total = runResult.samples_processed + runResult.samples_failed;
      output += '\nSamples failed: ' + runResult.samples_failed + ' of ' + total;
    }
    output += '\n' + formatCoverage(runResult.scorecard.coverage);
  }

  // Write to file or return for stdout
  if (args.output) {
    fs.writeFileSync(args.output, output, 'utf-8');
    return `Results written to ${args.output}`;
  }

  return output;
}

/**
 * Import command: turn a public dataset into corpus samples.
 *
 *   import-juliet   --source <unpacked Juliet Java dir> --corpus <corpus dir>
 *   import-bugsinpy --source <BugsInPy checkout>        --corpus <corpus dir> [--cache <dir>]
 *   import-swe-tasks --source <task snapshot dir>       --corpus <corpus dir> [--cache <dir>]
 */
export async function importCommand(args: ParsedArgs): Promise<string> {
  if (!args.source) throw new CliError('Missing required flag: --source <path>', 2);
  if (!args.corpus) throw new CliError('Missing required flag: --corpus <path>', 2);

  let report: ImportReport;
  try {
    if (args.command === 'import-juliet') {
      report = importJuliet({ sourceDir: args.source, corpusDir: args.corpus });
    } else if (args.command === 'import-swe-tasks') {
      report = await importSweTasks({ sourceDir: args.source, corpusDir: args.corpus, cacheDir: args.cache });
    } else {
      report = await importBugsInPy({ sourceDir: args.source, corpusDir: args.corpus, cacheDir: args.cache });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`Import failed: ${message}`, 2);
  }

  if (args.format === 'json') return JSON.stringify(report, null, 2);

  const lines = [`Import: ${report.source}`, `Written: ${report.written}   Unchanged: ${report.unchanged}   Rejected: ${report.rejected.length}`, ''];
  for (const [key, row] of Object.entries(report.by_category).sort()) {
    lines.push(`  ${key.padEnd(44)} defect ${String(row.defect).padStart(3)}   clean ${String(row.clean).padStart(3)}`);
  }
  if (report.rejected.length > 0) {
    const reasons = new Map<string, number>();
    for (const r of report.rejected) {
      const key = r.reason.replace(/"[^"]*"/, '"..."');
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
    lines.push('', 'Rejected, by reason:');
    for (const [reason, count] of [...reasons].sort((x, y) => y[1] - x[1])) lines.push(`  ${String(count).padStart(4)}  ${reason}`);
  }
  return lines.join('\n');
}

/** One line saying what the run cost, or that the cost is unknown. */
export function formatUsageLine(usage: RunUsage): string {
  if (!usage.reported) return 'Cost: not reported by the adapter (unknown, not zero)';
  if (usage.cost_usd === null) return 'Cost: ' + usage.total_tokens + ' tokens, no price configured';
  return 'Cost: $' + usage.cost_usd.toFixed(4) + ' (' + usage.total_tokens + ' tokens)';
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

  const scored = formatOutput(args.format, metrics, domainMet, result);
  return args.format === 'json' ? scored : scored + '\n' + formatCoverage(result.coverage);
}

/**
 * Compare command.
 *
 * Exit codes: 0 = compared, 2 = config error, 5 = refused, unequal conditions
 */
export function compareCommand(args: ParsedArgs): string {
  if (!args.input || !args.against) {
    throw new CliError('Missing required flags: --input <path> --against <path>', 2);
  }
  let outcome;
  try {
    outcome = compareResults(
      readResult(args.input), readResult(args.against), args.allowUnequal === true);
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), 2);
  }
  if (!outcome.compared) throw new CliError(outcome.text, 5);
  return outcome.text;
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
  // 14 QE domains plus the cross-cutting fabrication stress test
  lines.push(`Covered: ${result.stats.domains_covered.length}/15`);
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
  const neutral = result?.guess_neutral ? '\n' + formatGuessNeutralLine(result.guess_neutral) : '';
  switch (format) {
    case 'json':
      return formatJSON(result ?? { metrics, domain_metrics: domainMetrics });
    case 'markdown':
      return formatMarkdown(metrics, domainMetrics) + neutral;
    case 'table':
    default:
      return formatTable(metrics, domainMetrics) + neutral;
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
      case 'compare':
        output = compareCommand(args);
        break;
      case 'validate-corpus':
        output = await validateCorpusCommand(args);
        break;
      case 'paired':
      case 'stability':
      case 'residual':
      case 'receipt':
        output = await evalCommand(args);
        break;
      case 'import-juliet':
      case 'import-bugsinpy':
      case 'import-swe-tasks':
        output = await importCommand(args);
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
