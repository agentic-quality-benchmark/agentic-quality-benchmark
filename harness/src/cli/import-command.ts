/**
 * `aqb import-*`: turn a public dataset into corpus samples.
 */

import { importJuliet } from '../importers/juliet.js';
import { importBugsInPy } from '../importers/bugsinpy.js';
import { importSweTasks } from '../importers/swe-tasks.js';
import { importStableFiles } from '../importers/stable-files.js';
import { importAdvisories } from '../importers/advisories.js';
import type { ImportReport } from '../importers/common.js';
import { CliError } from './shared.js';
import type { ParsedArgs } from './shared.js';

/**
 * Import command: turn a public dataset into corpus samples.
 *
 *   import-juliet   --source <unpacked Juliet Java dir> --corpus <corpus dir>
 *   import-bugsinpy --source <BugsInPy checkout>        --corpus <corpus dir> [--cache <dir>]
 *   import-swe-tasks --source <task snapshot dir>       --corpus <corpus dir> [--cache <dir>]
 *   import-stable-files --source <file snapshot dir>    --corpus <corpus dir> [--cache <dir>]
 *   import-advisories --source <advisory snapshot dir>  --corpus <corpus dir> [--cache <dir>]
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
    } else if (args.command === 'import-stable-files') {
      report = await importStableFiles({ sourceDir: args.source, corpusDir: args.corpus, cacheDir: args.cache });
    } else if (args.command === 'import-advisories') {
      report = await importAdvisories({ sourceDir: args.source, corpusDir: args.corpus, cacheDir: args.cache });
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
