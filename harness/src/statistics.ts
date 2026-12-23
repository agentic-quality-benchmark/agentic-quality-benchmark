/**
 * AQB Bootstrap Confidence Intervals
 *
 * Computes confidence intervals for evaluation metrics using
 * bootstrap resampling with a seeded PRNG for reproducibility.
 */

// ─── Types ─────────────────────────────────────────────────────────────────

export interface ConfidenceInterval {
  lower: number;
  upper: number;
  mean: number;
  confidence_level: number; // e.g., 0.95
}

export interface MetricsWithCI {
  precision: ConfidenceInterval;
  recall: ConfidenceInterval;
  f1: ConfidenceInterval;
  fabrication_rate: ConfidenceInterval;
}

export interface PerSampleResult {
  tp: number;
  /** Sum of match scores of those true positives; defaults to `tp` (all full) */
  credit?: number;
  fp: number;
  fn: number;
  fabrications: number;
  total_findings: number;
  /** True for a clean (no-defect) sample. Needed for the fabrication rate. */
  is_clean?: boolean;
}

export interface BootstrapOptions {
  /** Number of bootstrap iterations (default: 1000) */
  iterations?: number;
  /** Confidence level, e.g. 0.95 for 95% CI (default: 0.95) */
  confidence?: number;
  /** Seed for reproducible PRNG (default: undefined = non-deterministic) */
  seed?: number;
}

// ─── Seeded PRNG ───────────────────────────────────────────────────────────

/**
 * Mulberry32: a simple 32-bit seeded PRNG.
 * Returns a function that produces values in [0, 1).
 */
export function mulberry32(seed: number): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ─── Core Bootstrap ────────────────────────────────────────────────────────

/**
 * Compute bootstrap confidence intervals for precision, recall, F1,
 * and fabrication rate from per-sample evaluation results.
 *
 * Uses the percentile method: sort bootstrap estimates and take the
 * alpha/2 and 1 - alpha/2 percentiles as interval bounds.
 *
 * @param perSampleResults - Array of per-sample TP/FP/FN/fabrication counts
 * @param options - Bootstrap configuration
 * @returns Confidence intervals for each metric
 */
export function bootstrapMetricsCI(
  perSampleResults: PerSampleResult[],
  options?: BootstrapOptions,
): MetricsWithCI {
  const iterations = options?.iterations ?? 1000;
  const confidence = options?.confidence ?? 0.95;
  const seed = options?.seed;

  // Edge case: empty input
  if (perSampleResults.length === 0) {
    return makeZeroCI(confidence);
  }

  const rng = seed !== undefined ? mulberry32(seed) : () => Math.random();
  const n = perSampleResults.length;

  const precisionSamples: number[] = [];
  const recallSamples: number[] = [];
  const f1Samples: number[] = [];
  const fabricationSamples: number[] = [];

  for (let iter = 0; iter < iterations; iter++) {
    // Resample with replacement
    let totalTP = 0;
    let totalCredit = 0;
    let totalFP = 0;
    let totalFN = 0;
    let cleanSamples = 0;
    let cleanWithFindings = 0;

    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rng() * n);
      const sample = perSampleResults[idx];
      totalTP += sample.tp;
      totalCredit += sample.credit ?? sample.tp;
      totalFP += sample.fp;
      totalFN += sample.fn;
      if (sample.is_clean ?? sample.fabrications > 0) {
        cleanSamples++;
        if (sample.total_findings > 0) cleanWithFindings++;
      }
    }

    // Compute metrics for this bootstrap iteration
    const precision = totalTP + totalFP > 0 ? totalCredit / (totalTP + totalFP) : 0;
    const recall = totalTP + totalFN > 0 ? totalCredit / (totalTP + totalFN) : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    const fabrication_rate = cleanSamples > 0 ? cleanWithFindings / cleanSamples : 0;

    precisionSamples.push(precision);
    recallSamples.push(recall);
    f1Samples.push(f1);
    fabricationSamples.push(fabrication_rate);
  }

  return {
    precision: buildCI(precisionSamples, confidence),
    recall: buildCI(recallSamples, confidence),
    f1: buildCI(f1Samples, confidence),
    fabrication_rate: buildCI(fabricationSamples, confidence),
  };
}

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Build a confidence interval from bootstrap samples using the percentile method.
 */
function buildCI(samples: number[], confidence: number): ConfidenceInterval {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const alpha = 1 - confidence;

  // Percentile indices (clamped to valid range)
  const lowerIdx = Math.max(0, Math.floor((alpha / 2) * n));
  const upperIdx = Math.min(n - 1, Math.floor((1 - alpha / 2) * n));

  const mean = sorted.reduce((sum, v) => sum + v, 0) / n;

  return {
    lower: sorted[lowerIdx],
    upper: sorted[upperIdx],
    mean,
    confidence_level: confidence,
  };
}

/**
 * Return a zero-valued CI structure for empty data.
 */
function makeZeroCI(confidence: number): MetricsWithCI {
  const zeroInterval: ConfidenceInterval = {
    lower: 0,
    upper: 0,
    mean: 0,
    confidence_level: confidence,
  };
  return {
    precision: { ...zeroInterval },
    recall: { ...zeroInterval },
    f1: { ...zeroInterval },
    fabrication_rate: { ...zeroInterval },
  };
}
