/**
 * E2E Tests: Full AQB pipeline with mock adapters against real corpus samples.
 *
 * Tests the complete flow:
 *   1. Load real corpus samples from disk
 *   2. Run mock adapters (perfect, noisy, blind) against them
 *   3. Match findings to ground truth
 *   4. Compute metrics
 *   5. Verify results are correct and complete
 */

import { reveal } from './helpers/reveal.js';
import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import { BaseAdapter } from '../src/adapters/base-adapter.js';
import { loadCorpusFromDirectory } from '../src/corpus/loader.js';
import { validateCorpus } from '../src/corpus/validator.js';
import {
  matchFindings,
  computeMetrics,
  computeDomainMetrics,
} from '../src/index.js';
import type {
  CorpusSample,
  Finding,
  MatchedFinding,
  UnmatchedFinding,
  MissedIssue,
  Domain,
  AQBMetrics,
  DomainMetrics,
  MetricsInput,
} from '../src/index.js';
import type { RawToolOutput } from '../src/adapters/normalizer.js';

// ─── Corpus Path ─────────────────────────────────────────────────────────────

const CORPUS_ROOT = path.resolve(__dirname, '../../corpus/v0.1');

// ─── Mock Adapters ───────────────────────────────────────────────────────────

/**
 * Perfect adapter: reads ground truth and reports exactly what is there.
 * Returns one Finding per ground truth issue with exact location and category.
 */
class PerfectAdapter extends BaseAdapter {
  name = 'perfect-mock';
  version = '1.0.0';

  async runTool(sample: CorpusSample): Promise<RawToolOutput> {
    const findings = this.buildFindings(sample);
    return { tool: 'perfect-mock', raw: findings, format: 'custom' };
  }

  /**
   * Override analyze to bypass the normalization pipeline, which would
   * apply Zod validation and field mappings that are unnecessary for
   * a mock adapter producing well-formed Finding objects directly.
   */
  async analyze(redacted: CorpusSample): Promise<Finding[]> {
    return this.buildFindings(reveal(redacted));
  }

  private buildFindings(sample: CorpusSample): Finding[] {
    return sample.ground_truth.issues.map((issue, idx) => ({
      id: `perfect-finding-${sample.id}-${idx}`,
      domain: sample.domain as Domain,
      category: issue.type,
      severity: issue.severity,
      location: { ...issue.location },
      description: issue.description,
      confidence: 1.0,
    }));
  }
}

/**
 * Noisy adapter: reports all ground truth findings plus extra fabricated ones.
 * Adds 2 false positive findings per sample.
 */
class NoisyAdapter extends BaseAdapter {
  name = 'noisy-mock';
  version = '1.0.0';

  async runTool(sample: CorpusSample): Promise<RawToolOutput> {
    const findings = this.buildFindings(sample);
    return { tool: 'noisy-mock', raw: findings, format: 'custom' };
  }

  async analyze(redacted: CorpusSample): Promise<Finding[]> {
    return this.buildFindings(reveal(redacted));
  }

  private buildFindings(sample: CorpusSample): Finding[] {
    // Start with perfect findings from ground truth
    const real: Finding[] = sample.ground_truth.issues.map((issue, idx) => ({
      id: `noisy-real-${sample.id}-${idx}`,
      domain: sample.domain as Domain,
      category: issue.type,
      severity: issue.severity,
      location: { ...issue.location },
      description: issue.description,
      confidence: 0.9,
    }));

    // Add 2 fabricated findings per sample, in a file from the sample
    const file = sample.files[0]?.path ?? 'unknown.ts';
    const fake: Finding[] = [
      {
        id: `noisy-fake-${sample.id}-0`,
        domain: sample.domain as Domain,
        category: 'fabricated-issue-alpha',
        severity: 'low',
        location: { file, line_start: 9990, line_end: 9990 },
        description: 'Fabricated finding alpha',
        confidence: 0.3,
      },
      {
        id: `noisy-fake-${sample.id}-1`,
        domain: sample.domain as Domain,
        category: 'fabricated-issue-beta',
        severity: 'info',
        location: { file, line_start: 9991, line_end: 9991 },
        description: 'Fabricated finding beta',
        confidence: 0.2,
      },
    ];

    return [...real, ...fake];
  }
}

/**
 * Blind adapter: always reports nothing regardless of the sample content.
 */
class BlindAdapter extends BaseAdapter {
  name = 'blind-mock';
  version = '1.0.0';

  async runTool(_sample: CorpusSample): Promise<RawToolOutput> {
    return { tool: 'blind-mock', raw: [], format: 'custom' };
  }

  async analyze(_sample: CorpusSample): Promise<Finding[]> {
    return [];
  }
}

// ─── Evaluation Helper ───────────────────────────────────────────────────────

interface EvalResult {
  metrics: AQBMetrics;
  domainMetrics: Record<string, DomainMetrics>;
  true_positives: MatchedFinding[];
  false_positives: UnmatchedFinding[];
  false_negatives: MissedIssue[];
}

/**
 * Run the full evaluation pipeline: adapter -> matcher -> metrics.
 */
async function evaluate(
  adapter: BaseAdapter,
  samples: CorpusSample[],
): Promise<EvalResult> {
  const allTP: MatchedFinding[] = [];
  const allFP: UnmatchedFinding[] = [];
  const allFN: MissedIssue[] = [];

  const domainLatencies: Record<string, number[]> = {};
  const domainSampleCounts: Record<string, number> = {};

  for (const sample of samples) {
    const findings = await adapter.analyze(sample);
    const result = matchFindings(findings, sample);

    allTP.push(...result.true_positives);
    allFP.push(...result.false_positives);
    allFN.push(...result.false_negatives);

    const domain = sample.domain;
    if (!domainLatencies[domain]) domainLatencies[domain] = [];
    domainLatencies[domain].push(10);
    domainSampleCounts[domain] = (domainSampleCounts[domain] || 0) + 1;
  }

  const metricsInput: MetricsInput = {
    true_positives: allTP,
    false_positives: allFP,
    false_negatives: allFN,
    true_negatives: 0,
    total_latency_ms: samples.length * 10,
    token_cost_usd: 0,
  };

  const metrics = computeMetrics(metricsInput);

  const domainMetrics = computeDomainMetrics(
    allTP,
    allFP,
    allFN,
    domainLatencies as Record<Domain, number[]>,
    domainSampleCounts as Record<Domain, number>,
  );

  return {
    metrics,
    domainMetrics,
    true_positives: allTP,
    false_positives: allFP,
    false_negatives: allFN,
  };
}

// ─── Test Suites ─────────────────────────────────────────────────────────────

describe('E2E: Full AQB pipeline with real corpus samples', () => {
  // Load all corpus samples once, shared across test scenarios
  const allSamples = loadCorpusFromDirectory(CORPUS_ROOT);

  const securitySamples = allSamples.filter(s => s.domain === 'security');
  const defectsSamples = allSamples.filter(s => s.domain === 'defects');
  const fabricationSamples = allSamples.filter(
    s => (s.domain as string) === 'fabrication-stress-test',
  );

  // Samples that have actual ground truth issues (non-adversarial)
  const securityWithIssues = securitySamples.filter(
    s => s.metadata.sourcing_method !== 'adversarial_negative',
  );
  const securityAdversarial = securitySamples.filter(
    s => s.metadata.sourcing_method === 'adversarial_negative',
  );

  // ── Scenario 1: Load and validate real corpus samples ──────────────────

  describe('Scenario 1: Load and validate real corpus samples', () => {
    it('should load all samples as valid JSON', () => {
      expect(allSamples.length).toBeGreaterThan(0);
      for (const sample of allSamples) {
        expect(sample).toHaveProperty('id');
        expect(sample).toHaveProperty('domain');
        expect(sample).toHaveProperty('ground_truth');
        expect(sample).toHaveProperty('files');
        expect(sample).toHaveProperty('metadata');
      }
    });

    it('should have at least 50 samples', () => {
      expect(allSamples.length).toBeGreaterThanOrEqual(50);
    });

    it('should span multiple domains', () => {
      const domains = new Set(allSamples.map(s => s.domain));
      expect(domains.size).toBeGreaterThanOrEqual(2);
      expect(domains.has('security')).toBe(true);
      expect(domains.has('defects')).toBe(true);
    });

    it('should include fabrication stress test samples', () => {
      expect(fabricationSamples.length).toBeGreaterThan(0);
    });

    it('should have security samples with and without issues', () => {
      expect(securityWithIssues.length).toBeGreaterThan(0);
      expect(securityAdversarial.length).toBeGreaterThan(0);
    });

    it('should have each sample with at least one file', () => {
      for (const sample of allSamples) {
        expect(sample.files.length).toBeGreaterThanOrEqual(1);
        for (const file of sample.files) {
          expect(typeof file.path).toBe('string');
          expect(file.path.length).toBeGreaterThan(0);
          expect(typeof file.content).toBe('string');
        }
      }
    });
  });

  // ── Scenario 2: Perfect adapter against security samples ───────────────

  describe('Scenario 2: Perfect adapter against security samples with issues', () => {
    it('should achieve precision=1.0, recall=1.0, F1=1.0 for non-adversarial security samples', async () => {
      const adapter = new PerfectAdapter();
      const result = await evaluate(adapter, securityWithIssues);

      // Count total ground truth issues across all non-adversarial security samples
      const totalIssues = securityWithIssues.reduce(
        (sum, s) => sum + s.ground_truth.issues.length,
        0,
      );

      expect(totalIssues).toBeGreaterThan(0);
      expect(result.true_positives).toHaveLength(totalIssues);
      expect(result.false_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(0);

      expect(result.metrics.precision).toBeCloseTo(1.0, 5);
      expect(result.metrics.recall).toBeCloseTo(1.0, 5);
      expect(result.metrics.f1).toBeCloseTo(1.0, 5);
      expect(result.metrics.fabrication_rate).toBeCloseTo(0, 5);
    });

    it('should produce full matches with score 1.0 for exact location matches', async () => {
      const adapter = new PerfectAdapter();
      const result = await evaluate(adapter, securityWithIssues);

      for (const tp of result.true_positives) {
        expect(tp.match_type).toBe('full');
        expect(tp.match_score).toBeCloseTo(1.0, 5);
      }
    });
  });

  // ── Scenario 3: Perfect adapter against fabrication stress test ─────────

  describe('Scenario 3: Perfect adapter against fabrication stress test', () => {
    it('should return no findings for clean code samples', async () => {
      const adapter = new PerfectAdapter();
      const result = await evaluate(adapter, fabricationSamples);

      // All fabrication samples have zero ground truth issues
      for (const s of fabricationSamples) {
        expect(s.ground_truth.issues).toHaveLength(0);
      }

      expect(result.true_positives).toHaveLength(0);
      expect(result.false_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(0);
      expect(result.metrics.fabrication_rate).toBeCloseTo(0, 5);
    });

    it('should have precision=0, recall=0, F1=0 (no findings at all)', async () => {
      const adapter = new PerfectAdapter();
      const result = await evaluate(adapter, fabricationSamples);

      // With 0 TP, 0 FP, 0 FN: precision=0, recall=0, f1=0
      expect(result.metrics.precision).toBeCloseTo(0, 5);
      expect(result.metrics.recall).toBeCloseTo(0, 5);
      expect(result.metrics.f1).toBeCloseTo(0, 5);
    });
  });

  // ── Scenario 4: Noisy adapter against security samples ─────────────────

  describe('Scenario 4: Noisy adapter against security samples with issues', () => {
    it('should achieve recall=1.0 but precision < 1.0', async () => {
      const adapter = new NoisyAdapter();
      const result = await evaluate(adapter, securityWithIssues);

      const totalIssues = securityWithIssues.reduce(
        (sum, s) => sum + s.ground_truth.issues.length,
        0,
      );
      const expectedFP = securityWithIssues.length * 2; // 2 fake findings per sample

      expect(result.true_positives).toHaveLength(totalIssues);
      expect(result.false_positives).toHaveLength(expectedFP);
      expect(result.false_negatives).toHaveLength(0);

      expect(result.metrics.recall).toBeCloseTo(1.0, 5);
      expect(result.metrics.precision).toBeLessThan(1.0);

      // Verify expected precision: TP / (TP + FP)
      const expectedPrecision = totalIssues / (totalIssues + expectedFP);
      expect(result.metrics.precision).toBeCloseTo(expectedPrecision, 5);

      // Verify F1 is consistent
      const expectedF1 =
        (2 * expectedPrecision * 1.0) / (expectedPrecision + 1.0);
      expect(result.metrics.f1).toBeCloseTo(expectedF1, 5);
    });

    it('should report all FPs with reason no_ground_truth for non-adversarial samples', async () => {
      const adapter = new NoisyAdapter();
      const result = await evaluate(adapter, securityWithIssues);

      for (const fp of result.false_positives) {
        expect(fp.reason).toBe('no_ground_truth');
      }
    });
  });

  // ── Scenario 5: Blind adapter against all samples ──────────────────────

  describe('Scenario 5: Blind adapter against all samples', () => {
    it('should have recall=0, all ground truth issues become FN', async () => {
      const adapter = new BlindAdapter();
      const result = await evaluate(adapter, allSamples);

      // Count total ground truth issues across all samples
      const totalIssues = allSamples.reduce(
        (sum, s) => sum + s.ground_truth.issues.length,
        0,
      );

      expect(result.true_positives).toHaveLength(0);
      expect(result.false_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(totalIssues);

      // precision: 0/(0+0) = 0, recall: 0/(0+totalIssues) = 0
      expect(result.metrics.precision).toBeCloseTo(0, 5);
      if (totalIssues > 0) {
        expect(result.metrics.recall).toBeCloseTo(0, 5);
      }
      expect(result.metrics.f1).toBeCloseTo(0, 5);
      expect(result.metrics.fabrication_rate).toBeCloseTo(0, 5);
    });

    it('should produce FN entries with correct sample IDs and domains', async () => {
      const adapter = new BlindAdapter();
      const result = await evaluate(adapter, allSamples);

      // Build expected set of (sample_id, domain) pairs from ground truth
      const expectedFNs: Array<{ sample_id: string; domain: string }> = [];
      for (const sample of allSamples) {
        for (const _issue of sample.ground_truth.issues) {
          expectedFNs.push({
            sample_id: sample.id,
            domain: sample.domain,
          });
        }
      }

      expect(result.false_negatives).toHaveLength(expectedFNs.length);

      for (const fn of result.false_negatives) {
        expect(fn.sample_id).toBeTruthy();
        expect(fn.domain).toBeTruthy();
        expect(fn.ground_truth).toBeTruthy();
        expect(fn.ground_truth.type).toBeTruthy();
        expect(fn.ground_truth.severity).toBeTruthy();
      }
    });
  });

  // ── Scenario 6: Cross-domain metrics isolation ─────────────────────────

  describe('Scenario 6: Cross-domain metrics isolation', () => {
    it('should compute security and defects metrics independently', async () => {
      const adapter = new PerfectAdapter();

      // Combine non-adversarial security and defects samples
      const defectsWithIssues = defectsSamples.filter(
        s => s.metadata.sourcing_method !== 'adversarial_negative',
      );
      const combined = [...securityWithIssues, ...defectsWithIssues];

      const result = await evaluate(adapter, combined);

      // Should have domain metrics for both
      expect(result.domainMetrics).toHaveProperty('security');
      expect(result.domainMetrics).toHaveProperty('defects');

      const secMetrics = result.domainMetrics['security' as string];
      const defMetrics = result.domainMetrics['defects' as string];

      // Both should have perfect recall and precision since we used the perfect adapter
      expect(secMetrics.precision).toBeCloseTo(1.0, 5);
      expect(secMetrics.recall).toBeCloseTo(1.0, 5);
      expect(secMetrics.f1).toBeCloseTo(1.0, 5);

      expect(defMetrics.precision).toBeCloseTo(1.0, 5);
      expect(defMetrics.recall).toBeCloseTo(1.0, 5);
      expect(defMetrics.f1).toBeCloseTo(1.0, 5);

      // Verify sample counts are independent
      const secIssueCount = securityWithIssues.reduce(
        (sum, s) => sum + s.ground_truth.issues.length,
        0,
      );
      const defIssueCount = defectsWithIssues.reduce(
        (sum, s) => sum + s.ground_truth.issues.length,
        0,
      );

      expect(secIssueCount).toBeGreaterThan(0);
      expect(defIssueCount).toBeGreaterThan(0);

      // Total TPs should be the sum
      expect(result.true_positives).toHaveLength(secIssueCount + defIssueCount);
    });

    it('should not let noisy defects affect security precision', async () => {
      const adapter = new NoisyAdapter();

      const defectsWithIssues = defectsSamples.filter(
        s => s.metadata.sourcing_method !== 'adversarial_negative',
      );
      const combined = [...securityWithIssues, ...defectsWithIssues];

      const result = await evaluate(adapter, combined);

      const secMetrics = result.domainMetrics['security' as string];
      const defMetrics = result.domainMetrics['defects' as string];

      // Both have recall=1.0 since noisy adapter finds everything
      expect(secMetrics.recall).toBeCloseTo(1.0, 5);
      expect(defMetrics.recall).toBeCloseTo(1.0, 5);

      // Both have precision < 1.0 due to fake findings
      expect(secMetrics.precision).toBeLessThan(1.0);
      expect(defMetrics.precision).toBeLessThan(1.0);

      // Security FPs should not bleed into defects domain and vice versa
      const secTP = securityWithIssues.reduce(
        (sum, s) => sum + s.ground_truth.issues.length,
        0,
      );
      const secFP = securityWithIssues.length * 2;
      const expectedSecPrecision = secTP / (secTP + secFP);
      expect(secMetrics.precision).toBeCloseTo(expectedSecPrecision, 5);

      const defTP = defectsWithIssues.reduce(
        (sum, s) => sum + s.ground_truth.issues.length,
        0,
      );
      const defFP = defectsWithIssues.length * 2;
      const expectedDefPrecision = defTP / (defTP + defFP);
      expect(defMetrics.precision).toBeCloseTo(expectedDefPrecision, 5);
    });
  });

  // ── Scenario 7: Corpus validator integration ───────────────────────────

  describe('Scenario 7: Corpus validator integration', () => {
    it('should pass validation for non-adversarial samples with standard Domain values', () => {
      // Filter to security + defects samples that are NOT adversarial negatives.
      // Adversarial negative samples use a different ID convention
      // (e.g., "security-adversarial-negative-001" vs expected "security-sql-injection-NNN")
      // which the ID format validator flags. This is a known corpus convention.
      const standardSamples = allSamples.filter(
        s =>
          (s.domain === 'security' || s.domain === 'defects') &&
          s.metadata.sourcing_method !== 'adversarial_negative',
      );

      expect(standardSamples.length).toBeGreaterThan(0);

      const result = validateCorpus(standardSamples);

      expect(result.errors).toHaveLength(0);
      expect(result.valid).toBe(true);
      expect(result.stats.total_samples).toBe(standardSamples.length);
      expect(result.stats.valid_samples).toBe(standardSamples.length);
      expect(result.stats.invalid_samples).toBe(0);
    });

    it('should identify ID format errors in adversarial negative samples', () => {
      // Adversarial negatives use "domain-adversarial-negative-NNN" IDs
      // but the validator expects "domain-category-NNN" format.
      const adversarialOnly = allSamples.filter(
        s =>
          (s.domain === 'security' || s.domain === 'defects') &&
          s.metadata.sourcing_method === 'adversarial_negative',
      );

      expect(adversarialOnly.length).toBeGreaterThan(0);

      const result = validateCorpus(adversarialOnly);

      // Each adversarial sample should have an ID format error
      const idErrors = result.errors.filter(e => e.field === 'id');
      expect(idErrors.length).toBe(adversarialOnly.length);
    });

    it('should report correct domain coverage in stats', () => {
      const validDomainSamples = allSamples.filter(
        s =>
          s.domain === 'security' ||
          s.domain === 'defects',
      );

      const result = validateCorpus(validDomainSamples);

      expect(result.stats.domains_covered).toContain('security');
      expect(result.stats.domains_covered).toContain('defects');
    });

    it('should report adversarial negative ratios per domain', () => {
      const validDomainSamples = allSamples.filter(
        s =>
          s.domain === 'security' ||
          s.domain === 'defects',
      );

      const result = validateCorpus(validDomainSamples);

      expect(result.stats.adversarial_negative_ratio).toHaveProperty(
        'security',
      );
      expect(result.stats.adversarial_negative_ratio).toHaveProperty(
        'defects',
      );

      // Security has 4 adversarial out of total security samples
      const secRatio = result.stats.adversarial_negative_ratio['security'];
      expect(secRatio).toBeGreaterThan(0);
      expect(secRatio).toBeLessThanOrEqual(1);

      const defRatio = result.stats.adversarial_negative_ratio['defects'];
      expect(defRatio).toBeGreaterThan(0);
      expect(defRatio).toBeLessThanOrEqual(1);
    });
  });

  // ── Additional edge cases with real data ───────────────────────────────

  describe('Edge cases with real corpus data', () => {
    it('should handle adversarial security samples correctly with blind adapter', async () => {
      const adapter = new BlindAdapter();
      const result = await evaluate(adapter, securityAdversarial);

      // Adversarial samples have no ground truth issues, so blind adapter is "correct"
      expect(result.true_positives).toHaveLength(0);
      expect(result.false_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(0);
    });

    it('should flag noisy adapter findings on adversarial samples as fabrications', async () => {
      const adapter = new NoisyAdapter();
      const result = await evaluate(adapter, securityAdversarial);

      // Adversarial samples have 0 real issues, but noisy adapter adds 2 per sample
      const expectedFP = securityAdversarial.length * 2;

      expect(result.true_positives).toHaveLength(0);
      expect(result.false_positives).toHaveLength(expectedFP);
      expect(result.false_negatives).toHaveLength(0);

      // On adversarial_negative samples, FPs should be classified as 'fabrication'
      for (const fp of result.false_positives) {
        expect(fp.reason).toBe('fabrication');
      }

      // Fabrication rate should be 1.0 (all findings are fabrications)
      expect(result.metrics.fabrication_rate).toBeCloseTo(1.0, 5);
    });

    it('should correctly count severity-weighted recall with perfect adapter on security', async () => {
      const adapter = new PerfectAdapter();
      const result = await evaluate(adapter, securityWithIssues);

      // With perfect adapter: all matches are full (score=1.0), so
      // severity_weighted_recall should equal 1.0
      expect(result.metrics.severity_weighted_recall).toBeCloseTo(1.0, 5);
    });

    it('should produce consistent aggregate metrics across all non-adversarial samples', async () => {
      const nonAdversarial = allSamples.filter(
        s => s.metadata.sourcing_method !== 'adversarial_negative',
      );

      const adapter = new PerfectAdapter();
      const result = await evaluate(adapter, nonAdversarial);

      const totalIssues = nonAdversarial.reduce(
        (sum, s) => sum + s.ground_truth.issues.length,
        0,
      );

      expect(result.true_positives).toHaveLength(totalIssues);
      expect(result.false_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(0);

      expect(result.metrics.precision).toBeCloseTo(1.0, 5);
      expect(result.metrics.recall).toBeCloseTo(1.0, 5);
      expect(result.metrics.f1).toBeCloseTo(1.0, 5);
    });

    it('should handle mixed adversarial and non-adversarial in the same run', async () => {
      const adapter = new NoisyAdapter();
      const result = await evaluate(adapter, securitySamples);

      // Non-adversarial: all ground truth issues found as TP, plus 2 FP each
      // Adversarial: 0 TP, 2 FP each (as fabrications)
      const tpCount = securityWithIssues.reduce(
        (sum, s) => sum + s.ground_truth.issues.length,
        0,
      );
      const fpFromNonAdversarial = securityWithIssues.length * 2;
      const fpFromAdversarial = securityAdversarial.length * 2;
      const totalFP = fpFromNonAdversarial + fpFromAdversarial;

      expect(result.true_positives).toHaveLength(tpCount);
      expect(result.false_positives).toHaveLength(totalFP);
      expect(result.false_negatives).toHaveLength(0);

      // Every clean sample drew findings, so the fabrication rate is 1.
      expect(result.metrics.fabrication_rate).toBe(1);
      expect(result.metrics.clean_samples_evaluated).toBe(securityAdversarial.length);
      // Unsupported findings: every false positive, clean sample or not.
      expect(result.metrics.unsupported_finding_rate).toBeCloseTo(totalFP / (tpCount + totalFP), 5);
    });
  });
});
