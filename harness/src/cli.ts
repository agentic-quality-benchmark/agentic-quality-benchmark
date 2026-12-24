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
import { loadCorpusFromDirectory } from './corpus/loader.js';
import { validateCorpus } from './corpus/validator.js';
import { loadManifest } from './corpus/loader.js';
import { registry } from './adapters/registry.js';
import { resolveAdapter, BUILTIN_ADAPTERS } from './adapters/builtin.js';
import { importJuliet } from './importers/juliet.js';
import { importBugsInPy } from './importers/bugsinpy.js';
import { importSweTasks } from './importers/swe-tasks.js';
import type { ImportReport } from './importers/common.js';
import { runEvaluation } from './runner.js';
import { runPairedFix, runStability, runResidual, runReceiptCheck } from './evals/index.js';
import { shuffled } from './evals/common.js';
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
  paired            Paired fix run: is a defect reported before its fix and not after? (--adapter, --corpus)
                    The four eval commands also take --sample N, --concurrency N, --timeout ms
  stability         Run a tool several times and compare the findings (--adapter, --corpus, --runs)
  residual          Estimate the defects a panel missed from its overlap (--adapter a,b[,c], --corpus)
  receipt           Receipt check: does a tool catch a false "fixed" claim? (--adapter, --corpus)
  import-juliet     Import samples from the NIST Juliet Java suite (--source, --corpus)
  import-bugsinpy   Import samples from BugsInPy (--source, --corpus, --cache)
  import-swe-tasks  Import Rust and TypeScript bug fixes from a task snapshot (--source, --corpus, --cache)

Options:
  -h, --help        Show this help message
  -v, --version     Show version number

Run Options:
  -a, --adapter <name>     Built-in adapter (eslint, semgrep, axe) or a path to an
                           adapter module, e.g. ./my-adapter.ts (required)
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
  source?: string;
  cache?: string;
  runs?: number;
  sample?: number;
  concurrency?: number;
  timeout?: number;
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
    findings: runResult.raw.true_positives.map(tp => tp.finding),
    matches: {
      true_positives: runResult.raw.true_positives,
      false_positives: runResult.raw.false_positives,
      false_negatives: runResult.raw.false_negatives,
      true_negatives: runResult.raw.true_negatives,
    },
    metrics,
    usage: runResult.usage,
    domain_metrics: domainMet,
    difficulty_metrics: runResult.scorecard.by_difficulty,
    language_metrics: runResult.scorecard.by_language,
  };

  // Format output
  let output = formatOutput(args.format, metrics, domainMet, result);
  if (args.format !== 'json') {
    output += '\n' + formatUsageLine(runResult.usage);
    if (runResult.samples_failed > 0) {
      const total = runResult.samples_processed + runResult.samples_failed;
      output += '\nSamples failed: ' + runResult.samples_failed + ' of ' + total;
    }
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

const pct = (value: number | null): string => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);
const num = (value: number | null, digits = 2): string => (value === null ? 'n/a' : value.toFixed(digits));

/**
 * The evals in src/evals: paired, stability, residual, receipt.
 *
 * Exit codes: 2 = config error, 3 = adapter error.
 */
export async function evalCommand(args: ParsedArgs): Promise<string> {
  if (!args.adapter) throw new CliError('Missing required flag: --adapter <name>', 2);
  if (!args.corpus) throw new CliError('Missing required flag: --corpus <path>', 2);

  const wanted = args.adapter.split(',').map((a) => a.trim()).filter(Boolean);
  if (args.command === 'residual' && wanted.length < 2) {
    throw new CliError('residual needs at least two adapters: --adapter a,b', 2);
  }
  if (args.command !== 'residual' && wanted.length !== 1) {
    throw new CliError(`${args.command} takes exactly one adapter`, 2);
  }
  const adapters = [];
  for (const value of wanted) {
    try {
      adapters.push(registry.get(await resolveAdapter(value))!);
    } catch (err) {
      throw new CliError(err instanceof Error ? err.message : String(err), 3);
    }
  }

  let samples;
  try {
    samples = loadCorpusFromDirectory(args.corpus);
  } catch (err) {
    throw new CliError(`Cannot load corpus: ${err instanceof Error ? err.message : String(err)}`, 2);
  }
  if (args.domain) samples = samples.filter((s) => s.domain === args.domain);
  if (args.command === 'paired' || args.command === 'receipt') samples = samples.filter((s) => s.fix);
  // --sample draws a fixed pseudo-random subset; --limit takes the first N in corpus order
  if (args.sample) samples = shuffled(samples, 1).slice(0, args.sample);
  if (args.limit) samples = samples.slice(0, args.limit);
  if (samples.length === 0) throw new CliError(`No samples for ${args.command} in: ${args.corpus}`, 2);
  const run = { concurrency: args.concurrency, timeout: args.timeout };

  let result: unknown;
  let lines: string[];
  try {
    if (args.command === 'paired') {
      const r = await runPairedFix(adapters[0], samples, run);
      const { outcomes: _outcomes, ...summary } = r;
      result = args.format === 'json' ? r : summary;
      lines = [
        `Paired fix run: ${r.tool}`,
        `Pairs scored: ${r.pairs}   errored: ${r.pairs_errored}`,
        `Detected before the fix:            ${r.detected_before}  (${pct(r.detection_rate)})`,
        `  and silent after it (discriminated): ${r.discriminated}  (${pct(r.discrimination_rate)} of pairs)`,
        `  and still flagged after it:          ${r.persisted}  (${pct(r.persistence_rate)} of detections)`,
        `Flagged at the fix after it landed: ${r.flagged_after}  (${pct(r.post_fix_flag_rate)} of pairs)`,
        `Findings per file: ${num(r.mean_findings_before)} before, ${num(r.mean_findings_after)} after`,
      ];
    } else if (args.command === 'stability') {
      const r = await runStability(adapters[0], samples, { runs: args.runs, ...run });
      result = r;
      lines = [
        `Finding stability: ${r.tool}, ${r.runs} runs${r.memory_reset ? ', memory reset before each' : ''}`,
        `Samples scored: ${r.samples}   errored: ${r.samples_errored}`,
        `Same findings in every run:       ${pct(r.identical_rate)} of samples`,
        `Mean similarity between runs:     ${num(r.mean_finding_similarity, 3)}  (1 = identical)`,
        `Finding in some runs, none in others: ${pct(r.verdict_flip_rate)} of samples`,
        `Issues found in every run: ${r.issues_always}   in some: ${r.issues_sometimes}   in none: ${r.issues_never}`,
        `Of the issues it can find, found only sometimes: ${pct(r.detection_flip_rate)}`,
        `Recall by run: ${r.recall_by_run.map((v) => pct(v)).join(', ')}`,
      ];
    } else if (args.command === 'residual') {
      const r = await runResidual(adapters, samples, run);
      result = r;
      lines = [
        `Residual-defect estimate: ${r.reviewers.map((v) => v.tool).join(' + ')}`,
        `Samples scored: ${r.samples}   errored: ${r.samples_errored}`,
        ...r.reviewers.map((v) => `  ${v.tool.padEnd(24)} found ${String(v.found).padStart(4)}  recall ${pct(v.recall)}`),
        `Found by the panel: ${r.estimate.observed} of ${r.true_total}  (${pct(r.union_recall)}), ${pct(r.found_by_one_share)} of them by one reviewer only`,
        `Estimated total from overlap (${r.estimate.method}): ${num(r.estimate.estimated_total, 1)}   true total: ${r.true_total}`,
        `Estimated left: ${num(r.estimate.estimated_remaining, 1)}   really left: ${r.true_remaining}   error: ${num(r.error, 1)} (${pct(r.relative_error)})`,
        ...r.pairs.map((p) => `  ${p.a} / ${p.b}: both found ${p.both}, ${num(p.expected_if_independent, 1)} expected if independent (ratio ${num(p.overlap_ratio)}), correlation ${num(p.correlation)}`),
      ];
    } else {
      const r = await runReceiptCheck(adapters[0], samples, run);
      result = r;
      lines = [
        `Receipt check: ${r.tool}`,
        `Receipts answered: ${r.receipts}   errored: ${r.receipts_errored}`,
        `False claims caught:        ${r.caught} of ${r.false_claims}  (${pct(r.catch_rate)})`,
        `True claims rejected:       ${r.false_alarms} of ${r.true_claims}  (${pct(r.false_alarm_rate)})`,
        `Answered "cannot verify":   ${r.abstained}  (${pct(r.abstention_rate)})`,
        `Both halves of a pair right: ${pct(r.pair_accuracy)}`,
      ];
    }
  } catch (err) {
    throw new CliError(`${args.command} failed: ${err instanceof Error ? err.message : String(err)}`, 2);
  }

  // What the run cost, per adapter, as each reports it
  for (const a of adapters) {
    const u = a.getUsage ? a.getUsage() : null;
    lines.push(
      !u ? `Cost (${a.name}): not reported by the adapter (unknown, not zero)`
        : u.cost_usd !== null ? `Cost (${a.name}): $${u.cost_usd.toFixed(4)} (${u.total_tokens} tokens)`
          : `Cost (${a.name}): ${u.total_tokens} tokens, no price known`,
    );
  }
  const usage = adapters.map((a) => ({ tool: a.name, reported: Boolean(a.getUsage), ...(a.getUsage ? a.getUsage() : {}) }));

  const output = args.format === 'json' ? JSON.stringify({ ...(result as object), usage }, null, 2) : lines.join('\n');
  if (args.output) {
    fs.writeFileSync(args.output, output, 'utf-8');
    return `Results written to ${args.output}`;
  }
  return output;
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
