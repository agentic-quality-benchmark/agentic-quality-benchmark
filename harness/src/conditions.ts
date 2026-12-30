/**
 * Equal conditions.
 *
 * Two scores can be compared only if both runs were given the same things. A
 * run records what the tool was given: the information in its view of each
 * sample, the resources it declares, its budget, and the grader that scored
 * it. `compareConditions` reports where two runs differ and what could not be
 * checked.
 */

import { createHash } from 'node:crypto';
import { DOMAIN_ISSUE_TYPES } from './issue-types.js';
import { DEFAULT_MATCHER_CONFIG, matchFindings } from './matcher.js';
import { computeMetrics } from './metrics.js';
import { presentedDomain } from './redact.js';
import type {
  AQBToolAdapter,
  CorpusSample,
  DeclaredResources,
  Finding,
} from './types.js';

export const HARNESS_VERSION = '0.1.0';

export interface RunConditions {
  information: {
    /** Fields of a sample the tool is shown */
    view: string[];
    /** Hash of the vocabulary and shown content of the selected samples */
    digest: string;
  };
  samples: {
    selected: number;
    scored: number;
    /** Hash of the selected samples with their ground truth */
    selected_digest: string;
    /** Hash of the samples that returned and were scored */
    scored_digest: string;
  };
  /** What the adapter says it was granted; null when it says nothing */
  resources: DeclaredResources | null;
  /** `retries`: extra attempts after a transient error; absent on older records, where it was 0 */
  budget: { timeout_ms: number; concurrency: number; retries?: number };
  grader: {
    harness_version: string;
    /** Hash of the matcher settings and of its results on fixed probes */
    digest: string;
  };
  /**
   * 'in-process': adapter code runs in the harness. 'child-process': it runs in
   * its own process, so a crash or a hang cannot stop the run. Either way it
   * can read the corpus files.
   */
  isolation: 'in-process' | 'child-process';
}

export interface ConditionsInput {
  adapter: Pick<AQBToolAdapter, 'declareResources' | 'isolation'>;
  selected: CorpusSample[];
  /** Defaults to `selected` (nothing failed) */
  scored?: CorpusSample[];
  timeout_ms: number;
  concurrency: number;
  /** Extra attempts after a transient error (default 0) */
  retries?: number;
}

export interface ConditionsComparison {
  status: 'equal' | 'unverified' | 'unequal';
  differences: string[];
  unverified: string[];
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

function sortedById(samples: CorpusSample[]): CorpusSample[] {
  return [...samples].sort((a, b) => a.id.localeCompare(b.id));
}

function sampleDigest(samples: CorpusSample[]): string {
  return digest(sortedById(samples).map((s) => [s.id, s.files, s.ground_truth]));
}

/**
 * Hash what the grader does, not only how it is configured: score a fixed set
 * of near misses, so a change to the matching or metric rules changes the hash.
 */
export function graderDigest(): string {
  const issue = (type: string, start: number, end = start) => ({
    type, severity: 'high' as const, description: '', fix_available: false,
    location: { file: 'probe', line_start: start, line_end: end },
  });
  const probe = {
    id: 'probe', domain: 'security', category: 'probe', language: 'other', difficulty: 1, files: [],
    ground_truth: {
      issues: [issue('CWE-89', 10), issue('CWE-89', 30), issue('CWE-78', 50), issue('CWE-22', 70, 79)],
      false_positives: [],
    },
    metadata: {
      source: 'probe', sourcing_method: 'synthetic', human_verified: false,
      verification_date: '', verified_by: [],
    },
  } as CorpusSample;
  const finding = (category: string, start: number, end = start): Finding => ({
    id: `${category}:${start}`, domain: 'security', category, severity: 'high', confidence: 1,
    description: '', location: { file: 'probe', line_start: start, line_end: end },
  });
  const matches = matchFindings(
    [finding('sql-injection', 11), finding('CWE-79', 30), finding('CWE-78', 52),
      finding('CWE-22', 70, 75), finding('unrelated', 10)],
    probe,
  );
  const metrics = computeMetrics({
    ...matches, true_negatives: 0, total_latency_ms: 0, token_cost_usd: 0,
  });
  return digest([
    DEFAULT_MATCHER_CONFIG,
    matches.true_positives.map((m) => m.match_score),
    [metrics.precision, metrics.recall, metrics.severity_weighted_recall],
  ]);
}

/** Record the conditions of one run. */
export function describeConditions(input: ConditionsInput): RunConditions {
  const scored = input.scored ?? input.selected;
  return {
    information: {
      view: ['opaque id', 'domain', 'language', 'file paths', 'file contents'],
      digest: digest([
        DOMAIN_ISSUE_TYPES,
        sortedById(input.selected).map((s) => [presentedDomain(s.domain), s.language, s.files]),
      ]),
    },
    samples: {
      selected: input.selected.length,
      scored: scored.length,
      selected_digest: sampleDigest(input.selected),
      scored_digest: sampleDigest(scored),
    },
    resources: input.adapter.declareResources?.() ?? null,
    budget: { timeout_ms: input.timeout_ms, concurrency: input.concurrency, retries: input.retries ?? 0 },
    grader: { harness_version: HARNESS_VERSION, digest: graderDigest() },
    isolation: input.adapter.isolation ?? 'in-process',
  };
}

/** Compare the conditions of two runs. `model` is recorded but not compared. */
export function compareConditions(
  a: RunConditions | undefined,
  b: RunConditions | undefined,
): ConditionsComparison {
  const differences: string[] = [];
  const unverified: string[] = [];

  if (!a || !b) {
    unverified.push('conditions were not recorded for one or both runs');
    return { status: 'unverified', differences, unverified };
  }

  const same = (label: string, x: unknown, y: unknown) => {
    if (JSON.stringify(x) !== JSON.stringify(y)) {
      differences.push(`${label}: ${JSON.stringify(x)} vs ${JSON.stringify(y)}`);
    }
  };
  same('information given', a.information, b.information);
  same('samples selected', a.samples.selected_digest, b.samples.selected_digest);
  same('samples scored', a.samples.scored_digest, b.samples.scored_digest);
  same('timeout (ms)', a.budget.timeout_ms, b.budget.timeout_ms);
  same('concurrency', a.budget.concurrency, b.budget.concurrency);
  same('retries', a.budget.retries ?? 0, b.budget.retries ?? 0);
  same('grader', a.grader, b.grader);
  same('isolation', a.isolation, b.isolation);

  const granted = [
    ['tools', 'tools granted'],
    ['network', 'network access'],
    ['token_budget_per_sample', 'token budget per sample'],
  ] as const;
  for (const [key, label] of granted) {
    const x = a.resources?.[key];
    const y = b.resources?.[key];
    if (x === undefined || y === undefined) unverified.push(`${label} not declared by both tools`);
    else same(label, Array.isArray(x) ? [...x].sort() : x, Array.isArray(y) ? [...y].sort() : y);
  }

  // A shorter inner limit is a smaller budget. Older records, and adapters with no
  // limit of their own, do not carry it: one side alone cannot be compared.
  const limitA = a.resources?.call_timeout_ms;
  const limitB = b.resources?.call_timeout_ms;
  if (limitA !== undefined && limitB !== undefined) same('adapter call limit (ms)', limitA, limitB);
  else if (limitA !== undefined || limitB !== undefined) unverified.push('adapter call limit not declared by both tools');

  const status = differences.length > 0 ? 'unequal' : unverified.length > 0 ? 'unverified' : 'equal';
  return { status, differences, unverified };
}

/** One line for terminal and Markdown output. */
export function formatConditionsLine(c: RunConditions): string {
  const resources = c.resources ? JSON.stringify(c.resources) : 'not declared';
  return (
    `Conditions: ${c.samples.scored} of ${c.samples.selected} samples scored, ` +
    `timeout ${c.budget.timeout_ms}ms, concurrency ${c.budget.concurrency}, retries ${c.budget.retries ?? 0}, ` +
    `grader ${c.grader.digest}, resources ${resources}, ` +
    `${c.isolation} (adapter code can read the corpus)`
  );
}
