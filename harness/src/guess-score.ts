/**
 * Blind-guess baseline and guess-neutral score.
 *
 * A blind guesser picks locations and issue types without reading the code. It
 * still earns some credit, so raw recall and finding counts reward volume.
 * The guess-neutral score prices a wrong finding so that guessing is worth
 * nothing: a correct finding earns 1 and a wrong one costs p / (1 - p), where
 * p is the credit a blind guess earns on average. A partial match splits the
 * two by its match score. A blind guess then has expected value
 * p - (1 - p) * p / (1 - p) = 0.
 *
 * p is measured per domain, as the domain is shown to tools, over the whole
 * corpus (clean samples included, because a guesser cannot tell them apart).
 * It is the better of two strategies: a random single line, and the whole
 * file. The second matters because a range covering the file overlaps every
 * multi-line issue in it.
 *
 * Guessers that use knowledge about the corpus (the most common type in a
 * domain, typical line numbers) can still score above zero.
 */

import { createHash } from 'node:crypto';
import { issueTypesFor } from './issue-types.js';
import { matchFindings } from './matcher.js';
import { presentedDomain, toAdapterSample } from './redact.js';
import { mulberry32 } from './statistics.js';
import type {
  AdapterSample,
  CorpusSample,
  Domain,
  Finding,
  MatchedFinding,
  UnmatchedFinding,
} from './types.js';

export const DEFAULT_GUESS_SEED = 42;
export const DEFAULT_GUESS_TRIALS = 200;

export type GuessStrategy = 'single-line' | 'whole-file';

const STRATEGIES: GuessStrategy[] = ['single-line', 'whole-file'];

export interface GuessOptions {
  seed?: number;
  /** Guesses per sample and strategy */
  trials?: number;
}

export interface BlindHitRate {
  /** Mean credit per blind guess: the better of the two strategies */
  p: number;
  by_strategy: Record<GuessStrategy, number>;
}

export interface GuessNeutralScore {
  /** Credit earned minus the price of wrong findings; 0 is blind guessing */
  score: number;
  /** Score of a tool that reports exactly the ground truth */
  max_score: number;
  /** score / max_score, or null when the samples hold no issues */
  normalized: number | null;
  hit_rate_by_domain: Partial<Record<Domain, BlindHitRate>>;
  seed: number;
  trials: number;
}

/** What one sample contributed to a run. */
export interface ScoredSample {
  sample: CorpusSample;
  true_positives: MatchedFinding[];
  false_positives: UnmatchedFinding[];
}

/** Line counts are asked for once per guess, so they are kept per file object. */
const LINE_COUNTS = new WeakMap<object, number>();

function lineCount(file: { content: string }): number {
  let lines = LINE_COUNTS.get(file);
  if (lines === undefined) {
    lines = file.content.split('\n').length;
    LINE_COUNTS.set(file, lines);
  }
  return lines;
}

/** Hit rates already measured in this process, by corpus content, seed and trials. */
const MEASURED = new Map<string, Partial<Record<Domain, BlindHitRate>>>();

/** A generator seeded from any string, so that call order does not matter. */
export function seededRng(key: string): () => number {
  return mulberry32(createHash('sha256').update(key).digest().readInt32BE(0));
}

/**
 * One guess. It takes the label-free view and uses only file names, line
 * counts and the published type vocabulary.
 */
export function blindGuess(
  sample: AdapterSample,
  rng: () => number,
  strategy: GuessStrategy,
  fileIndex = Math.floor(rng() * sample.files.length),
): Finding {
  const file = sample.files[fileIndex];
  const lines = lineCount(file);
  const types = issueTypesFor(sample.domain);
  const line = 1 + Math.floor(rng() * lines);
  return {
    id: `${sample.id}-guess-${fileIndex}`,
    domain: sample.domain,
    category: types[Math.floor(rng() * types.length)] ?? 'unknown',
    severity: 'medium',
    confidence: 0,
    location: {
      file: file.path,
      line_start: strategy === 'whole-file' ? 1 : line,
      line_end: strategy === 'whole-file' ? lines : line,
    },
    description: 'blind guess',
  };
}

/** Measure the blind-guess hit rate of each presented domain. Deterministic. */
export function measureBlindHitRates(
  samples: CorpusSample[],
  options: GuessOptions = {},
): Partial<Record<Domain, BlindHitRate>> {
  const seed = options.seed ?? DEFAULT_GUESS_SEED;
  const trials = options.trials ?? DEFAULT_GUESS_TRIALS;

  // A run measures the whole corpus each time; the same corpus gives the same
  // rates, so a process that runs many evaluations pays for it once.
  const hash = createHash('sha256').update(`${seed}:${trials}`);
  for (const sample of [...samples].sort((a, b) => a.id.localeCompare(b.id))) {
    hash.update(JSON.stringify([sample.id, sample.domain, sample.files, sample.ground_truth]));
  }
  const key = hash.digest('hex');
  const known = MEASURED.get(key);
  if (known) return structuredClone(known);

  const totals = new Map<Domain, { guesses: number; credit: Record<GuessStrategy, number> }>();

  // Sorted so that floating-point sums do not depend on load order
  for (const sample of [...samples].sort((a, b) => a.id.localeCompare(b.id))) {
    if (sample.files.length === 0) continue;
    const view = toAdapterSample(sample);
    const domain = presentedDomain(sample.domain);
    const total = totals.get(domain) ?? { guesses: 0, credit: { 'single-line': 0, 'whole-file': 0 } };
    totals.set(domain, total);
    total.guesses += trials;

    for (const strategy of STRATEGIES) {
      const rng = seededRng(`${seed}:${strategy}:${sample.id}`);
      for (let i = 0; i < trials; i++) {
        const match = matchFindings([blindGuess(view, rng, strategy)], sample).true_positives[0];
        total.credit[strategy] += match?.match_score ?? 0;
      }
    }
  }

  const rates: Partial<Record<Domain, BlindHitRate>> = {};
  for (const [domain, { guesses, credit }] of totals) {
    const by_strategy = {
      'single-line': guesses > 0 ? credit['single-line'] / guesses : 0,
      'whole-file': guesses > 0 ? credit['whole-file'] / guesses : 0,
    };
    rates[domain] = { p: Math.max(...Object.values(by_strategy)), by_strategy };
  }
  MEASURED.set(key, structuredClone(rates));
  return rates;
}

/**
 * Score a run against the measured hit rates.
 *
 * @param attempted - every sample the tool was asked about, including failed ones
 * @param scored - matches for the samples that returned
 */
export function computeGuessNeutral(
  attempted: CorpusSample[],
  scored: ScoredSample[],
  rates: Partial<Record<Domain, BlindHitRate>>,
  options: GuessOptions = {},
): GuessNeutralScore {
  // A domain where every guess hits cannot tell knowledge from luck.
  const informative = (domain: Domain) => (rates[presentedDomain(domain)]?.p ?? 0) < 1;

  let score = 0;
  for (const { sample, true_positives, false_positives } of scored) {
    if (!informative(sample.domain)) continue;
    const p = rates[presentedDomain(sample.domain)]?.p ?? 0;
    const credit = true_positives.reduce((sum, m) => sum + m.match_score, 0);
    const wrong = true_positives.length + false_positives.length - credit;
    score += credit - (p / (1 - p)) * wrong;
  }

  const max_score = attempted
    .filter((s) => informative(s.domain))
    .reduce((sum, s) => sum + s.ground_truth.issues.length, 0);

  return {
    score,
    max_score,
    normalized: max_score > 0 ? score / max_score : null,
    hit_rate_by_domain: rates,
    seed: options.seed ?? DEFAULT_GUESS_SEED,
    trials: options.trials ?? DEFAULT_GUESS_TRIALS,
  };
}

/** One line for terminal and Markdown output. */
export function formatGuessNeutralLine(result: GuessNeutralScore): string {
  const share = result.normalized === null ? 'n/a' : result.normalized.toFixed(3);
  return (
    `Guess-neutral score: ${result.score.toFixed(1)} of ${result.max_score} (${share}); ` +
    '0 = blind guessing'
  );
}
