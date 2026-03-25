/**
 * Finding-to-Ground-Truth Matcher
 *
 * Implements fuzzy matching between tool findings and corpus ground truth.
 * Uses location proximity + issue type compatibility.
 */

import type {
  Finding,
  GroundTruthIssue,
  MatchedFinding,
  UnmatchedFinding,
  MissedIssue,
  MatchType,
  CorpusSample,
} from './types.js';

/** Configuration for matching behavior */
export interface MatcherConfig {
  /** Maximum line distance for single-line issues (default: 5) */
  lineProximity: number;
  /** Minimum line range overlap for multi-line issues (default: 0.5) */
  overlapThreshold: number;
  /** Partial match score weight (default: 0.5) */
  partialMatchWeight: number;
  /** Category compatibility map (e.g., CWE-89 matches sql-injection) */
  categoryAliases: Record<string, string[]>;
  /** Proximity decay model: linear or exponential (default: 'linear') */
  proximityDecay: 'linear' | 'exponential';
  /** Minimum location score for a full match (default: 0.8) */
  fullMatchThreshold: number;
  /** Minimum location score for a partial match (default: 0.3) */
  partialMatchThreshold: number;
}

const DEFAULT_CONFIG: MatcherConfig = {
  lineProximity: 5,
  overlapThreshold: 0.5,
  partialMatchWeight: 0.5,
  proximityDecay: 'linear',
  fullMatchThreshold: 0.8,
  partialMatchThreshold: 0.3,
  categoryAliases: {
    'CWE-89': ['sql-injection', 'sqli'],
    'CWE-79': ['xss', 'cross-site-scripting'],
    'CWE-78': ['command-injection', 'os-injection'],
    'CWE-22': ['path-traversal', 'directory-traversal'],
    'CWE-798': ['hardcoded-secrets', 'hardcoded-credentials'],
    'CWE-327': ['crypto-weakness', 'weak-cryptography'],
    'CWE-918': ['ssrf', 'server-side-request-forgery'],
    'CWE-20': ['input-validation', 'improper-input-validation'],
    'CWE-77': ['command-injection-generic'],
    'CWE-94': ['code-injection'],
    'CWE-119': ['buffer-overflow', 'buffer-overrun'],
    'CWE-125': ['out-of-bounds-read', 'buffer-over-read'],
    'CWE-190': ['integer-overflow', 'integer-wrap'],
    'CWE-200': ['information-exposure', 'info-leak'],
    'CWE-269': ['privilege-escalation', 'improper-privilege'],
    'CWE-287': ['improper-authentication', 'auth-bypass'],
    'CWE-306': ['missing-authentication'],
    'CWE-352': ['csrf', 'cross-site-request-forgery'],
    'CWE-416': ['use-after-free', 'dangling-pointer'],
    'CWE-434': ['unrestricted-upload', 'file-upload'],
    'CWE-476': ['null-pointer-dereference', 'null-deref'],
    'CWE-502': ['deserialization', 'insecure-deserialization'],
    'CWE-611': ['xxe', 'xml-external-entity'],
    'CWE-732': ['incorrect-permissions', 'permission-weakness', 'incorrect-permission', 'permission-assignment'],
    'CWE-787': ['out-of-bounds-write', 'buffer-overflow-write'],
    'CWE-862': ['missing-authorization', 'authz-bypass', 'authz-missing'],
    'CWE-863': ['incorrect-authorization', 'authz-incorrect'],
  },
};

/**
 * Match findings against ground truth for a corpus sample.
 */
export function matchFindings(
  findings: Finding[],
  sample: CorpusSample,
  config: Partial<MatcherConfig> = {},
): {
  true_positives: MatchedFinding[];
  false_positives: UnmatchedFinding[];
  false_negatives: MissedIssue[];
} {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const groundTruth = sample.ground_truth.issues;
  const fpMarkers = sample.ground_truth.false_positives;

  const true_positives: MatchedFinding[] = [];
  const false_positives: UnmatchedFinding[] = [];
  const matched_gt_indices = new Set<number>();

  // Match each finding to the best ground truth issue
  for (const finding of findings) {
    let bestMatch: { gt: GroundTruthIssue; idx: number; score: number; type: MatchType } | null = null;

    for (let i = 0; i < groundTruth.length; i++) {
      if (matched_gt_indices.has(i)) continue;

      const gt = groundTruth[i];
      const match = computeMatch(finding, gt, cfg);

      if (match && (!bestMatch || match.score > bestMatch.score)) {
        bestMatch = { gt, idx: i, ...match };
      }
    }

    if (bestMatch) {
      matched_gt_indices.add(bestMatch.idx);
      true_positives.push({
        finding,
        ground_truth: bestMatch.gt,
        match_type: bestMatch.type,
        match_score: bestMatch.score,
      });
    } else {
      // Check if this is a known false positive marker
      const isFabricatedOnClean = sample.metadata.sourcing_method === 'adversarial_negative';
      false_positives.push({
        finding,
        reason: isFabricatedOnClean ? 'fabrication' : 'no_ground_truth',
      });
    }
  }

  // Remaining unmatched ground truth = false negatives
  const false_negatives: MissedIssue[] = groundTruth
    .filter((_, i) => !matched_gt_indices.has(i))
    .map(gt => ({ ground_truth: gt, sample_id: sample.id, domain: sample.domain }));

  return { true_positives, false_positives, false_negatives };
}

/**
 * Compute match between a finding and a ground truth issue.
 */
function computeMatch(
  finding: Finding,
  gt: GroundTruthIssue,
  cfg: MatcherConfig,
): { score: number; type: MatchType } | null {
  // Step 1: File must match
  if (!filesMatch(finding.location.file, gt.location.file)) {
    return null;
  }

  // Step 2: Location proximity
  const locationScore = computeLocationScore(finding.location, gt.location, cfg);
  if (locationScore === 0) {
    return null;
  }

  // Step 3: Domain/category compatibility
  const categoryScore = computeCategoryScore(finding, gt, cfg);

  if (locationScore >= cfg.fullMatchThreshold && categoryScore >= 1.0) {
    // Full match: strong location + exact category
    return { score: locationScore * categoryScore, type: 'full' };
  } else if (locationScore >= cfg.partialMatchThreshold && categoryScore > 0) {
    // Partial match: moderate location or inexact category
    return {
      score: locationScore * categoryScore * cfg.partialMatchWeight,
      type: 'partial',
    };
  }

  return null;
}

function filesMatch(a: string, b: string): boolean {
  // Normalize paths for comparison
  const normalize = (p: string) => p.replace(/^\.\//, '').replace(/\\/g, '/');
  return normalize(a) === normalize(b);
}

export function computeLocationScore(
  finding: { line_start: number; line_end: number },
  gt: { line_start: number; line_end: number },
  cfg: Pick<MatcherConfig, 'lineProximity' | 'overlapThreshold' | 'proximityDecay'>,
): number {
  const fStart = finding.line_start;
  const fEnd = finding.line_end;
  const gStart = gt.line_start;
  const gEnd = gt.line_end;
  const decay = cfg.proximityDecay ?? 'linear';

  // Single-line issues: use proximity
  if (gStart === gEnd) {
    const distance = Math.min(Math.abs(fStart - gStart), Math.abs(fEnd - gStart));
    if (distance === 0) return 1.0;
    if (distance >= cfg.lineProximity) return 0;

    if (decay === 'exponential') {
      const halfLife = cfg.lineProximity / 2;
      return Math.exp(-distance / halfLife);
    }
    // Linear decay
    return 1 - (distance / cfg.lineProximity);
  }

  // Multi-line issues: use overlap
  const overlapStart = Math.max(fStart, gStart);
  const overlapEnd = Math.min(fEnd, gEnd);
  const overlap = Math.max(0, overlapEnd - overlapStart + 1);
  const gtRange = gEnd - gStart + 1;
  const overlapRatio = overlap / gtRange;

  return overlapRatio >= cfg.overlapThreshold ? overlapRatio : 0;
}

function computeCategoryScore(
  finding: Finding,
  gt: GroundTruthIssue,
  cfg: MatcherConfig,
): number {
  // Exact match
  if (finding.category === gt.type) return 1.0;

  // Check aliases
  const findingAliases = cfg.categoryAliases[finding.category] || [];
  const gtAliases = cfg.categoryAliases[gt.type] || [];

  if (findingAliases.includes(gt.type) || gtAliases.includes(finding.category)) {
    return 1.0;
  }

  // Check if they share any alias group
  for (const [, aliases] of Object.entries(cfg.categoryAliases)) {
    const findingInGroup = aliases.includes(finding.category) || finding.category in cfg.categoryAliases;
    const gtInGroup = aliases.includes(gt.type) || gt.type in cfg.categoryAliases;
    if (findingInGroup && gtInGroup) {
      return 0.7; // Same family but not exact
    }
  }

  // Domain match but different category (e.g., both security but different vuln type)
  if (finding.domain === domainFromType(gt.type)) {
    return 0.3;
  }

  return 0;
}

function domainFromType(type: string): string {
  if (type.startsWith('CWE-')) return 'security';
  const defectTypes = ['null-deref', 'race-condition', 'off-by-one', 'resource-leak', 'state-corruption', 'type-confusion'];
  if (defectTypes.includes(type)) return 'defects';
  const testGenTypes = ['edge-case', 'mutation-killed', 'mutation-survived', 'branch-uncovered'];
  if (testGenTypes.includes(type) || type.startsWith('mutation-')) return 'test-generation';
  const coverageTypes = ['uncovered-branch', 'uncovered-line', 'dead-code', 'unreachable-code'];
  if (coverageTypes.includes(type) || type.startsWith('coverage-')) return 'coverage-analysis';
  const requirementTypes = ['ambiguity', 'incompleteness', 'inconsistency', 'untestable'];
  if (requirementTypes.includes(type) || type.startsWith('requirement-')) return 'requirements';
  const contractTypes = ['breaking-change', 'schema-violation', 'api-incompatibility'];
  if (contractTypes.includes(type) || type.startsWith('contract-') || type === 'contract-breach') return 'contracts';
  const qualityTypes = ['code-smell', 'complexity', 'duplication', 'maintainability'];
  if (qualityTypes.includes(type) || type.startsWith('quality-') || type === 'quality-metric') return 'quality';
  const a11yTypes = ['wcag-violation', 'aria-misuse', 'color-contrast', 'keyboard-trap'];
  if (a11yTypes.includes(type) || type.startsWith('accessibility-') || type.startsWith('a11y-')) return 'accessibility';
  const perfTypes = ['latency-regression', 'memory-leak', 'cpu-hotspot', 'n-plus-one'];
  if (perfTypes.includes(type) || type.startsWith('performance-') || type.startsWith('perf-')) return 'performance';
  const chaosTypes = ['cascade-failure', 'timeout-handling', 'circuit-breaker-missing', 'retry-storm'];
  if (chaosTypes.includes(type) || type.startsWith('chaos-') || type.startsWith('fault-')) return 'chaos-resilience';
  const codeIntelTypes = ['impact-prediction', 'dependency-risk', 'change-coupling'];
  if (codeIntelTypes.includes(type) || type.startsWith('code-intel-')) return 'code-intelligence';
  const enterpriseTypes = ['protocol-violation', 'schema-mismatch', 'message-format-error'];
  if (enterpriseTypes.includes(type) || type.startsWith('enterprise-') || type.startsWith('integration-')) return 'enterprise-integration';
  const flakyTypes = ['non-deterministic', 'timing-dependent', 'order-dependent', 'resource-leak-test'];
  if (flakyTypes.includes(type) || type.startsWith('flaky-')) return 'flaky-tests';
  const visualTypes = ['layout-shift', 'visual-diff', 'screenshot-mismatch', 'responsive-break'];
  if (visualTypes.includes(type) || type.startsWith('visual-')) return 'visual-regression';
  return 'unknown';
}
