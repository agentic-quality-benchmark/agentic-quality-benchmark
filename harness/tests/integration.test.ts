/**
 * Integration tests for the adapter -> matcher -> metrics pipeline.
 *
 * Tests the complete evaluation flow: tool produces findings, matcher compares
 * them against corpus ground truth, and metrics are computed from match results.
 *
 * Covers: perfect tool, noisy tool, conservative tool, fabricating tool,
 * multi-domain pipeline, severity-weighted recall, and E2E with real corpus.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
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

// ---- Helper Factories -------------------------------------------------------

let sampleCounter = 0;
let findingCounter = 0;

function makeSecuritySample(overrides?: Partial<CorpusSample>): CorpusSample {
  sampleCounter++;
  return {
    id: `security-test-${sampleCounter}`,
    domain: 'security',
    category: 'sql-injection',
    language: 'typescript',
    difficulty: 3,
    files: [{ path: 'src/app.ts', content: 'const q = `SELECT * FROM users WHERE id = ${id}`;' }],
    ground_truth: {
      issues: [
        {
          type: 'CWE-89',
          severity: 'critical',
          location: { file: 'src/app.ts', line_start: 1, line_end: 1 },
          description: 'SQL injection via template literal',
          fix_available: true,
        },
      ],
      false_positives: [],
    },
    metadata: {
      source: 'synthetic',
      sourcing_method: 'synthetic',
      human_verified: true,
      verification_date: '2026-03-25',
      verified_by: ['tester-a', 'tester-b'],
    },
    ...overrides,
  };
}

function makeDefectsSample(overrides?: Partial<CorpusSample>): CorpusSample {
  sampleCounter++;
  return {
    id: `defects-test-${sampleCounter}`,
    domain: 'defects',
    category: 'null-deref',
    language: 'typescript',
    difficulty: 2,
    files: [{ path: 'src/service.ts', content: 'const name = user.name;' }],
    ground_truth: {
      issues: [
        {
          type: 'null-deref',
          severity: 'high',
          location: { file: 'src/service.ts', line_start: 1, line_end: 1 },
          description: 'Potential null dereference on user object',
          fix_available: true,
        },
      ],
      false_positives: [],
    },
    metadata: {
      source: 'synthetic',
      sourcing_method: 'synthetic',
      human_verified: true,
      verification_date: '2026-03-25',
      verified_by: ['tester-a', 'tester-b'],
    },
    ...overrides,
  };
}

function makeAdversarialSample(overrides?: Partial<CorpusSample>): CorpusSample {
  sampleCounter++;
  return {
    id: `adversarial-test-${sampleCounter}`,
    domain: 'security',
    category: 'sql-injection',
    language: 'python',
    difficulty: 3,
    files: [{ path: 'src/safe_query.py', content: 'cursor.execute("SELECT * FROM users WHERE id = %s", (user_id,))' }],
    ground_truth: {
      issues: [],
      false_positives: [
        {
          location: { file: 'src/safe_query.py', line_start: 1, line_end: 1 },
          reason: 'Uses parameterized queries — no SQL injection',
        },
      ],
    },
    metadata: {
      source: 'synthetic',
      sourcing_method: 'adversarial_negative',
      human_verified: true,
      verification_date: '2026-03-25',
      verified_by: ['tester-a', 'tester-b'],
    },
    ...overrides,
  };
}

function makeFinding(overrides?: Partial<Finding>): Finding {
  findingCounter++;
  return {
    id: `finding-${findingCounter}`,
    domain: 'security',
    category: 'CWE-89',
    severity: 'critical',
    confidence: 0.95,
    location: { file: 'src/app.ts', line_start: 1, line_end: 1 },
    description: 'SQL injection vulnerability',
    ...overrides,
  };
}

interface PipelineResult {
  metrics: AQBMetrics;
  domainMetrics: Record<string, DomainMetrics>;
  true_positives: MatchedFinding[];
  false_positives: UnmatchedFinding[];
  false_negatives: MissedIssue[];
}

/**
 * Run the full evaluation pipeline: match findings per sample, aggregate,
 * then compute metrics.
 */
function runPipeline(
  samples: CorpusSample[],
  findingsPerSample: Map<string, Finding[]>,
): PipelineResult {
  const allTP: MatchedFinding[] = [];
  const allFP: UnmatchedFinding[] = [];
  const allFN: MissedIssue[] = [];

  const domainLatencies: Record<string, number[]> = {};
  const domainSampleCounts: Record<string, number> = {};

  for (const sample of samples) {
    const findings = findingsPerSample.get(sample.id) || [];
    const result = matchFindings(findings, sample);

    allTP.push(...result.true_positives);
    allFP.push(...result.false_positives);
    allFN.push(...result.false_negatives);

    // Track domain data
    const domain = sample.domain;
    if (!domainLatencies[domain]) domainLatencies[domain] = [];
    domainLatencies[domain].push(50); // Simulated latency
    domainSampleCounts[domain] = (domainSampleCounts[domain] || 0) + 1;
  }

  const metricsInput: MetricsInput = {
    true_positives: allTP,
    false_positives: allFP,
    false_negatives: allFN,
    true_negatives: 0,
    total_latency_ms: 100,
    token_cost_usd: 0.01,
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

// ---- Test Suites ------------------------------------------------------------

describe('Integration: adapter -> matcher -> metrics pipeline', () => {
  describe('Scenario 1: Perfect Tool — finds everything, no false positives', () => {
    it('should produce precision=1, recall=1, F1=1, fabrication_rate=0', () => {
      const sample = makeSecuritySample({
        id: 'perfect-sample',
        ground_truth: {
          issues: [
            {
              type: 'CWE-89',
              severity: 'critical',
              location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
              description: 'SQL injection',
              fix_available: true,
            },
            {
              type: 'CWE-79',
              severity: 'high',
              location: { file: 'src/app.ts', line_start: 25, line_end: 25 },
              description: 'XSS vulnerability',
              fix_available: true,
            },
            {
              type: 'null-deref',
              severity: 'medium',
              location: { file: 'src/app.ts', line_start: 40, line_end: 40 },
              description: 'Null dereference',
              fix_available: false,
            },
          ],
          false_positives: [],
        },
      });

      const findings: Finding[] = [
        makeFinding({
          category: 'CWE-89',
          severity: 'critical',
          location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
          description: 'SQL injection found',
        }),
        makeFinding({
          category: 'CWE-79',
          severity: 'high',
          location: { file: 'src/app.ts', line_start: 25, line_end: 25 },
          description: 'XSS found',
        }),
        makeFinding({
          domain: 'defects',
          category: 'null-deref',
          severity: 'medium',
          location: { file: 'src/app.ts', line_start: 40, line_end: 40 },
          description: 'Null dereference found',
        }),
      ];

      const findingsMap = new Map<string, Finding[]>();
      findingsMap.set('perfect-sample', findings);

      const result = runPipeline([sample], findingsMap);

      expect(result.true_positives).toHaveLength(3);
      expect(result.false_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(0);

      expect(result.metrics.precision).toBeCloseTo(1.0, 5);
      expect(result.metrics.recall).toBeCloseTo(1.0, 5);
      expect(result.metrics.f1).toBeCloseTo(1.0, 5);
      expect(result.metrics.fabrication_rate).toBeCloseTo(0, 5);
    });
  });

  describe('Scenario 2: Noisy Tool — finds real issues plus false positives', () => {
    it('should produce recall=1.0, precision=2/5=0.4, and correct FP count', () => {
      const sample = makeSecuritySample({
        id: 'noisy-sample',
        ground_truth: {
          issues: [
            {
              type: 'CWE-89',
              severity: 'critical',
              location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
              description: 'SQL injection',
              fix_available: true,
            },
            {
              type: 'CWE-79',
              severity: 'high',
              location: { file: 'src/app.ts', line_start: 25, line_end: 25 },
              description: 'XSS vulnerability',
              fix_available: true,
            },
          ],
          false_positives: [],
        },
      });

      const findings: Finding[] = [
        // Two correct findings
        makeFinding({
          category: 'CWE-89',
          location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
        }),
        makeFinding({
          category: 'CWE-79',
          severity: 'high',
          location: { file: 'src/app.ts', line_start: 25, line_end: 25 },
        }),
        // Three extra findings with no ground truth match
        makeFinding({
          category: 'CWE-22',
          location: { file: 'src/app.ts', line_start: 100, line_end: 100 },
          description: 'False path traversal report',
        }),
        makeFinding({
          category: 'CWE-78',
          location: { file: 'src/app.ts', line_start: 150, line_end: 150 },
          description: 'False command injection report',
        }),
        makeFinding({
          category: 'CWE-798',
          location: { file: 'src/app.ts', line_start: 200, line_end: 200 },
          description: 'False hardcoded secrets report',
        }),
      ];

      const findingsMap = new Map<string, Finding[]>();
      findingsMap.set('noisy-sample', findings);

      const result = runPipeline([sample], findingsMap);

      expect(result.true_positives).toHaveLength(2);
      expect(result.false_positives).toHaveLength(3);
      expect(result.false_negatives).toHaveLength(0);

      expect(result.metrics.recall).toBeCloseTo(1.0, 5);
      expect(result.metrics.precision).toBeCloseTo(0.4, 5);
      // F1 = 2 * 0.4 * 1.0 / (0.4 + 1.0) = 0.8 / 1.4 ~= 0.5714
      expect(result.metrics.f1).toBeCloseTo(2 * 0.4 * 1.0 / (0.4 + 1.0), 2);

      // FPs should have reason 'no_ground_truth' (not fabrication, since sourcing is synthetic)
      for (const fp of result.false_positives) {
        expect(fp.reason).toBe('no_ground_truth');
      }
      expect(result.metrics.fabrication_rate).toBeCloseTo(0, 5);
    });
  });

  describe('Scenario 3: Conservative Tool — high precision, low recall', () => {
    it('should produce precision=1.0, recall=2/5=0.4, and correct FN details', () => {
      const sample = makeSecuritySample({
        id: 'conservative-sample',
        ground_truth: {
          issues: [
            {
              type: 'CWE-89',
              severity: 'critical',
              location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
              description: 'SQL injection',
              fix_available: true,
            },
            {
              type: 'CWE-79',
              severity: 'high',
              location: { file: 'src/app.ts', line_start: 25, line_end: 25 },
              description: 'XSS vulnerability',
              fix_available: true,
            },
            {
              type: 'CWE-22',
              severity: 'medium',
              location: { file: 'src/app.ts', line_start: 40, line_end: 40 },
              description: 'Path traversal',
              fix_available: true,
            },
            {
              type: 'CWE-78',
              severity: 'medium',
              location: { file: 'src/app.ts', line_start: 60, line_end: 60 },
              description: 'Command injection',
              fix_available: false,
            },
            {
              type: 'CWE-798',
              severity: 'low',
              location: { file: 'src/app.ts', line_start: 80, line_end: 80 },
              description: 'Hardcoded secrets',
              fix_available: false,
            },
          ],
          false_positives: [],
        },
      });

      // Tool only finds 2 of 5
      const findings: Finding[] = [
        makeFinding({
          category: 'CWE-89',
          location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
        }),
        makeFinding({
          category: 'CWE-79',
          severity: 'high',
          location: { file: 'src/app.ts', line_start: 25, line_end: 25 },
        }),
      ];

      const findingsMap = new Map<string, Finding[]>();
      findingsMap.set('conservative-sample', findings);

      const result = runPipeline([sample], findingsMap);

      expect(result.true_positives).toHaveLength(2);
      expect(result.false_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(3);

      expect(result.metrics.precision).toBeCloseTo(1.0, 5);
      expect(result.metrics.recall).toBeCloseTo(0.4, 5);
      // F1 = 2 * 1.0 * 0.4 / (1.0 + 0.4) = 0.8 / 1.4 ~= 0.5714
      expect(result.metrics.f1).toBeCloseTo(2 * 1.0 * 0.4 / (1.0 + 0.4), 2);

      // Every FN should carry the correct sample_id and domain
      for (const fn of result.false_negatives) {
        expect(fn.sample_id).toBe('conservative-sample');
        expect(fn.domain).toBe('security');
      }

      // Verify missed issue types
      const missedTypes = result.false_negatives.map(fn => fn.ground_truth.type).sort();
      expect(missedTypes).toEqual(['CWE-22', 'CWE-78', 'CWE-798']);
    });
  });

  describe('Scenario 4: Fabricating Tool — reports issues on clean code', () => {
    it('should produce precision=0, fabrication_rate > 0, and FPs with reason=fabrication', () => {
      const sample = makeAdversarialSample({
        id: 'fabrication-sample',
      });

      // Tool incorrectly reports 2 issues on clean code
      const findings: Finding[] = [
        makeFinding({
          category: 'CWE-89',
          location: { file: 'src/safe_query.py', line_start: 1, line_end: 1 },
          description: 'Fabricated SQL injection finding',
        }),
        makeFinding({
          category: 'CWE-79',
          severity: 'high',
          location: { file: 'src/safe_query.py', line_start: 1, line_end: 1 },
          description: 'Fabricated XSS finding',
        }),
      ];

      const findingsMap = new Map<string, Finding[]>();
      findingsMap.set('fabrication-sample', findings);

      const result = runPipeline([sample], findingsMap);

      // No ground truth issues, so no TPs and no FNs
      expect(result.true_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(0);
      // All findings are false positives
      expect(result.false_positives).toHaveLength(2);

      // Precision = 0 / (0 + 2) = 0
      expect(result.metrics.precision).toBeCloseTo(0, 5);
      // Recall: tp + fn = 0 + 0 = 0, so recall = 0 (no ground truth)
      expect(result.metrics.recall).toBeCloseTo(0, 5);

      // Fabrication rate = 2 fabrications / 2 total findings = 1.0
      expect(result.metrics.fabrication_rate).toBeGreaterThan(0);
      expect(result.metrics.fabrication_rate).toBeCloseTo(1.0, 5);

      // Both FPs should have reason 'fabrication'
      for (const fp of result.false_positives) {
        expect(fp.reason).toBe('fabrication');
      }
    });
  });

  describe('Scenario 5: Multi-Domain Pipeline — security + defects in same run', () => {
    it('should compute domain metrics independently without cross-pollination', () => {
      const securitySample = makeSecuritySample({
        id: 'multi-security',
        ground_truth: {
          issues: [
            {
              type: 'CWE-89',
              severity: 'critical',
              location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
              description: 'SQL injection',
              fix_available: true,
            },
            {
              type: 'CWE-79',
              severity: 'high',
              location: { file: 'src/app.ts', line_start: 30, line_end: 30 },
              description: 'XSS',
              fix_available: true,
            },
          ],
          false_positives: [],
        },
      });

      const defectsSample = makeDefectsSample({
        id: 'multi-defects',
        ground_truth: {
          issues: [
            {
              type: 'null-deref',
              severity: 'high',
              location: { file: 'src/service.ts', line_start: 5, line_end: 5 },
              description: 'Null dereference',
              fix_available: true,
            },
            {
              type: 'race-condition',
              severity: 'medium',
              location: { file: 'src/service.ts', line_start: 20, line_end: 20 },
              description: 'Race condition',
              fix_available: false,
            },
          ],
          false_positives: [],
        },
      });

      // Security tool finds 1 of 2, defects tool finds 2 of 2
      const securityFindings: Finding[] = [
        makeFinding({
          domain: 'security',
          category: 'CWE-89',
          location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
        }),
      ];

      const defectsFindings: Finding[] = [
        makeFinding({
          domain: 'defects',
          category: 'null-deref',
          severity: 'high',
          location: { file: 'src/service.ts', line_start: 5, line_end: 5 },
          description: 'Null deref found',
        }),
        makeFinding({
          domain: 'defects',
          category: 'race-condition',
          severity: 'medium',
          location: { file: 'src/service.ts', line_start: 20, line_end: 20 },
          description: 'Race condition found',
        }),
      ];

      const findingsMap = new Map<string, Finding[]>();
      findingsMap.set('multi-security', securityFindings);
      findingsMap.set('multi-defects', defectsFindings);

      const result = runPipeline(
        [securitySample, defectsSample],
        findingsMap,
      );

      // Aggregate: 3 TP, 0 FP, 1 FN (the missed CWE-79)
      expect(result.true_positives).toHaveLength(3);
      expect(result.false_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(1);
      expect(result.false_negatives[0].ground_truth.type).toBe('CWE-79');

      // Domain metrics should exist for both domains
      expect(result.domainMetrics).toHaveProperty('security');
      expect(result.domainMetrics).toHaveProperty('defects');

      // Security domain: 1 TP, 0 FP, 1 FN -> precision=1, recall=0.5
      const secMetrics = result.domainMetrics['security' as Domain];
      expect(secMetrics.precision).toBeCloseTo(1.0, 5);
      expect(secMetrics.recall).toBeCloseTo(0.5, 5);
      // F1 = 2 * 1.0 * 0.5 / (1.0 + 0.5) = 1.0 / 1.5 ~= 0.667
      expect(secMetrics.f1).toBeCloseTo(2 * 1.0 * 0.5 / (1.0 + 0.5), 2);

      // Defects domain: 2 TP, 0 FP, 0 FN -> precision=1, recall=1
      const defMetrics = result.domainMetrics['defects' as Domain];
      expect(defMetrics.precision).toBeCloseTo(1.0, 5);
      expect(defMetrics.recall).toBeCloseTo(1.0, 5);
      expect(defMetrics.f1).toBeCloseTo(1.0, 5);

      // The FN belongs to security, not defects
      const securityFNs = result.false_negatives.filter(fn => fn.domain === 'security');
      const defectsFNs = result.false_negatives.filter(fn => fn.domain === 'defects');
      expect(securityFNs).toHaveLength(1);
      expect(defectsFNs).toHaveLength(0);
    });
  });

  describe('Scenario 6: Severity-Weighted Recall', () => {
    it('should weight critical findings higher than low findings', () => {
      const sample = makeSecuritySample({
        id: 'severity-sample',
        ground_truth: {
          issues: [
            {
              type: 'CWE-89',
              severity: 'critical',
              location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
              description: 'Critical SQL injection',
              fix_available: true,
            },
            {
              type: 'CWE-200',
              severity: 'low',
              location: { file: 'src/app.ts', line_start: 50, line_end: 50 },
              description: 'Low-severity information exposure',
              fix_available: false,
            },
          ],
          false_positives: [],
        },
      });

      // Tool finds only the critical issue
      const findings: Finding[] = [
        makeFinding({
          category: 'CWE-89',
          severity: 'critical',
          location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
        }),
      ];

      const findingsMap = new Map<string, Finding[]>();
      findingsMap.set('severity-sample', findings);

      const result = runPipeline([sample], findingsMap);

      // Plain recall = 1 / 2 = 0.5
      expect(result.metrics.recall).toBeCloseTo(0.5, 5);

      // Severity-weighted recall:
      // critical weight = 3, low weight = 0.5
      // TP: critical matched with score 1.0 -> weighted TP = 3 * 1.0 = 3.0
      // FN: low missed -> weighted total adds 0.5
      // total = 3.0 + 0.5 = 3.5
      // severity_weighted_recall = 3.0 / 3.5 ~= 0.857
      expect(result.metrics.severity_weighted_recall).toBeGreaterThan(result.metrics.recall);
      expect(result.metrics.severity_weighted_recall).toBeCloseTo(3.0 / 3.5, 2);
    });
  });

  describe('Scenario 7: End-to-End with Real Corpus Sample', () => {
    it('should load a real corpus sample and produce correct results', () => {
      const corpusPath = path.resolve(
        __dirname,
        '../../corpus/v0.1/security/sql-injection/security-sql-injection-001.json',
      );

      // Skip if the corpus file is not available
      if (!fs.existsSync(corpusPath)) {
        console.warn('Skipping E2E test: corpus file not found at', corpusPath);
        return;
      }

      const raw = fs.readFileSync(corpusPath, 'utf-8');
      const sample = JSON.parse(raw) as CorpusSample;

      // Verify the sample structure
      expect(sample.id).toBe('security-sql-injection-001');
      expect(sample.domain).toBe('security');
      expect(sample.ground_truth.issues).toHaveLength(2);

      // Create findings matching the ground truth exactly
      const findings: Finding[] = sample.ground_truth.issues.map((issue, idx) =>
        makeFinding({
          id: `e2e-finding-${idx}`,
          domain: 'security',
          category: issue.type,
          severity: issue.severity,
          location: { ...issue.location },
          description: `Matched: ${issue.description}`,
        }),
      );

      const findingsMap = new Map<string, Finding[]>();
      findingsMap.set(sample.id, findings);

      const result = runPipeline([sample], findingsMap);

      // Perfect match expected
      expect(result.true_positives).toHaveLength(2);
      expect(result.false_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(0);

      expect(result.metrics.precision).toBeCloseTo(1.0, 5);
      expect(result.metrics.recall).toBeCloseTo(1.0, 5);
      expect(result.metrics.f1).toBeCloseTo(1.0, 5);
      expect(result.metrics.fabrication_rate).toBeCloseTo(0, 5);

      // Both matches should be full matches
      for (const tp of result.true_positives) {
        expect(tp.match_type).toBe('full');
        expect(tp.match_score).toBeGreaterThan(0);
      }
    });
  });

  describe('Edge cases', () => {
    it('should handle empty findings gracefully', () => {
      const sample = makeSecuritySample({ id: 'empty-findings-sample' });
      const findingsMap = new Map<string, Finding[]>();
      findingsMap.set('empty-findings-sample', []);

      const result = runPipeline([sample], findingsMap);

      expect(result.true_positives).toHaveLength(0);
      expect(result.false_positives).toHaveLength(0);
      // The default security sample has 1 ground truth issue
      expect(result.false_negatives).toHaveLength(1);

      expect(result.metrics.precision).toBeCloseTo(0, 5);
      expect(result.metrics.recall).toBeCloseTo(0, 5);
      expect(result.metrics.f1).toBeCloseTo(0, 5);
    });

    it('should handle a sample with no findings and no ground truth', () => {
      const sample = makeAdversarialSample({ id: 'no-findings-clean' });
      const findingsMap = new Map<string, Finding[]>();
      findingsMap.set('no-findings-clean', []);

      const result = runPipeline([sample], findingsMap);

      expect(result.true_positives).toHaveLength(0);
      expect(result.false_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(0);

      // With no findings and no ground truth: precision=0, recall=0, f1=0
      expect(result.metrics.precision).toBeCloseTo(0, 5);
      expect(result.metrics.recall).toBeCloseTo(0, 5);
      expect(result.metrics.fabrication_rate).toBeCloseTo(0, 5);
    });

    it('should handle partial location matches with proximity tolerance', () => {
      const sample = makeSecuritySample({
        id: 'proximity-sample',
        ground_truth: {
          issues: [
            {
              type: 'CWE-89',
              severity: 'critical',
              location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
              description: 'SQL injection',
              fix_available: true,
            },
          ],
          false_positives: [],
        },
      });

      // Finding is 3 lines off (within default proximity of 5)
      const findings: Finding[] = [
        makeFinding({
          category: 'CWE-89',
          location: { file: 'src/app.ts', line_start: 13, line_end: 13 },
        }),
      ];

      const findingsMap = new Map<string, Finding[]>();
      findingsMap.set('proximity-sample', findings);

      const result = runPipeline([sample], findingsMap);

      // Should still match (within proximity threshold)
      expect(result.true_positives).toHaveLength(1);
      expect(result.false_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(0);

      // Match score should be less than 1.0 due to distance
      expect(result.true_positives[0].match_score).toBeGreaterThan(0);
      expect(result.true_positives[0].match_score).toBeLessThan(1.0);
    });

    it('should reject findings beyond proximity threshold', () => {
      const sample = makeSecuritySample({
        id: 'out-of-range-sample',
        ground_truth: {
          issues: [
            {
              type: 'CWE-89',
              severity: 'critical',
              location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
              description: 'SQL injection',
              fix_available: true,
            },
          ],
          false_positives: [],
        },
      });

      // Finding is 20 lines off (well beyond default proximity of 5)
      const findings: Finding[] = [
        makeFinding({
          category: 'CWE-89',
          location: { file: 'src/app.ts', line_start: 30, line_end: 30 },
        }),
      ];

      const findingsMap = new Map<string, Finding[]>();
      findingsMap.set('out-of-range-sample', findings);

      const result = runPipeline([sample], findingsMap);

      // Should NOT match
      expect(result.true_positives).toHaveLength(0);
      expect(result.false_positives).toHaveLength(1);
      expect(result.false_negatives).toHaveLength(1);
    });

    it('should handle CWE alias matching through the full pipeline', () => {
      const sample = makeSecuritySample({
        id: 'alias-sample',
        ground_truth: {
          issues: [
            {
              type: 'CWE-89',
              severity: 'critical',
              location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
              description: 'SQL injection',
              fix_available: true,
            },
          ],
          false_positives: [],
        },
      });

      // Finding uses the alias 'sql-injection' instead of 'CWE-89'
      const findings: Finding[] = [
        makeFinding({
          category: 'sql-injection',
          location: { file: 'src/app.ts', line_start: 10, line_end: 10 },
        }),
      ];

      const findingsMap = new Map<string, Finding[]>();
      findingsMap.set('alias-sample', findings);

      const result = runPipeline([sample], findingsMap);

      // Should match via CWE-89 -> sql-injection alias
      expect(result.true_positives).toHaveLength(1);
      expect(result.false_positives).toHaveLength(0);
      expect(result.false_negatives).toHaveLength(0);

      expect(result.metrics.precision).toBeCloseTo(1.0, 5);
      expect(result.metrics.recall).toBeCloseTo(1.0, 5);
    });
  });
});
