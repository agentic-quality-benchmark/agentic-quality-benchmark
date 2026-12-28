/**
 * Shared pieces for the evals in this folder.
 */

import { normalizeCategory } from '../category-normalizer.js';
import { NO_RETRY, withRetry } from '../retry.js';
import type { RetryPolicy } from '../retry.js';
import type { AdapterSample, AQBToolAdapter, Finding } from '../types.js';

/**
 * Run one call. Null when it throws or takes longer than the limit. A
 * transient error is retried under `retry`; the limit covers all attempts.
 */
export async function callSafely<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  retry: RetryPolicy = NO_RETRY,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gaveUp = false;
  try {
    return await Promise.race([
      withRetry(work, retry, undefined, () => gaveUp),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    gaveUp = true;
    if (timer) clearTimeout(timer);
  }
}

/** Run an adapter on one sample. Null when it throws or takes longer than the limit. */
export async function analyzeSafely(
  adapter: Pick<AQBToolAdapter, 'analyze' | 'ready'>,
  sample: AdapterSample,
  timeoutMs: number,
  retry: RetryPolicy = NO_RETRY,
): Promise<Finding[] | null> {
  await adapter.ready?.().catch(() => undefined);
  const result = await callSafely(() => adapter.analyze(sample), timeoutMs, retry);
  return Array.isArray(result) ? result : null;
}

/** Settings every eval takes for a call that fails with a transient error. */
export interface RetrySettings {
  /** Extra attempts after a transient error such as a rate limit (default 2) */
  retries?: number;
  /** Pause before the first retry in ms, doubled each time (default 1000) */
  retryDelayMs?: number;
}

/** Deterministic shuffle (mulberry32), so a run order is reproducible but not the corpus order. */
export function shuffled<T>(items: readonly T[], seed: number): T[] {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Whether two findings from different runs are the same finding: same file,
 * same category after normalisation, and line ranges that overlap or lie
 * within `proximity` lines of each other.
 */
export function sameFinding(a: Finding, b: Finding, proximity = 5): boolean {
  if (a.location.file !== b.location.file) return false;
  if (normalizeCategory(a.category) !== normalizeCategory(b.category)) return false;
  const gap = Math.max(a.location.line_start - b.location.line_end, b.location.line_start - a.location.line_end);
  return gap <= proximity;
}

/** Jaccard similarity of two finding lists under `sameFinding`. Two empty lists are identical. */
export function findingJaccard(a: Finding[], b: Finding[], proximity = 5): number {
  if (a.length === 0 && b.length === 0) return 1;
  const used = new Set<number>();
  let common = 0;
  for (const fa of a) {
    const j = b.findIndex((fb, index) => !used.has(index) && sameFinding(fa, fb, proximity));
    if (j >= 0) {
      used.add(j);
      common++;
    }
  }
  return common / (a.length + b.length - common);
}

/** Run `work` over the items, at most `limit` at a time, keeping the order of results. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export const ratio = (n: number, d: number): number | null => (d === 0 ? null : n / d);
