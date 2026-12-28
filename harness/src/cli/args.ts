/**
 * Command-line argument parsing for `aqb`.
 */

import { parseArgs } from 'node:util';

import type { ParsedArgs } from './shared.js';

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
      key: { type: 'string' },
      share: { type: 'string' },
      keep: { type: 'string' },
      runs: { type: 'string' },
      sample: { type: 'string' },
      concurrency: { type: 'string' },
      timeout: { type: 'string' },
      retries: { type: 'string' },
      'in-process': { type: 'boolean', default: false },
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
    inProcess: Boolean(values['in-process']),
    domain: values.domain as string | undefined,
    source: values.source as string | undefined,
    cache: values.cache as string | undefined,
    key: values.key as string | undefined,
    share: Number(values.share) > 0 ? Number(values.share) : undefined,
    keep: values.keep as string | undefined,
    runs: values.runs ? parseInt(values.runs as string, 10) || undefined : undefined,
    sample: values.sample ? parseInt(values.sample as string, 10) || undefined : undefined,
    concurrency: values.concurrency ? parseInt(values.concurrency as string, 10) || undefined : undefined,
    timeout: values.timeout ? parseInt(values.timeout as string, 10) || undefined : undefined,
    retries: /^\d+$/.test(String(values.retries)) ? parseInt(values.retries as string, 10) : undefined,
    limit: limit !== undefined && !Number.isNaN(limit) ? limit : undefined,
  };
}
