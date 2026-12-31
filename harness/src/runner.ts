/**
 * AQB Evaluation Runner
 *
 * Orchestrates the full evaluation pipeline: load corpus, resolve adapter,
 * execute analysis with concurrency control, match findings, aggregate
 * results, and produce a scorecard.
 *
 * Per ADR-003: supports configurable parallelism (semaphore-based),
 * per-sample timeout, error isolation, and progress reporting.
 */

import { toAdapterSample } from './redact.js';
import { describeConditions } from './conditions.js';
import { retryPolicy, withRetry } from './retry.js';
import type {
  CorpusSample,
  Finding,
  MatchedFinding,
  UnmatchedFinding,
  MissedIssue,
  Scorecard,
  RunUsage,
} from './types.js';
import { matchFindings } from './matcher.js';
import { measureBlindHitRates, computeGuessNeutral } from './guess-score.js';
import { generateScorecard } from './scorecard.js';
import type { EvaluationData } from './scorecard.js';
import { loadCorpusFromDirectory, loadCorpusManifest } from './corpus/loader.js';
import { registry } from './adapters/registry.js';
import type { RunnerEventEmitter } from './events.js';

// ─── Public Types ──────────────────────────────────────────────────────────

export interface RunnerConfig {
  /** Adapter name from registry */
  adapter: string;
  /** Path to corpus directory */
  corpusDir: string;
  /** Max parallel samples (default: 4) */
  concurrency: number;
  /** Per-sample timeout in ms (default: 30000) */
  timeout: number;
  /** Extra attempts after a transient error such as a rate limit (default: 2) */
  retries?: number;
  /** Pause before the first retry in ms, doubled each time (default: 1000) */
  retryDelayMs?: number;
  /** Filter to specific domains */
  domains?: string[];
  /** Max samples to process */
  limit?: number;
  /** Progress callback, invoked after each sample completes */
  onProgress?: (progress: RunProgress) => void;
  /** Optional event emitter for lifecycle events */
  events?: RunnerEventEmitter;
}

export interface RunProgress {
  completed: number;
  total: number;
  current_sample?: string;
  elapsed_ms: number;
}

export interface RunResult {
  scorecard: Scorecard;
  raw: {
    true_positives: MatchedFinding[];
    false_positives: UnmatchedFinding[];
    false_negatives: MissedIssue[];
    /** Clean samples on which the tool reported nothing */
    true_negatives: number;
  };
  /** Tokens and cost. `reported: false` means unknown, not free. */
  usage: RunUsage;
  samples_processed: number;
  samples_failed: number;
  /** Calls tried again after a transient error */
  retried_calls: number;
  errors: Array<{ sample_id: string; error: string }>;
  duration_ms: number;
}

// ─── Per-sample result (internal) ──────────────────────────────────────────

interface SampleResult {
  sample: CorpusSample;
  findings: Finding[];
  true_positives: MatchedFinding[];
  false_positives: UnmatchedFinding[];
  false_negatives: MissedIssue[];
  latency_ms: number;
}

// ─── Concurrency Helper ────────────────────────────────────────────────────

/**
 * Execute an async function over each item with bounded concurrency.
 * Uses a simple semaphore pattern: maintains at most `concurrency`
 * in-flight promises at any given time.
 */
async function withConcurrency<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  const limit = Math.max(1, concurrency);
  let running = 0;
  let index = 0;

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let completed = 0;

    function onSettled(): void {
      if (settled) return;
      if (completed === items.length) {
        settled = true;
        resolve();
        return;
      }
      scheduleNext();
    }

    function scheduleNext(): void {
      while (running < limit && index < items.length) {
        const currentIndex = index++;
        running++;
        fn(items[currentIndex])
          .then(() => {
            running--;
            completed++;
            onSettled();
          })
          .catch((err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
      }
    }

    if (items.length === 0) {
      resolve();
      return;
    }

    scheduleNext();
  });
}

// ─── Timeout Helper ────────────────────────────────────────────────────────

/**
 * Wrap a promise with a timeout. If the promise does not resolve within
 * `ms` milliseconds, the returned promise rejects with a timeout error.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${ms}ms`));
    }, ms);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Every ground-truth issue of a sample the tool gave no answer for. */
export function missedByError(sample: CorpusSample): MissedIssue[] {
  return sample.ground_truth.issues.map((issue) => ({
    ground_truth: issue,
    sample_id: sample.id,
    domain: sample.domain,
    reason: 'sample_errored' as const,
  }));
}

// ─── Main Runner ───────────────────────────────────────────────────────────

/**
 * Run the full evaluation pipeline.
 *
 * 1. Load corpus samples from corpusDir, filtered by domains and limit
 * 2. Resolve adapter from registry by name, call setup()
 * 3. Execute samples with concurrency control and per-sample timeout
 * 4. Match findings against ground truth per sample
 * 5. Aggregate all TP/FP/FN across samples
 * 6. Generate scorecard via generateScorecard()
 * 7. Call adapter.teardown()
 * 8. Return RunResult with scorecard, raw results, timing, errors
 */
export async function runEvaluation(config: RunnerConfig): Promise<RunResult> {
  const startTime = Date.now();
  const events = config.events;

  // 1. Resolve adapter
  const adapter = registry.get(config.adapter);
  if (!adapter) {
    throw new Error(
      `Adapter "${config.adapter}" not found in registry. ` +
      `Available adapters: ${registry.list().join(', ') || '(none)'}`,
    );
  }

  // 2. Load corpus samples
  const corpus = loadCorpusFromDirectory(config.corpusDir);
  let samples = corpus;

  // Measured over the whole corpus, so a filtered run uses the same prices
  const blindRates = measureBlindHitRates(samples);

  // Filter by domains
  if (config.domains && config.domains.length > 0) {
    const domainSet = new Set(config.domains);
    samples = samples.filter((s) => domainSet.has(s.domain));
  }

  // Apply limit
  if (config.limit !== undefined && config.limit >= 0) {
    samples = samples.slice(0, config.limit);
  }

  // Emit run:start
  if (events) {
    events.emit('run:start', {
      adapter: config.adapter,
      total_samples: samples.length,
      concurrency: config.concurrency,
      timestamp: new Date().toISOString(),
    });
  }

  // 3. Setup adapter
  if (events) {
    events.emit('adapter:setup', {
      adapter: config.adapter,
      timestamp: new Date().toISOString(),
    });
  }
  if (adapter.setup) {
    await adapter.setup();
  }

  // 4. Execute samples with concurrency
  // Build indexed items so we can track sample position
  const indexedSamples = samples.map((sample, idx) => ({ sample, index: idx }));
  const results: SampleResult[] = [];
  const errors: Array<{ sample_id: string; error: string }> = [];
  let samplesProcessed = 0;
  let samplesFailed = 0;
  let completed = 0;
  const retry = retryPolicy(config);
  let retriedCalls = 0;

  let allTP: MatchedFinding[];
  let allFP: UnmatchedFinding[];
  let allFN: MissedIssue[];
  let trueNegatives: number;
  let usage: RunUsage;
  let scorecard: Scorecard;

  let teardownError: unknown;
  try {
    await withConcurrency(indexedSamples, config.concurrency, async ({ sample, index }) => {
      const sampleStart = Date.now();

      // Emit sample:start
      if (events) {
        events.emit('sample:start', {
          sample_id: sample.id,
          domain: sample.domain,
          index,
          timestamp: new Date().toISOString(),
        });
      }

      try {
        await adapter.ready?.();
        // Run adapter with timeout
        // The time limit covers all attempts; once it passes, no retry starts
        let gaveUp = false;
        const findings = await withTimeout(
          withRetry(() => adapter.analyze(toAdapterSample(sample)), retry, () => { retriedCalls++; }, () => gaveUp),
          config.timeout,
        ).finally(() => { gaveUp = true; });

        const latency = Date.now() - sampleStart;

        // Match findings against ground truth
        const matchResult = matchFindings(findings, sample);

        // Emit match:complete
        if (events) {
          events.emit('match:complete', {
            sample_id: sample.id,
            tp_count: matchResult.true_positives.length,
            fp_count: matchResult.false_positives.length,
            fn_count: matchResult.false_negatives.length,
            timestamp: new Date().toISOString(),
          });
        }

        results.push({
          sample,
          findings,
          true_positives: matchResult.true_positives,
          false_positives: matchResult.false_positives,
          false_negatives: matchResult.false_negatives,
          latency_ms: latency,
        });

        samplesProcessed++;

        // Emit sample:complete
        if (events) {
          events.emit('sample:complete', {
            sample_id: sample.id,
            domain: sample.domain,
            findings_count: findings.length,
            tp_count: matchResult.true_positives.length,
            fp_count: matchResult.false_positives.length,
            fn_count: matchResult.false_negatives.length,
            latency_ms: latency,
            timestamp: new Date().toISOString(),
          });
        }
      } catch (err) {
        samplesFailed++;
        const message = err instanceof Error ? err.message : String(err);
        errors.push({ sample_id: sample.id, error: message });

        // Emit sample:error or sample:timeout
        const isTimeout = message.includes('Timed out');
        const errorPayload = {
          sample_id: sample.id,
          error: message,
          timestamp: new Date().toISOString(),
        };
        if (events) {
          if (isTimeout) {
            events.emit('sample:timeout', errorPayload);
          } else {
            events.emit('sample:error', errorPayload);
          }
        }
      }

      completed++;

      // Report progress
      if (config.onProgress) {
        config.onProgress({
          completed,
          total: samples.length,
          current_sample: sample.id,
          elapsed_ms: Date.now() - startTime,
        });
      }
    });

    // 5. Aggregate results
    allTP = [];
    allFP = [];
    allFN = [];
    let totalLatency = 0;
    trueNegatives = 0;

    for (const result of results) {
      allTP.push(...result.true_positives);
      allFP.push(...result.false_positives);
      allFN.push(...result.false_negatives);
      totalLatency += result.latency_ms;

      // Count true negatives: adversarial_negative samples with zero findings
      const isAdversarial = result.sample.metadata.sourcing_method === 'adversarial_negative';
      if (isAdversarial && result.findings.length === 0) {
        trueNegatives++;
      }
    }

    // A sample the tool gave no answer for is not left out of the score: every
    // issue in it was missed. A clean one earns no true negative either.
    const erroredIds = new Set(errors.map((e) => e.sample_id));
    const erroredSamples = samples.filter((s) => erroredIds.has(s.id));
    const erroredMisses = erroredSamples.flatMap(missedByError);
    allFN.push(...erroredMisses);

    // Cost: only what the adapter itself reports. An adapter that reports
    // nothing has an unknown cost, which is recorded as such.
    const reportedUsage = adapter.getUsage?.();
    usage = reportedUsage
      ? {
        reported: true, total_tokens: reportedUsage.total_tokens, cost_usd: reportedUsage.cost_usd,
        ...(reportedUsage.served_models ? { served_models: reportedUsage.served_models } : {}),
      }
      : { reported: false, total_tokens: null, cost_usd: null };

    // 6. Generate scorecard
    const manifest = loadCorpusManifest(config.corpusDir);
    const corpusVersion = typeof manifest?.version === 'string' && manifest.version.trim()
      ? manifest.version.trim()
      : 'v0.1';
    const processedSamples = results.map((r) => r.sample);
    const evaluationData: EvaluationData = {
      tool_name: adapter.name,
      tool_version: adapter.version,
      corpus_version: corpusVersion,
      conditions: describeConditions({
        adapter,
        selected: samples,
        scored: processedSamples,
        timeout_ms: config.timeout,
        concurrency: config.concurrency,
        retries: retry.retries,
      }),
      true_positives: allTP,
      false_positives: allFP,
      false_negatives: allFN,
      samples: processedSamples,
      total_latency_ms: totalLatency,
      token_cost_usd: usage.cost_usd ?? 0,
      true_negatives: trueNegatives,
      wall_clock_duration_ms: Date.now() - startTime,
      coverage: {
        corpus,
        manifest,
        failed: erroredSamples,
      },
    };

    scorecard = generateScorecard(evaluationData);
    if (erroredSamples.length > 0) {
      scorecard.errored = {
        samples: erroredSamples.length,
        issues_counted_as_missed: erroredMisses.length,
      };
    }
    scorecard.usage = usage;
    scorecard.guess_neutral = computeGuessNeutral(samples, results, blindRates);
  } finally {
    // 7. Teardown adapter (always runs if setup succeeded; never masks a primary error)
    try {
      events?.emit('adapter:teardown', {
        adapter: config.adapter,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      teardownError = err;
    }
    if (adapter.teardown) {
      try {
        await adapter.teardown();
      } catch (err) {
        teardownError ??= err;
      }
    }
  }
  if (teardownError !== undefined) throw teardownError;

  // 8. Return result
  const duration = Date.now() - startTime;

  // Emit run:complete
  if (events) {
    events.emit('run:complete', {
      adapter: config.adapter,
      samples_processed: samplesProcessed,
      samples_failed: samplesFailed,
      duration_ms: duration,
      timestamp: new Date().toISOString(),
    });
  }

  return {
    scorecard,
    raw: {
      true_positives: allTP,
      false_positives: allFP,
      false_negatives: allFN,
      true_negatives: trueNegatives,
    },
    usage,
    samples_processed: samplesProcessed,
    samples_failed: samplesFailed,
    retried_calls: retriedCalls,
    errors,
    duration_ms: duration,
  };
}
