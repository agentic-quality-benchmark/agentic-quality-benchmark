/**
 * Shared pieces for the evals in this folder.
 */

import { normalizeCategory } from '../category-normalizer.js';
import type { AdapterSample, AQBToolAdapter, Finding } from '../types.js';

/** Run an adapter on one sample. Null when it throws or takes longer than the limit. */
export async function analyzeSafely(
  adapter: Pick<AQBToolAdapter, 'analyze'>,
  sample: AdapterSample,
  timeoutMs: number,
): Promise<Finding[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      adapter.analyze(sample),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
    return Array.isArray(result) ? result : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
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
