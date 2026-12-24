/**
 * `aqb compare`: put two result files side by side, but only if the runs were
 * given the same things.
 */

import * as fs from 'node:fs';
import { compareConditions } from '../conditions.js';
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

export function readResult(file: string): AQBResult {
  const result = JSON.parse(fs.readFileSync(file, 'utf-8')) as AQBResult;
  if (!result?.metrics || !result.tool) {
    throw new Error(`Not an AQB results file: ${file}`);
  }
  return result;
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
    outcome = compareResults(
      readResult(args.input), readResult(args.against), args.allowUnequal === true);
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), 2);
  }
  if (!outcome.compared) throw new CliError(outcome.text, 5);
  return outcome.text;
}
