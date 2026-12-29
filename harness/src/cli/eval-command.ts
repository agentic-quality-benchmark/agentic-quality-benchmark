/**
 * The eval commands: paired, stability, residual, receipt (src/evals).
 */

import * as fs from 'node:fs';

import { registry } from '../adapters/registry.js';
import { resolveAdapter } from '../adapters/builtin.js';
import { formatConditionsLine } from '../conditions.js';
import { formatCoverage } from '../coverage.js';
import { loadCorpusFromDirectory, loadCorpusManifest } from '../corpus/loader.js';
import { describeEvalRun } from '../evals/record.js';
import type { EvalKind } from '../evals/record.js';
import { runPairedFix, runStability, runResidual, runReceiptCheck } from '../evals/index.js';
import { shuffled } from '../evals/common.js';
import { DEFAULT_RETRIES } from '../retry.js';
import { CliError } from './shared.js';
import type { ParsedArgs } from './shared.js';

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
      const isolate = args.inProcess ? undefined : { callTimeoutMs: args.timeout ?? 30_000 };
      adapters.push(registry.get(await resolveAdapter(value, registry, isolate))!);
    } catch (err) {
      throw new CliError(err instanceof Error ? err.message : String(err), 3);
    }
  }

  let samples;
  let corpus;
  let manifest;
  try {
    corpus = samples = loadCorpusFromDirectory(args.corpus);
    manifest = loadCorpusManifest(args.corpus);
  } catch (err) {
    throw new CliError(`Cannot load corpus: ${err instanceof Error ? err.message : String(err)}`, 2);
  }
  if (args.domain) samples = samples.filter((s) => s.domain === args.domain);
  if (args.command === 'paired' || args.command === 'receipt') samples = samples.filter((s) => s.fix);
  // The residual estimate scores only samples with issues, so --sample N and --limit N mean N of those
  if (args.command === 'residual') samples = samples.filter((s) => s.ground_truth.issues.length > 0);
  // --sample draws a fixed pseudo-random subset; --limit takes the first N in corpus order
  if (args.sample) samples = shuffled(samples, 1).slice(0, args.sample);
  if (args.limit) samples = samples.slice(0, args.limit);
  if (samples.length === 0) throw new CliError(`No samples for ${args.command} in: ${args.corpus}`, 2);
  // The evals' own defaults, stated here so the record shows what was used
  const run = { concurrency: args.concurrency ?? 1, timeout: args.timeout ?? 30_000, retries: args.retries ?? DEFAULT_RETRIES };

  let result: { selected_ids: string[]; errored_ids: string[] };
  let parameters: Record<string, number> = {};
  let lines: string[];
  try {
    if (args.command === 'paired') {
      const r = await runPairedFix(adapters[0], samples, run);
      result = r;
      parameters = { seed: 1 };
      lines = [
        `Paired fix run: ${r.tool}`,
        `Pairs asked: ${r.pairs_attempted}   scored: ${r.pairs}   errored: ${r.pairs_errored} (counted as not detected)`,
        `Detected before the fix:            ${r.detected_before}  (${pct(r.detection_rate)} of pairs asked)`,
        `  and silent after it (discriminated): ${r.discriminated}  (${pct(r.discrimination_rate)} of pairs asked)`,
        `  and still flagged after it:          ${r.persisted}  (${pct(r.persistence_rate)} of detections)`,
        `Flagged at the fix after it landed: ${r.flagged_after}  (${pct(r.post_fix_flag_rate)} of pairs scored)`,
        `Findings per file: ${num(r.mean_findings_before)} before, ${num(r.mean_findings_after)} after`,
      ];
    } else if (args.command === 'stability') {
      const r = await runStability(adapters[0], samples, { runs: args.runs, ...run });
      result = r;
      parameters = { runs: r.runs };
      lines = [
        `Finding stability: ${r.tool}, ${r.runs} runs${r.memory_reset ? ', memory reset before each' : ''}`,
        `Samples asked: ${r.samples_attempted}   scored: ${r.samples}   errored: ${r.samples_errored} (a failed run agrees with no other)`,
        `Same findings in every run:       ${pct(r.identical_rate)} of samples asked`,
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
        `Samples scored: ${r.samples}   errored: ${r.samples_errored} (a reviewer that failed found nothing there)`,
        ...r.reviewers.map((v) => `  ${v.tool.padEnd(24)} found ${String(v.found).padStart(4)}  recall ${pct(v.recall)}`),
        `Found by the panel: ${r.estimate.observed} of ${r.true_total}  (${pct(r.union_recall)}), ${pct(r.found_by_one_share)} of them by one reviewer only`,
        `Estimated total from overlap (${r.estimate.method}): ${num(r.estimate.estimated_total, 1)}   true total: ${r.true_total}`,
        `Estimated left: ${num(r.estimate.estimated_remaining, 1)}   really left: ${r.true_remaining}   error: ${num(r.error, 1)} (${pct(r.relative_error)})`,
        ...r.pairs.map((p) => `  ${p.a} / ${p.b}: both found ${p.both}, ${num(p.expected_if_independent, 1)} expected if independent (ratio ${num(p.overlap_ratio)}), correlation ${num(p.correlation)}`),
      ];
    } else {
      const r = await runReceiptCheck(adapters[0], samples, run);
      result = r;
      parameters = { seed: 1 };
      lines = [
        `Receipt check: ${r.tool}`,
        `Receipts answered: ${r.receipts}   errored: ${r.receipts_errored} (counted as not caught)`,
        `False claims caught:        ${r.caught} of ${r.false_claims_asked} asked  (${pct(r.catch_rate)})`,
        `True claims rejected:       ${r.false_alarms} of ${r.true_claims}  (${pct(r.false_alarm_rate)})`,
        `Answered "cannot verify":   ${r.abstained}  (${pct(r.abstention_rate)})`,
        `Both halves of a pair right: ${pct(r.pair_accuracy)} of ${r.pairs_asked} pairs asked`,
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

  // What the run was given and what it covered, in the shape `aqb run` records
  const record = describeEvalRun({
    kind: args.command as EvalKind,
    adapters,
    corpus,
    manifest,
    selectedIds: result.selected_ids,
    erroredIds: result.errored_ids,
    timeout_ms: run.timeout,
    concurrency: run.concurrency,
    retries: run.retries,
    parameters,
  });
  for (const u of usage) {
    const served = (u as { served_models?: string[] }).served_models;
    lines.push(`Model served (${u.tool}): ${served?.length ? served.join(', ') : 'not reported by the adapter'}`);
  }
  lines.push(formatConditionsLine(record.conditions), formatCoverage(record.coverage));

  const output = args.format === 'json'
    ? JSON.stringify({ ...result, ...record, harness_version: record.conditions.grader.harness_version, timestamp: new Date().toISOString(), usage }, null, 2)
    : lines.join('\n');
  if (args.output) {
    fs.writeFileSync(args.output, output, 'utf-8');
    return `Results written to ${args.output}`;
  }
  return output;
}
