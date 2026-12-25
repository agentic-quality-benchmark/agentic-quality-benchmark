/**
 * What an eval run was given, recorded with its result.
 *
 * The four evals here report different numbers from `aqb run`, but the same
 * rule holds: two results can be compared only if both runs were given the
 * same things, and a result speaks only for the samples behind it. This
 * records the run conditions and the coverage for an eval, in the same shape
 * `aqb run` uses, plus what is particular to an eval.
 */

import { createHash } from 'node:crypto';

import { describeConditions } from '../conditions.js';
import type { RunConditions } from '../conditions.js';
import { computeCoverage } from '../coverage.js';
import type { ScorecardCoverage } from '../coverage.js';
import type { CorpusManifest } from '../corpus/loader.js';
import type { AQBToolAdapter, CorpusSample, DeclaredResources } from '../types.js';

export type EvalKind = 'paired' | 'stability' | 'residual' | 'receipt';

export interface EvalRunRecord {
  eval: EvalKind;
  /** Settings that change what the eval measures, such as the number of runs */
  parameters: Record<string, number>;
  /** Each tool in the run with what it says it was granted; null when it says nothing */
  tools: Array<{ name: string; version: string; resources: DeclaredResources | null }>;
  /**
   * Hash of what the eval shows beyond the ordinary view of a sample: the
   * fixed files, and for a receipt the statement of the problem.
   */
  inputs_digest: string;
  conditions: RunConditions;
  coverage: ScorecardCoverage;
}

export interface EvalRunInput {
  kind: EvalKind;
  adapters: Array<Pick<AQBToolAdapter, 'name' | 'version' | 'declareResources'>>;
  /** Every sample in the corpus, before any filter */
  corpus: CorpusSample[];
  manifest?: CorpusManifest;
  /** Ids the eval ran on, as its result reports them */
  selectedIds: string[];
  /** Ids on which a call failed or timed out */
  erroredIds: string[];
  timeout_ms: number;
  concurrency: number;
  /** Extra attempts after a transient error (default 0) */
  retries?: number;
  parameters?: Record<string, number>;
}

/** Record the conditions and coverage of one eval run. */
export function describeEvalRun(input: EvalRunInput): EvalRunRecord {
  const byId = new Map(input.corpus.map((s) => [s.id, s]));
  const pick = (ids: string[]) => ids.map((id) => byId.get(id)).filter((s): s is CorpusSample => Boolean(s));
  const selected = pick(input.selectedIds);
  const errored = new Set(input.erroredIds);
  const failed = selected.filter((s) => errored.has(s.id));
  const scored = selected.filter((s) => !errored.has(s.id));

  // With several tools there is no single grant to record: the conditions carry
  // none, so a comparison reports it as not verified, and `tools` lists each.
  const single = input.adapters.length === 1 ? input.adapters[0] : {};
  const showsFix = input.kind === 'paired' || input.kind === 'receipt';

  return {
    eval: input.kind,
    parameters: input.parameters ?? {},
    tools: input.adapters.map((a) => ({
      name: a.name, version: a.version, resources: a.declareResources?.() ?? null,
    })),
    inputs_digest: createHash('sha256')
      .update(JSON.stringify(
        [...selected]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((s) => [s.id, showsFix ? [s.fix?.files, s.fix?.summary, s.fix?.location] : null]),
      ))
      .digest('hex')
      .slice(0, 16),
    conditions: describeConditions({
      adapter: single, selected, scored, timeout_ms: input.timeout_ms, concurrency: input.concurrency,
      retries: input.retries,
    }),
    coverage: computeCoverage(selected, { corpus: input.corpus, manifest: input.manifest, failed }),
  };
}
