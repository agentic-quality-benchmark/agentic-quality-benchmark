/**
 * Residual-defect estimate.
 *
 * When several reviewers look at the same code, the overlap between what
 * they found says something about what none of them found: if two
 * independent reviewers keep finding the same defects, few are left; if
 * they find different ones, many are. This is capture-recapture, used in
 * software inspection since the 1970s.
 *
 * On a corpus the true number of defects is known, so the estimate can be
 * checked. The result answers two questions about a panel of tools:
 *
 *   - how far is "defects left", estimated from overlap alone, from the
 *     number really left?
 *   - how independent are the reviewers? The estimate assumes they are.
 *     Reviewers that miss the same defects make the panel look more
 *     complete than it is, and the estimate comes out too low.
 *
 * Only true detections are counted here. Outside a benchmark nobody knows
 * which findings are true, so the same estimate made from raw findings
 * will also carry each reviewer's false positives.
 */

import { matchFindings } from '../matcher.js';
import { toAdapterSample } from '../redact.js';
import type { AQBToolAdapter, CorpusSample } from '../types.js';
import { retryPolicy } from '../retry.js';
import { analyzeSafely, mapLimit, ratio } from './common.js';
import type { RetrySettings } from './common.js';

export interface ResidualEstimate {
  /** 'chapman' for two reviewers, 'chao' for three or more */
  method: 'chapman' | 'chao';
  /** Defects found by at least one reviewer */
  observed: number;
  /** Estimated defects in total; null when nothing was found or overlap gives no information */
  estimated_total: number | null;
  estimated_remaining: number | null;
}

/**
 * Estimate the total number of defects from who found what.
 * `found[r][i]` is true when reviewer r found defect i. Defects no reviewer
 * found may be present or absent in the matrix: they do not affect the result.
 *
 * Two reviewers: Chapman's form of the Lincoln-Petersen estimator,
 * (n1 + 1)(n2 + 1) / (m + 1) - 1. Three or more: Chao's bias-corrected
 * lower bound from the defects found exactly once (f1) and exactly twice
 * (f2), observed + ((k - 1) / k) * f1 (f1 - 1) / (2 (f2 + 1)).
 */
export function estimateTotal(found: boolean[][]): ResidualEstimate {
  const k = found.length;
  if (k < 2) throw new Error('A residual estimate needs at least two reviewers');
  const items = found[0].length;
  if (found.some((row) => row.length !== items)) throw new Error('Reviewers must cover the same defects');

  const counts = Array.from({ length: items }, (_, i) => found.reduce((n, row) => n + (row[i] ? 1 : 0), 0));
  const observed = counts.filter((c) => c > 0).length;
  const method = k === 2 ? 'chapman' : 'chao';
  if (observed === 0) return { method, observed, estimated_total: null, estimated_remaining: null };

  let total: number;
  if (k === 2) {
    const n1 = found[0].filter(Boolean).length;
    const n2 = found[1].filter(Boolean).length;
    const m = counts.filter((c) => c === 2).length;
    // One reviewer found nothing: there is no overlap to learn from
    if (n1 === 0 || n2 === 0) return { method, observed, estimated_total: null, estimated_remaining: null };
    total = ((n1 + 1) * (n2 + 1)) / (m + 1) - 1;
  } else {
    const f1 = counts.filter((c) => c === 1).length;
    const f2 = counts.filter((c) => c === 2).length;
    total = observed + ((k - 1) / k) * ((f1 * (f1 - 1)) / (2 * (f2 + 1)));
  }
  total = Math.max(total, observed);
  return { method, observed, estimated_total: total, estimated_remaining: total - observed };
}

export interface ReviewerPair {
  a: string;
  b: string;
  both: number;
  /** Defects both would be expected to find if they were independent: n_a * n_b / true total */
  expected_if_independent: number | null;
  /** both / expected: 1 = independent, above 1 = they find (and miss) the same defects */
  overlap_ratio: number | null;
  /** Phi coefficient of the two detection vectors over all true defects */
  correlation: number | null;
}

export interface ResidualResult {
  reviewers: Array<{ tool: string; found: number; recall: number | null }>;
  /** Samples every reviewer returned on */
  samples: number;
  /** Samples on which a reviewer failed or timed out. That reviewer found nothing there. */
  samples_errored: number;
  /** Ids of the samples the eval ran on */
  selected_ids: string[];
  /** Ids of the samples on which a call failed or timed out */
  errored_ids: string[];
  true_total: number;
  true_remaining: number;
  union_recall: number | null;
  /** Share of the found defects that exactly one reviewer found */
  found_by_one_share: number | null;
  estimate: ResidualEstimate;
  /** estimated_total - true_total; negative means the panel looks more complete than it is */
  error: number | null;
  /** error / true_total */
  relative_error: number | null;
  pairs: ReviewerPair[];
}

export interface ResidualConfig extends RetrySettings {
  /** Per-sample time limit in ms (default 30000) */
  timeout?: number;
  /** Samples in flight at once per reviewer (default 1) */
  concurrency?: number;
}

/** Score a detection matrix against the known total. Exposed for tests and for results computed elsewhere. */
export function scorePanel(
  names: string[], found: boolean[][], samples = 0, samplesErrored = 0,
  ids: { selected: string[]; errored: string[] } = { selected: [], errored: [] },
): ResidualResult {
  const trueTotal = found[0]?.length ?? 0;
  const estimate = estimateTotal(found);
  const counts = Array.from({ length: trueTotal }, (_, i) => found.reduce((n, row) => n + (row[i] ? 1 : 0), 0));
  const error = estimate.estimated_total === null ? null : estimate.estimated_total - trueTotal;

  const pairs: ReviewerPair[] = [];
  for (let a = 0; a < found.length; a++) {
    for (let b = a + 1; b < found.length; b++) {
      const na = found[a].filter(Boolean).length;
      const nb = found[b].filter(Boolean).length;
      const both = found[a].filter((hit, i) => hit && found[b][i]).length;
      const expected = trueTotal === 0 ? null : (na * nb) / trueTotal;
      const denominator = Math.sqrt(na * (trueTotal - na) * nb * (trueTotal - nb));
      pairs.push({
        a: names[a],
        b: names[b],
        both,
        expected_if_independent: expected,
        overlap_ratio: expected ? both / expected : null,
        correlation: denominator === 0 ? null : (both * trueTotal - na * nb) / denominator,
      });
    }
  }

  return {
    reviewers: names.map((tool, r) => {
      const n = found[r].filter(Boolean).length;
      return { tool, found: n, recall: ratio(n, trueTotal) };
    }),
    samples,
    samples_errored: samplesErrored,
    selected_ids: ids.selected,
    errored_ids: ids.errored,
    true_total: trueTotal,
    true_remaining: trueTotal - estimate.observed,
    union_recall: ratio(estimate.observed, trueTotal),
    found_by_one_share: ratio(counts.filter((c) => c === 1).length, estimate.observed),
    estimate,
    error,
    relative_error: error === null ? null : ratio(error, trueTotal),
    pairs,
  };
}

/** Run every reviewer over the samples and score the panel. */
export async function runResidual(
  adapters: AQBToolAdapter[],
  samples: CorpusSample[],
  config: ResidualConfig = {},
): Promise<ResidualResult> {
  if (adapters.length < 2) throw new Error('A residual estimate needs at least two reviewers');
  const timeout = config.timeout ?? 30_000;
  const retry = retryPolicy(config);
  const withIssues = samples.filter((s) => s.ground_truth.issues.length > 0);

  // detected[r] maps sample id to the indices of the issues reviewer r found, or null on error
  const detected: Array<Map<string, Set<number> | null>> = [];
  for (const adapter of adapters) {
    const mine = new Map<string, Set<number> | null>();
    if (adapter.setup) await adapter.setup();
    try {
      await mapLimit(withIssues, config.concurrency ?? 1, async (sample) => {
        const findings = await analyzeSafely(adapter, toAdapterSample(sample), timeout, retry);
        if (!findings) {
          mine.set(sample.id, null);
          return;
        }
        const hits = new Set<number>();
        for (const tp of matchFindings(findings, sample).true_positives) {
          const index = sample.ground_truth.issues.indexOf(tp.ground_truth);
          if (index >= 0) hits.add(index);
        }
        mine.set(sample.id, hits);
      });
    } finally {
      if (adapter.teardown) await adapter.teardown();
    }
    detected.push(mine);
  }

  const found: boolean[][] = adapters.map(() => []);
  let scored = 0;
  const erroredIds: string[] = [];
  for (const sample of withIssues) {
    const rows = detected.map((d) => d.get(sample.id) ?? null);
    // A reviewer that failed on a sample found none of its defects: the
    // sample stays in the count, so failing cannot shrink the true total.
    if (rows.some((r) => r === null)) erroredIds.push(sample.id);
    else scored++;
    sample.ground_truth.issues.forEach((_, index) => rows.forEach((hits, r) => found[r].push(hits?.has(index) ?? false)));
  }

  return scorePanel(adapters.map((a) => a.name), found, scored, erroredIds.length, {
    selected: withIssues.map((s) => s.id), errored: erroredIds,
  });
}
