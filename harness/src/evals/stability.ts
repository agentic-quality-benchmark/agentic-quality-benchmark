/**
 * Finding stability.
 *
 * The same tool reviews the same samples several times. A review that
 * changes from one run to the next is a flaky gate: whether a defect is
 * caught depends on which run you happened to get. A single run cannot
 * show this.
 *
 * If the tool keeps memory between samples and offers `resetMemory`, it is
 * reset before each run, so that later runs do not benefit from earlier
 * ones. If it keeps memory and offers no reset, the runs are not
 * independent; `memory_reset` says which case applied.
 */

import { matchFindings } from '../matcher.js';
import { toAdapterSample } from '../redact.js';
import type { AQBToolAdapter, CorpusSample, Finding } from '../types.js';
import { analyzeSafely, findingJaccard, mapLimit, ratio } from './common.js';

export interface StabilityConfig {
  /** Number of runs (default 3, minimum 2) */
  runs?: number;
  /** Per-sample time limit in ms (default 30000) */
  timeout?: number;
  /** Samples in flight at once within a run (default 1) */
  concurrency?: number;
}

export interface StabilityResult {
  tool: string;
  runs: number;
  memory_reset: boolean;
  /** Samples that returned in every run */
  samples: number;
  samples_errored: number;
  /** Mean over samples of the mean pairwise Jaccard similarity of the runs' findings (1 = identical) */
  mean_finding_similarity: number | null;
  /** Samples whose findings were the same set in every run, over samples */
  identical_rate: number | null;
  /** Samples that drew a finding in some runs and none in others, over samples */
  verdict_flip_rate: number | null;
  /** Ground-truth issues detected in every run / in some runs / in none */
  issues_always: number;
  issues_sometimes: number;
  issues_never: number;
  /** issues_sometimes / (issues_always + issues_sometimes): of the issues the tool can find, how many it finds only sometimes */
  detection_flip_rate: number | null;
  /** Recall of each run */
  recall_by_run: Array<number | null>;
  /** Ids of the samples the eval ran on */
  selected_ids: string[];
  /** Ids of the samples left out of the score because a call failed or timed out */
  errored_ids: string[];
}

export async function runStability(
  adapter: AQBToolAdapter,
  samples: CorpusSample[],
  config: StabilityConfig = {},
): Promise<StabilityResult> {
  const runs = Math.max(2, config.runs ?? 3);
  const timeout = config.timeout ?? 30_000;

  const results: Array<Map<string, Finding[] | null>> = [];
  if (adapter.setup) await adapter.setup();
  try {
    for (let r = 0; r < runs; r++) {
      if (adapter.resetMemory) await adapter.resetMemory();
      const run = new Map<string, Finding[] | null>();
      await mapLimit(samples, config.concurrency ?? 1, async (sample) => {
        run.set(sample.id, await analyzeSafely(adapter, toAdapterSample(sample), timeout));
      });
      results.push(run);
    }
  } finally {
    if (adapter.teardown) await adapter.teardown();
  }

  let scored = 0;
  const erroredIds: string[] = [];
  let similarity = 0;
  let identical = 0;
  let flips = 0;
  let always = 0;
  let sometimes = 0;
  let never = 0;
  const detectedByRun = new Array<number>(runs).fill(0);
  let issues = 0;

  for (const sample of samples) {
    const perRun = results.map((run) => run.get(sample.id) ?? null);
    if (perRun.some((f) => f === null)) {
      erroredIds.push(sample.id);
      continue;
    }
    const findings = perRun as Finding[][];
    scored++;

    let total = 0;
    let pairsCompared = 0;
    for (let i = 0; i < runs; i++) {
      for (let j = i + 1; j < runs; j++) {
        total += findingJaccard(findings[i], findings[j]);
        pairsCompared++;
      }
    }
    const mean = total / pairsCompared;
    similarity += mean;
    if (mean === 1) identical++;
    const silent = findings.filter((f) => f.length === 0).length;
    if (silent > 0 && silent < runs) flips++;

    const truth = sample.ground_truth.issues;
    if (truth.length > 0) {
      const hits = new Array<number>(truth.length).fill(0);
      findings.forEach((f, r) => {
        for (const tp of matchFindings(f, sample).true_positives) {
          const index = truth.indexOf(tp.ground_truth);
          if (index >= 0) {
            hits[index]++;
            detectedByRun[r]++;
          }
        }
      });
      for (const h of hits) {
        if (h === runs) always++;
        else if (h === 0) never++;
        else sometimes++;
      }
      issues += truth.length;
    }
  }

  return {
    tool: adapter.name,
    runs,
    memory_reset: typeof adapter.resetMemory === 'function',
    samples: scored,
    samples_errored: erroredIds.length,
    mean_finding_similarity: ratio(similarity, scored),
    identical_rate: ratio(identical, scored),
    verdict_flip_rate: ratio(flips, scored),
    issues_always: always,
    issues_sometimes: sometimes,
    issues_never: never,
    detection_flip_rate: ratio(sometimes, always + sometimes),
    recall_by_run: detectedByRun.map((d) => ratio(d, issues)),
    selected_ids: samples.map((s) => s.id),
    errored_ids: erroredIds,
  };
}
