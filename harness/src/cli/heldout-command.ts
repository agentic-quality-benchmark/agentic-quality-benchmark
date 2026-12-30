/**
 * `aqb held-out-*`: make, open and run against the sealed held-out set.
 *
 *   held-out-keygen --key <file>
 *   held-out-select --source <candidate samples dir> --corpus <public corpus dir> --key <file> --output <empty dir> [--limit N] [--share 0.5]
 *   held-out-seal   --source <plain samples dir> --corpus <public corpus dir> --key <file> --output <sealed file>
 *   held-out-open   --input <sealed file> --key <file> --output <empty dir>
 *   held-out-run    --input <sealed file> --key <file> --adapter <name> [--against <public results.json>]
 *
 * `held-out-run` prints totals only: no sample, finding or sample id leaves it.
 * Failed samples count as missed issues, as in `aqb run`; why they failed is
 * reported by kind, never by message.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadCorpusFromDirectory } from '../corpus/loader.js';
import { validateSample } from '../corpus/validator.js';
import { resolveAdapter } from '../adapters/builtin.js';
import { registry } from '../adapters/registry.js';
import {
  checkCommitment, commitmentOf, generateKey, heldOutGap, openHeldOut, overlapWithPublic, parseKey, sealHeldOut,
  selectHeldOut,
} from '../heldout.js';
import type { HeldOutCommitment, RunCounts } from '../heldout.js';
import { samplePath, serialiseSample } from '../importers/common.js';
import { DEFAULT_RETRIES } from '../retry.js';
import { runEvaluation } from '../runner.js';
import type { AQBResult, CorpusSample } from '../types.js';
import { CliError, failuresByKind } from './shared.js';
import type { ParsedArgs } from './shared.js';

function need(value: string | undefined, flag: string): string {
  if (!value) throw new CliError(`Missing required flag: ${flag}`, 2);
  return value;
}

function readKey(file: string): Buffer {
  try {
    return parseKey(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    throw new CliError(`Cannot read the held-out key: ${err instanceof Error ? err.message : String(err)}`, 2);
  }
}

function open(args: ParsedArgs): { samples: CorpusSample[]; commitment: HeldOutCommitment | undefined } {
  const input = need(args.input, '--input <sealed file>');
  const key = readKey(need(args.key, '--key <file>'));
  let sealed: Buffer;
  let samples: CorpusSample[];
  try {
    sealed = fs.readFileSync(input);
    samples = openHeldOut(sealed, key);
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), 2);
  }
  const commitmentFile = `${input}.commitment.json`;
  if (!fs.existsSync(commitmentFile)) return { samples, commitment: undefined };
  const commitment = JSON.parse(fs.readFileSync(commitmentFile, 'utf-8')) as HeldOutCommitment;
  const problems = checkCommitment(samples, sealed, commitment);
  if (problems.length > 0) throw new CliError(`Held-out set does not match its commitment: ${problems.join('; ')}`, 2);
  return { samples, commitment };
}

function writePlain(dir: string, samples: CorpusSample[]): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const sample of samples) {
    const file = samplePath(dir, sample);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, serialiseSample(sample), { mode: 0o600 });
  }
}

function keygen(args: ParsedArgs): string {
  const file = need(args.key, '--key <file>');
  if (fs.existsSync(file)) throw new CliError(`Refusing to overwrite an existing key: ${file}`, 2);
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, `${generateKey()}\n`, { mode: 0o600, flag: 'wx' });
  return `Key written to ${file}. Keep a copy somewhere safe and outside any repository: without it the sealed set cannot be opened.`;
}

function select(args: ParsedArgs): string {
  const output = need(args.output, '--output <empty dir>');
  if (fs.existsSync(output) && fs.readdirSync(output).length > 0) throw new CliError(`Output directory is not empty: ${output}`, 2);
  const candidates = loadCorpusFromDirectory(need(args.source, '--source <candidate samples dir>'));
  const publicSamples = loadCorpusFromDirectory(need(args.corpus, '--corpus <public corpus dir>'));
  const kept = args.keep ? loadCorpusFromDirectory(args.keep) : [];
  const chosen = selectHeldOut(candidates, publicSamples, readKey(need(args.key, '--key <file>')), args.limit, args.share, kept);
  writePlain(output, chosen);
  const added = kept.length > 0 ? ` They add to the ${kept.length} samples in ${args.keep}.` : '';
  return `Chose ${chosen.length} of ${candidates.length} candidates into ${output} (candidates already public were dropped).${added}`;
}

function seal(args: ParsedArgs): string {
  const source = need(args.source, '--source <plain samples dir>');
  const publicDir = need(args.corpus, '--corpus <public corpus dir>');
  const output = need(args.output, '--output <sealed file>');
  const key = readKey(need(args.key, '--key <file>'));

  const samples = loadCorpusFromDirectory(source);
  if (samples.length === 0) throw new CliError(`No samples found in: ${source}`, 2);
  const invalid = samples.flatMap((s) => validateSample(s as unknown as Record<string, unknown>).errors.map((e) => `${s.id}: ${e.message}`));
  if (invalid.length > 0) throw new CliError(`Held-out samples are not valid:\n  ${invalid.slice(0, 10).join('\n  ')}`, 2);
  const ids = new Set<string>();
  for (const s of samples) {
    if (ids.has(s.id)) throw new CliError(`Duplicate held-out sample id: ${s.id}`, 2);
    ids.add(s.id);
  }
  const overlap = overlapWithPublic(samples, loadCorpusFromDirectory(publicDir));
  if (overlap.length > 0) {
    throw new CliError(`${overlap.length} held-out samples are already public:\n  ${overlap.slice(0, 10).join('\n  ')}`, 2);
  }

  const sealed = sealHeldOut(samples, key);
  const commitment = commitmentOf(samples, sealed, new Date().toISOString().slice(0, 10));
  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  fs.writeFileSync(output, sealed);
  fs.writeFileSync(`${output}.commitment.json`, `${JSON.stringify(commitment, null, 2)}\n`);
  return [
    `Sealed ${commitment.samples} samples (${commitment.clean_samples} clean) into ${output}`,
    `Commitment written to ${output}.commitment.json`,
    `By domain: ${Object.entries(commitment.by_domain).map(([k, v]) => `${k} ${v}`).join(', ')}`,
  ].join('\n');
}

function openTo(args: ParsedArgs): string {
  const output = need(args.output, '--output <empty dir>');
  if (fs.existsSync(output) && fs.readdirSync(output).length > 0) throw new CliError(`Output directory is not empty: ${output}`, 2);
  const { samples } = open(args);
  writePlain(output, samples);
  return `Opened ${samples.length} samples into ${output}. They are now plain files: delete them when done, and never commit them.`;
}

/** Counts for the comparison, from a results file written by `aqb run --format json`. */
export function countsOf(result: Pick<AQBResult, 'matches' | 'metrics'>): RunCounts {
  const clean = result.metrics.clean_samples_evaluated ?? 0;
  return {
    found: result.matches.true_positives.length,
    missed: result.matches.false_negatives.length,
    clean,
    clean_flagged: Math.round((result.metrics.fabrication_rate ?? 0) * clean),
  };
}

async function run(args: ParsedArgs): Promise<string> {
  need(args.adapter, '--adapter <name>');
  const { samples, commitment } = open(args);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-held-out-'));
  const timeout = args.timeout ?? 30_000;
  try {
    writePlain(dir, samples);
    let name: string;
    try {
      name = await resolveAdapter(args.adapter!, registry, args.inProcess ? undefined : { callTimeoutMs: timeout });
    } catch (err) {
      throw new CliError(err instanceof Error ? err.message : String(err), 3);
    }
    const result = await runEvaluation({
      adapter: name, corpusDir: dir, concurrency: args.concurrency ?? 4, timeout, retries: args.retries,
      domains: args.domain ? [args.domain] : undefined, limit: args.limit,
    });
    const m = result.scorecard.aggregate;
    const heldOut: RunCounts = {
      found: result.raw.true_positives.length,
      missed: result.raw.false_negatives.length,
      clean: m.clean_samples_evaluated ?? 0,
      clean_flagged: Math.round((m.fabrication_rate ?? 0) * (m.clean_samples_evaluated ?? 0)),
    };
    const summary: Record<string, unknown> = {
      tool: name,
      version: registry.get(name)?.version,
      held_out: {
        samples_scored: result.samples_processed,
        samples_failed: result.samples_failed,
        commitment: commitment?.content_sha256 ?? null,
        precision: m.precision, recall: m.recall, f1: m.f1, fabrication_rate: m.fabrication_rate,
        ...heldOut,
        failures: failuresByKind(result.errors),
      },
      usage: result.usage,
      budget: {
        timeout_ms: timeout, concurrency: args.concurrency ?? 4, retries: args.retries ?? DEFAULT_RETRIES,
        // The adapter's own limit on one call, when it declares one: the shorter limit is the real one
        adapter_call_timeout_ms: result.scorecard.conditions?.resources?.call_timeout_ms ?? null,
      },
    };
    if (args.against) {
      const publicResult = JSON.parse(fs.readFileSync(args.against, 'utf-8')) as AQBResult;
      if (!publicResult.matches || !publicResult.metrics) throw new CliError(`Not an AQB results file: ${args.against}`, 2);
      summary.public = { tool: publicResult.tool, version: publicResult.version, ...countsOf(publicResult) };
      summary.gap = heldOutGap(countsOf(publicResult), heldOut);
    }
    if (args.format === 'json') return JSON.stringify(summary, null, 2);

    const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
    const lines = [
      `Held-out run: ${name}`,
      `Samples: ${result.samples_processed} scored, ${result.samples_failed} failed` +
        (result.samples_failed > 0
          ? ` (${Object.entries(failuresByKind(result.errors)).map(([k, v]) => `${k} ${v}`).join(', ')}; their issues count as missed)`
          : ''),
      result.usage.reported
        ? `Cost: ${result.usage.cost_usd === null ? 'no price configured' : `$${result.usage.cost_usd.toFixed(4)}`} (${result.usage.total_tokens} tokens)`
        : 'Cost: not reported by the adapter (unknown, not zero)',
      `Precision ${pct(m.precision)}   Recall ${pct(m.recall)}   F1 ${pct(m.f1)}   Fabrication rate ${pct(m.fabrication_rate)}`,
    ];
    for (const line of (summary.gap as ReturnType<typeof heldOutGap> | undefined) ?? []) {
      const p = line.p_value === null ? 'no cases to compare' : `p = ${line.p_value.toFixed(3)}`;
      lines.push(
        `${line.measure}: public ${pct(line.public)}, held-out ${pct(line.held_out)} (${p})` +
        (line.public_better_beyond_chance ? '  <- public score is better than chance explains' : ''),
      );
    }
    return lines.join('\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function heldOutCommand(args: ParsedArgs): Promise<string> {
  switch (args.command) {
    case 'held-out-keygen': return keygen(args);
    case 'held-out-select': return select(args);
    case 'held-out-seal': return seal(args);
    case 'held-out-open': return openTo(args);
    default: return run(args);
  }
}
