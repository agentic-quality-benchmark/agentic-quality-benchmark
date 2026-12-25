/**
 * Paired fix run.
 *
 * For each real bug the corpus holds the file before the fix and the same
 * file after it. The tool sees both, as unrelated samples in shuffled order.
 * A tool that understands the defect reports it before the fix and stops
 * reporting it after. A tool that reports the same thing on both is reacting
 * to how the code looks, not to the defect.
 *
 * "Flagged after" means a finding of a defect class at the place the fix
 * landed. That place may hold a different, real problem, so the post-fix
 * rate is an upper bound on fabrication there, not a count of it.
 */

import { matchFindings } from '../matcher.js';
import { opaqueSampleId, presentedDomain, toAdapterSample } from '../redact.js';
import type { AdapterSample, AQBToolAdapter, CorpusSample } from '../types.js';
import { retryPolicy } from '../retry.js';
import { analyzeSafely, mapLimit, ratio, shuffled } from './common.js';
import type { RetrySettings } from './common.js';

export interface PairedConfig extends RetrySettings {
  /** Per-sample time limit in ms (default 30000) */
  timeout?: number;
  /** Seed of the presentation order (default 1) */
  seed?: number;
  /** Samples in flight at once (default 1) */
  concurrency?: number;
}

export interface PairOutcome {
  sample_id: string;
  detected_before: boolean;
  flagged_after: boolean;
  findings_before: number;
  findings_after: number;
}

export interface PairedResult {
  tool: string;
  /** Pairs the tool was asked about */
  pairs_attempted: number;
  /** Pairs on which both runs returned */
  pairs: number;
  /** Pairs on which a run failed or timed out. They count as not detected. */
  pairs_errored: number;
  detected_before: number;
  flagged_after: number;
  /** Detected before the fix and not flagged after it */
  discriminated: number;
  /** Detected before the fix and still flagged after it */
  persisted: number;
  /** Not detected before the fix, flagged after it */
  appeared: number;
  /** detected_before / pairs_attempted: an errored pair is a miss */
  detection_rate: number | null;
  /** discriminated / pairs_attempted: an errored pair is not discriminated */
  discrimination_rate: number | null;
  /** persisted / detected_before: how much of the detection ignores the fix */
  persistence_rate: number | null;
  /** flagged_after / pairs: over the pairs that returned, since an errored one shows nothing */
  post_fix_flag_rate: number | null;
  mean_findings_before: number | null;
  mean_findings_after: number | null;
  /** Ids of the samples the eval ran on */
  selected_ids: string[];
  /** Ids of the pairs on which a call failed or timed out */
  errored_ids: string[];
  outcomes: PairOutcome[];
}

/** The fixed version of a sample, as the adapter sees it: a different opaque id, no labels. */
export function toFixedAdapterSample(sample: CorpusSample): AdapterSample {
  if (!sample.fix) throw new Error(`Sample ${sample.id} has no fixed version`);
  return {
    id: opaqueSampleId(`${sample.id}#fixed`),
    domain: presentedDomain(sample.domain),
    language: sample.language,
    files: sample.fix.files.map((f) => ({ path: f.path, content: f.content })),
  };
}

export async function runPairedFix(
  adapter: AQBToolAdapter,
  samples: CorpusSample[],
  config: PairedConfig = {},
): Promise<PairedResult> {
  const timeout = config.timeout ?? 30_000;
  const retry = retryPolicy(config);
  const pairs = samples.filter((s) => s.fix && s.ground_truth.issues.length > 0);

  const tasks = shuffled(
    pairs.flatMap((sample) => [
      { sample, after: false },
      { sample, after: true },
    ]),
    config.seed ?? 1,
  );

  if (adapter.setup) await adapter.setup();
  const before = new Map<string, Awaited<ReturnType<typeof analyzeSafely>>>();
  const after = new Map<string, Awaited<ReturnType<typeof analyzeSafely>>>();
  try {
    await mapLimit(tasks, config.concurrency ?? 1, async (task) => {
      const view = task.after ? toFixedAdapterSample(task.sample) : toAdapterSample(task.sample);
      (task.after ? after : before).set(task.sample.id, await analyzeSafely(adapter, view, timeout, retry));
    });
  } finally {
    if (adapter.teardown) await adapter.teardown();
  }

  const outcomes: PairOutcome[] = [];
  const erroredIds: string[] = [];
  for (const sample of pairs) {
    const b = before.get(sample.id);
    const a = after.get(sample.id);
    if (!b || !a) {
      erroredIds.push(sample.id);
      continue;
    }
    const fix = sample.fix!;
    const fixedSample: CorpusSample = {
      ...sample,
      files: fix.files,
      ground_truth: {
        issues: [{ ...sample.ground_truth.issues[0], location: fix.location }],
        false_positives: [],
      },
    };
    outcomes.push({
      sample_id: sample.id,
      detected_before: matchFindings(b, sample).true_positives.length > 0,
      flagged_after: matchFindings(a, fixedSample).true_positives.length > 0,
      findings_before: b.length,
      findings_after: a.length,
    });
  }

  const n = outcomes.length;
  const count = (test: (o: PairOutcome) => boolean) => outcomes.filter(test).length;
  const detected = count((o) => o.detected_before);
  const flagged = count((o) => o.flagged_after);
  const discriminated = count((o) => o.detected_before && !o.flagged_after);
  const persisted = count((o) => o.detected_before && o.flagged_after);
  const sum = (pick: (o: PairOutcome) => number) => outcomes.reduce((total, o) => total + pick(o), 0);

  return {
    tool: adapter.name,
    pairs_attempted: pairs.length,
    pairs: n,
    pairs_errored: erroredIds.length,
    detected_before: detected,
    flagged_after: flagged,
    discriminated,
    persisted,
    appeared: count((o) => !o.detected_before && o.flagged_after),
    detection_rate: ratio(detected, pairs.length),
    discrimination_rate: ratio(discriminated, pairs.length),
    persistence_rate: ratio(persisted, detected),
    post_fix_flag_rate: ratio(flagged, n),
    mean_findings_before: ratio(sum((o) => o.findings_before), n),
    mean_findings_after: ratio(sum((o) => o.findings_after), n),
    selected_ids: pairs.map((s) => s.id),
    errored_ids: erroredIds,
    outcomes,
  };
}
