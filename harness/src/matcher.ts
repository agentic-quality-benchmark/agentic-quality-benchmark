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
import { CWE_TAXONOMY } from './cwe-taxonomy.js';
import { normalizeCategory, categoryCompatibility } from './category-normalizer.js';
import { DOMAIN_ISSUE_TYPES } from './issue-types.js';

/** Configuration for matching behavior */
export interface MatcherConfig {
  /** Maximum line distance for single-line issues (default: 5) */
  lineProximity: number;
  /** Minimum line range overlap for multi-line issues (default: 0.5) */
  overlapThreshold: number;
  /** Partial match score weight (default: 0.5) */
  partialMatchWeight: number;
  /** Category compatibility map — overrides taxonomy when provided */
  categoryAliases: Record<string, string[]>;
  /** Proximity decay model: linear or exponential (default: 'linear') */
  proximityDecay: 'linear' | 'exponential';
  /** Minimum location score for a full match (default: 0.8) */
  fullMatchThreshold: number;
  /** Minimum location score for a partial match (default: 0.3) */
  partialMatchThreshold: number;
}

/**
 * Build default category aliases by merging the full CWE taxonomy.
 * The taxonomy is the single source of truth; this ensures backward compatibility.
 */
function buildDefaultAliases(): Record<string, string[]> {
  const aliases: Record<string, string[]> = {};
  for (const [cwe, names] of Object.entries(CWE_TAXONOMY)) {
    aliases[cwe] = [...names];
  }
  return aliases;
}

export const DEFAULT_MATCHER_CONFIG: MatcherConfig = {
  lineProximity: 5,
  overlapThreshold: 0.5,
  partialMatchWeight: 0.5,
  proximityDecay: 'linear',
  fullMatchThreshold: 0.8,
  partialMatchThreshold: 0.3,
  categoryAliases: buildDefaultAliases(),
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
  const cfg = { ...DEFAULT_MATCHER_CONFIG, ...config };
  const groundTruth = sample.ground_truth.issues;

  const true_positives: MatchedFinding[] = [];
  const false_positives: UnmatchedFinding[] = [];
  const matched_gt_indices = new Set<number>();

  // Match each finding to the best ground truth issue
  for (const finding of findings) {
    let bestMatch: { gt: GroundTruthIssue; idx: number; score: number; type: MatchType } | null = null;

    let rightPlaceWrongType = false;

    for (let i = 0; i < groundTruth.length; i++) {
      if (matched_gt_indices.has(i)) continue;

      const gt = groundTruth[i];
      const match = computeMatch(finding, gt, cfg);
      if (!match && pointsAt(finding, gt, cfg)) rightPlaceWrongType = true;

      if (match && (!bestMatch || match.score > bestMatch.score)) {
        bestMatch = { gt, idx: i, ...match };
      }
    }

    if (bestMatch) {
      matched_gt_indices.add(bestMatch.idx);
      true_positives.push({
        finding,
        sample_id: sample.id,
        ground_truth: bestMatch.gt,
        match_type: bestMatch.type,
        match_score: bestMatch.score,
      });
    } else {
      // Check if this is a known false positive marker
      const isFabricatedOnClean = sample.metadata.sourcing_method === 'adversarial_negative';
      false_positives.push({
        finding,
        sample_id: sample.id,
        reason: isFabricatedOnClean
          ? 'fabrication'
          : rightPlaceWrongType ? 'wrong_type' : 'no_ground_truth',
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
  // Steps 1 and 2: right file, and near one of the places the issue is at
  const locationScore = placeScore(finding, gt, cfg);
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

/** True when a finding is in the right file and place for an issue, whatever its type. */
function pointsAt(finding: Finding, gt: GroundTruthIssue, cfg: MatcherConfig): boolean {
  return placeScore(finding, gt, cfg) >= cfg.partialMatchThreshold;
}

/**
 * How well a finding's location fits an issue: the best fit over the issue's
 * own location and the other places it is accepted at (`also_at`). 0 when the
 * finding is in another file or nowhere near any of them.
 */
function placeScore(finding: Finding, gt: GroundTruthIssue, cfg: MatcherConfig): number {
  let best = 0;
  for (const place of [gt.location, ...(gt.also_at ?? [])]) {
    if (!filesMatch(finding.location.file, place.file)) continue;
    best = Math.max(best, computeLocationScore(finding.location, place, cfg));
  }
  return best;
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

const UMBRELLA_DEFECT = normalizeCategory('logic-error');
const DEFECT_CLASSES: ReadonlySet<string> = new Set(DOMAIN_ISSUE_TYPES.defects.map((t) => normalizeCategory(t)));

/**
 * Score how well a finding's category names the ground-truth issue type.
 *
 *   1.0  the same type: identical, equal after normalization, a configured
 *        alias, or both resolve to the same CWE; also any defect class
 *        reported where ground truth holds only the catch-all 'logic-error'
 *   0.3  a related type: two different CWEs in the same family
 *        (for example command injection reported for SQL injection)
 *   0    anything else
 *
 * Sharing a domain is not a match. The domain is given to the tool with the
 * sample, so crediting it would reward "something is wrong near here" with
 * any label at all. The per-domain vocabulary is in issue-types.ts.
 */
export function computeCategoryScore(
  finding: Pick<Finding, 'category'>,
  gt: Pick<GroundTruthIssue, 'type'>,
  cfg: Pick<MatcherConfig, 'categoryAliases'>,
): number {
  // Exact match (raw)
  if (finding.category === gt.type) return 1.0;

  // Normalized match (handles case, separators, abbreviations, CWE resolution)
  const normFinding = normalizeCategory(finding.category);
  const normGt = normalizeCategory(gt.type);
  if (normFinding === normGt) return 1.0;

  // A ground-truth 'logic-error' is a real bug imported from project history
  // with no narrower class on record. A finding that names any defect class
  // there has named the same bug more precisely than the label can.
  if (normGt === UMBRELLA_DEFECT && DEFECT_CLASSES.has(normFinding)) return 1.0;

  // Configured aliases: one side is listed as an alias of the other
  const findingAliases = cfg.categoryAliases[finding.category] || [];
  const gtAliases = cfg.categoryAliases[gt.type] || [];
  if (
    findingAliases.includes(gt.type) || gtAliases.includes(finding.category) ||
    findingAliases.includes(normGt) || gtAliases.includes(normFinding)
  ) {
    return 1.0;
  }

  // Both are aliases inside one configured group
  for (const aliases of Object.values(cfg.categoryAliases)) {
    const findingInGroup = aliases.includes(finding.category) || aliases.includes(normFinding);
    const gtInGroup = aliases.includes(gt.type) || aliases.includes(normGt);
    if (findingInGroup && gtInGroup) return 1.0;
  }

  // CWE-aware comparison
  const compat = categoryCompatibility(finding.category, gt.type);
  if (compat >= 0.8) return 1.0; // same CWE
  if (compat >= 0.4) return 0.3; // different CWE, same family

  return 0;
}
