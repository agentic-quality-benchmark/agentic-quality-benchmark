/**
 * `aqb compare`: put two result files side by side, but only if the runs were
 * given the same things.
 */

import * as fs from 'node:fs';
import { compareConditions } from '../conditions.js';
import type { RunConditions } from '../conditions.js';
import type { AQBResult } from '../types.js';
import { CliError } from './shared.js';
import type { ParsedArgs } from './shared.js';

export interface CompareOutcome {
  /** False when the comparison was refused */
  compared: boolean;
  text: string;
}

const ROWS = [
  ['Precision', 'precision'],
  ['Recall', 'recall'],
  ['F1', 'f1'],
  ['Severity-weighted recall', 'severity_weighted_recall'],
  ['Fabrication rate', 'fabrication_rate'],
] as const;

/** A result of `aqb paired`, `stability`, `residual` or `receipt`, as written with --format json. */
export interface EvalResultFile {
  eval: string;
  parameters?: Record<string, number>;
  tools?: Array<{ name: string; version: string }>;
  inputs_digest?: string;
  conditions?: RunConditions;
  [key: string]: unknown;
}

export function isEvalResult(value: unknown): value is EvalResultFile {
  return typeof (value as EvalResultFile | null)?.eval === 'string';
}

export function readResult(file: string): AQBResult | EvalResultFile {
  const result = JSON.parse(fs.readFileSync(file, 'utf-8')) as AQBResult | EvalResultFile;
  if (isEvalResult(result)) return result;
  if (!result?.metrics || !result.tool) {
    throw new Error(`Not an AQB results file: ${file}`);
  }
  return result;
}

/**
 * Two eval results, side by side. On top of the run conditions, the evals must
 * be the same eval with the same settings and the same extra inputs.
 */
export function compareEvalResults(a: EvalResultFile, b: EvalResultFile, allowUnequal: boolean): CompareOutcome {
  const { differences, unverified } = compareConditions(a.conditions, b.conditions);
  if (a.eval !== b.eval) differences.unshift(`eval: ${a.eval} vs ${b.eval}`);
  const same = (label: string, x: unknown, y: unknown) => {
    if (JSON.stringify(x ?? null) !== JSON.stringify(y ?? null)) {
      differences.push(`${label}: ${JSON.stringify(x ?? null)} vs ${JSON.stringify(y ?? null)}`);
    }
  };
  const sorted = (p?: Record<string, number>) => Object.entries(p ?? {}).sort(([k], [l]) => k.localeCompare(l));
  same('eval settings', sorted(a.parameters), sorted(b.parameters));
  same('fixed files and claims shown', a.inputs_digest, b.inputs_digest);

  const lines: string[] = [];
  if (differences.length > 0) {
    lines.push(allowUnequal ? 'WARNING: UNEQUAL CONDITIONS' : 'Refused: unequal conditions');
    for (const d of differences) lines.push(`  - ${d}`);
  } else if (unverified.length > 0) {
    lines.push('WARNING: CONDITIONS NOT FULLY VERIFIED');
  } else {
    lines.push('Conditions: equal');
  }
  for (const u of unverified) lines.push(`  ? ${u}`);
  if (differences.length > 0 && !allowUnequal) {
    lines.push('Use --allow-unequal to print the numbers anyway.');
    return { compared: false, text: lines.join('\n') };
  }

  const name = (r: EvalResultFile) => r.tools?.map((t) => `${t.name} ${t.version}`).join(' + ') || 'unnamed';
  const number = (v: unknown) => (typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : 'n/a');
  // Every number the eval reports at the top level; a null is a ratio with nothing under it
  const keys = Object.keys(a).filter((k) =>
    [a[k], b[k]].some((v) => typeof v === 'number') && [a[k], b[k]].every((v) => typeof v === 'number' || v === null));
  lines.push('', `| ${a.eval} | ${name(a)} | ${name(b)} |`, '|---|---|---|');
  for (const key of keys) lines.push(`| ${key} | ${number(a[key])} | ${number(b[key])} |`);
  return { compared: true, text: lines.join('\n') };
}

/**
 * Unequal conditions are refused unless `allowUnequal`, which prints the
 * numbers under a warning. Conditions that cannot be checked are flagged.
 */
export function compareResults(a: AQBResult, b: AQBResult, allowUnequal: boolean): CompareOutcome {
  const { status, differences, unverified } = compareConditions(a.conditions, b.conditions);
  const lines: string[] = [];

  if (status === 'unequal') {
    lines.push(allowUnequal ? 'WARNING: UNEQUAL CONDITIONS' : 'Refused: unequal conditions');
    for (const d of differences) lines.push(`  - ${d}`);
  } else if (status === 'unverified') {
    lines.push('WARNING: CONDITIONS NOT FULLY VERIFIED');
  } else {
    lines.push('Conditions: equal');
  }
  for (const u of unverified) lines.push(`  ? ${u}`);

  if (status === 'unequal' && !allowUnequal) {
    lines.push('Use --allow-unequal to print the numbers anyway.');
    return { compared: false, text: lines.join('\n') };
  }

  lines.push('');
  lines.push(`| Metric | ${a.tool} ${a.version} | ${b.tool} ${b.version} |`);
  lines.push('|---|---|---|');
  for (const [label, key] of ROWS) {
    lines.push(`| ${label} | ${a.metrics[key].toFixed(3)} | ${b.metrics[key].toFixed(3)} |`);
  }
  return { compared: true, text: lines.join('\n') };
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
    const a = readResult(args.input);
    const b = readResult(args.against);
    const allow = args.allowUnequal === true;
    if (isEvalResult(a) !== isEvalResult(b)) {
      throw new Error('One file is an eval result and the other a detection run; they measure different things');
    }
    outcome = isEvalResult(a) && isEvalResult(b)
      ? compareEvalResults(a, b, allow)
      : compareResults(a as AQBResult, b as AQBResult, allow);
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), 2);
  }
  if (!outcome.compared) throw new CliError(outcome.text, 5);
  return outcome.text;
}
