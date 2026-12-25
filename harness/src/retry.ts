/**
 * Retry for transient errors.
 *
 * An errored sample counts as missed, so a rate limit or a dropped connection
 * must not be scored as the tool's failure on the first try. A call that
 * fails with a transient error is tried again, with a doubling pause. Any
 * other error is final at once: retrying it would give a tool that fails on
 * hard samples extra attempts. The harness's own per-sample time limit still
 * covers all attempts together.
 */

export interface RetryPolicy {
  /** Extra attempts after the first (0 = never retry) */
  retries: number;
  /** Pause before the first retry; doubled before each later one */
  base_delay_ms: number;
}

export const DEFAULT_RETRIES = 2;
export const DEFAULT_RETRY_DELAY_MS = 1000;
export const NO_RETRY: RetryPolicy = { retries: 0, base_delay_ms: 0 };

const TRANSIENT = new RegExp(
  [
    '\\b(408|425|429|500|502|503|504|529)\\b',
    'rate.?limit', 'overloaded', 'too many requests', 'temporar', 'service unavailable',
    'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'socket hang up', 'network error',
  ].join('|'),
  'i',
);

/** An adapter can also mark an error itself with `transient: true` or `false`. */
export function isTransient(error: unknown): boolean {
  const marked = (error as { transient?: unknown } | null)?.transient;
  if (typeof marked === 'boolean') return marked;
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT.test(message);
}

/** Build a policy from optional settings, using the defaults for what is not given. */
export function retryPolicy(settings: { retries?: number; retryDelayMs?: number } = {}): RetryPolicy {
  return {
    retries: Math.max(0, settings.retries ?? DEFAULT_RETRIES),
    base_delay_ms: Math.max(0, settings.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS),
  };
}

/**
 * Run `work`, trying again after a transient error.
 *
 * @param onRetry - called before each retry, with the error that caused it
 * @param cancelled - checked before each retry; true stops retrying (the caller gave up)
 */
export async function withRetry<T>(
  work: () => Promise<T>,
  policy: RetryPolicy,
  onRetry?: (error: unknown, attempt: number) => void,
  cancelled: () => boolean = () => false,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= policy.retries || !isTransient(error) || cancelled()) throw error;
      const pause = policy.base_delay_ms * 2 ** attempt;
      if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
      if (cancelled()) throw error;
      onRetry?.(error, attempt + 1);
    }
  }
}
