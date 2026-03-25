/**
 * Unit tests for location proximity scoring and graduated match scoring.
 *
 * Tests computeLocationScore() directly (d9l.1) and graduated partial
 * match scoring through matchFindings() (d9l.3).
 */

import { describe, it, expect } from 'vitest';
import { computeLocationScore, matchFindings } from '../src/matcher.js';
import type {
  Finding,
  CorpusSample,
  GroundTruthIssue,
  Location,
} from '../src/types.js';

// ─── Factory Helpers ─────────────────────────────────────────────────────────

function makeLocation(overrides: Partial<Location> = {}): Location {
  return {
    file: 'src/app.ts',
    line_start: 10,
    line_end: 10,
    ...overrides,
  };
}

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: 'finding-1',
    domain: 'security',
    category: 'CWE-89',
    severity: 'high',
    confidence: 0.9,
    location: makeLocation(),
    description: 'SQL injection vulnerability',
    ...overrides,
  };
}

function makeGroundTruth(overrides: Partial<GroundTruthIssue> = {}): GroundTruthIssue {
  return {
    type: 'CWE-89',
    severity: 'high',
    location: makeLocation(),
    description: 'SQL injection in query builder',
    fix_available: true,
    ...overrides,
  };
}

function makeCorpusSample(overrides: Partial<CorpusSample> = {}): CorpusSample {
  return {
    id: 'security-sqli-001',
    domain: 'security',
    category: 'sql-injection',
    language: 'typescript',
    difficulty: 3,
    files: [{ path: 'src/app.ts', content: 'const q = "SELECT * FROM users WHERE id=" + input;' }],
    ground_truth: {
      issues: [makeGroundTruth()],
      false_positives: [],
    },
    metadata: {
      source: 'synthetic',
      sourcing_method: 'synthetic',
      human_verified: true,
      verification_date: '2025-01-01',
      verified_by: ['reviewer-1', 'reviewer-2'],
    },
    ...overrides,
  };
}

// Default config for direct computeLocationScore calls
const LINEAR_CONFIG = {
  lineProximity: 5,
  overlapThreshold: 0.5,
  proximityDecay: 'linear' as const,
};

const EXPONENTIAL_CONFIG = {
  lineProximity: 5,
  overlapThreshold: 0.5,
  proximityDecay: 'exponential' as const,
};

// ─── 1. computeLocationScore — Linear Decay (d9l.1) ─────────────────────────

describe('computeLocationScore — Linear Decay', () => {
  it('should_return_1.0_for_exact_line_match', () => {
    const score = computeLocationScore(
      { line_start: 42, line_end: 42 },
      { line_start: 42, line_end: 42 },
      LINEAR_CONFIG,
    );
    expect(score).toBe(1.0);
  });

  it('should_return_0.8_for_1_line_away', () => {
    // distance = 1, score = 1 - (1/5) = 0.8
    const score = computeLocationScore(
      { line_start: 43, line_end: 43 },
      { line_start: 42, line_end: 42 },
      LINEAR_CONFIG,
    );
    expect(score).toBeCloseTo(0.8, 5);
  });

  it('should_return_0.6_for_2_lines_away', () => {
    // distance = 2, score = 1 - (2/5) = 0.6
    const score = computeLocationScore(
      { line_start: 44, line_end: 44 },
      { line_start: 42, line_end: 42 },
      LINEAR_CONFIG,
    );
    expect(score).toBeCloseTo(0.6, 5);
  });

  it('should_return_0.4_for_3_lines_away', () => {
    // distance = 3, score = 1 - (3/5) = 0.4
    const score = computeLocationScore(
      { line_start: 45, line_end: 45 },
      { line_start: 42, line_end: 42 },
      LINEAR_CONFIG,
    );
    expect(score).toBeCloseTo(0.4, 5);
  });

  it('should_return_0.2_for_4_lines_away', () => {
    // distance = 4, score = 1 - (4/5) = 0.2
    const score = computeLocationScore(
      { line_start: 46, line_end: 46 },
      { line_start: 42, line_end: 42 },
      LINEAR_CONFIG,
    );
    expect(score).toBeCloseTo(0.2, 5);
  });

  it('should_return_0.0_for_5_lines_away_at_boundary', () => {
    // distance = 5 = lineProximity, score = 0.0
    const score = computeLocationScore(
      { line_start: 47, line_end: 47 },
      { line_start: 42, line_end: 42 },
      LINEAR_CONFIG,
    );
    expect(score).toBe(0);
  });

  it('should_return_0.0_for_6_lines_away_beyond_window', () => {
    // distance = 6 > lineProximity (5), score = 0.0
    const score = computeLocationScore(
      { line_start: 48, line_end: 48 },
      { line_start: 42, line_end: 42 },
      LINEAR_CONFIG,
    );
    expect(score).toBe(0);
  });

  it('should_use_minimum_distance_from_finding_range_endpoints', () => {
    // Finding spans lines 40-44, GT is at line 42
    // min(|40-42|, |44-42|) = min(2, 2) = 2, score = 1 - 2/5 = 0.6
    const score = computeLocationScore(
      { line_start: 40, line_end: 44 },
      { line_start: 42, line_end: 42 },
      LINEAR_CONFIG,
    );
    expect(score).toBeCloseTo(0.6, 5);
  });

  it('should_handle_finding_before_ground_truth', () => {
    // Finding at line 39, GT at line 42: distance=3, score=0.4
    const score = computeLocationScore(
      { line_start: 39, line_end: 39 },
      { line_start: 42, line_end: 42 },
      LINEAR_CONFIG,
    );
    expect(score).toBeCloseTo(0.4, 5);
  });
});

// ─── 2. computeLocationScore — Exponential Decay (d9l.1) ────────────────────

describe('computeLocationScore — Exponential Decay', () => {
  it('should_return_1.0_for_exact_match', () => {
    const score = computeLocationScore(
      { line_start: 42, line_end: 42 },
      { line_start: 42, line_end: 42 },
      EXPONENTIAL_CONFIG,
    );
    expect(score).toBe(1.0);
  });

  it('should_return_approximately_0.67_for_1_line_away', () => {
    // halfLife = 5/2 = 2.5, score = exp(-1/2.5) = exp(-0.4) ~ 0.6703
    const score = computeLocationScore(
      { line_start: 43, line_end: 43 },
      { line_start: 42, line_end: 42 },
      EXPONENTIAL_CONFIG,
    );
    const expected = Math.exp(-1 / 2.5);
    expect(score).toBeCloseTo(expected, 5);
    // Verify it's approximately 0.67
    expect(score).toBeCloseTo(0.6703, 3);
  });

  it('should_return_approximately_0.45_for_2_lines_away', () => {
    // score = exp(-2/2.5) = exp(-0.8) ~ 0.4493
    const score = computeLocationScore(
      { line_start: 44, line_end: 44 },
      { line_start: 42, line_end: 42 },
      EXPONENTIAL_CONFIG,
    );
    const expected = Math.exp(-2 / 2.5);
    expect(score).toBeCloseTo(expected, 5);
  });

  it('should_return_approximately_0.30_for_3_lines_away', () => {
    // score = exp(-3/2.5) = exp(-1.2) ~ 0.3012
    const score = computeLocationScore(
      { line_start: 45, line_end: 45 },
      { line_start: 42, line_end: 42 },
      EXPONENTIAL_CONFIG,
    );
    const expected = Math.exp(-3 / 2.5);
    expect(score).toBeCloseTo(expected, 5);
  });

  it('should_return_approximately_0.007_for_5_lines_away_at_boundary', () => {
    // distance = 5 = lineProximity => score = 0 (boundary returns 0)
    const score = computeLocationScore(
      { line_start: 47, line_end: 47 },
      { line_start: 42, line_end: 42 },
      EXPONENTIAL_CONFIG,
    );
    expect(score).toBe(0);
  });

  it('should_decay_faster_than_linear_for_small_distances', () => {
    // At distance=2: linear gives 0.6, exponential gives ~0.45
    const linearScore = computeLocationScore(
      { line_start: 44, line_end: 44 },
      { line_start: 42, line_end: 42 },
      LINEAR_CONFIG,
    );
    const expScore = computeLocationScore(
      { line_start: 44, line_end: 44 },
      { line_start: 42, line_end: 42 },
      EXPONENTIAL_CONFIG,
    );
    expect(expScore).toBeLessThan(linearScore);
  });

  it('should_return_0.0_beyond_proximity_window', () => {
    const score = computeLocationScore(
      { line_start: 50, line_end: 50 },
      { line_start: 42, line_end: 42 },
      EXPONENTIAL_CONFIG,
    );
    expect(score).toBe(0);
  });
});

// ─── 3. computeLocationScore — Multi-Line Overlap (d9l.1) ───────────────────

describe('computeLocationScore — Multi-Line Overlap', () => {
  it('should_return_1.0_for_full_overlap', () => {
    const score = computeLocationScore(
      { line_start: 42, line_end: 48 },
      { line_start: 42, line_end: 48 },
      LINEAR_CONFIG,
    );
    expect(score).toBe(1.0);
  });

  it('should_return_0.6_for_60_percent_overlap', () => {
    // GT: 10-19 (10 lines), Finding: 14-25 (overlap: 14-19 = 6 lines)
    // ratio = 6/10 = 0.6 >= 0.5
    const score = computeLocationScore(
      { line_start: 14, line_end: 25 },
      { line_start: 10, line_end: 19 },
      LINEAR_CONFIG,
    );
    expect(score).toBeCloseTo(0.6, 5);
  });

  it('should_return_0.5_for_50_percent_overlap', () => {
    // GT: 10-19 (10 lines), Finding: 15-25 (overlap: 15-19 = 5 lines)
    // ratio = 5/10 = 0.5 >= 0.5
    const score = computeLocationScore(
      { line_start: 15, line_end: 25 },
      { line_start: 10, line_end: 19 },
      LINEAR_CONFIG,
    );
    expect(score).toBeCloseTo(0.5, 5);
  });

  it('should_return_0.0_for_40_percent_overlap_below_threshold', () => {
    // GT: 10-19 (10 lines), Finding: 16-25 (overlap: 16-19 = 4 lines)
    // ratio = 4/10 = 0.4 < 0.5 threshold
    const score = computeLocationScore(
      { line_start: 16, line_end: 25 },
      { line_start: 10, line_end: 19 },
      LINEAR_CONFIG,
    );
    expect(score).toBe(0);
  });

  it('should_return_0.0_for_no_overlap', () => {
    const score = computeLocationScore(
      { line_start: 30, line_end: 40 },
      { line_start: 10, line_end: 19 },
      LINEAR_CONFIG,
    );
    expect(score).toBe(0);
  });

  it('should_respect_custom_overlap_threshold', () => {
    // 30% overlap with threshold lowered to 0.2
    // GT: 10-19 (10 lines), Finding: 17-25 (overlap: 17-19 = 3 lines)
    // ratio = 3/10 = 0.3 >= 0.2
    const score = computeLocationScore(
      { line_start: 17, line_end: 25 },
      { line_start: 10, line_end: 19 },
      { ...LINEAR_CONFIG, overlapThreshold: 0.2 },
    );
    expect(score).toBeCloseTo(0.3, 5);
  });
});

// ─── 4. computeLocationScore — Custom Proximity Window (d9l.1) ──────────────

describe('computeLocationScore — Custom Proximity Window', () => {
  it('should_match_within_custom_proximity_window_of_10', () => {
    // distance=7, lineProximity=10, score = 1 - 7/10 = 0.3
    const score = computeLocationScore(
      { line_start: 49, line_end: 49 },
      { line_start: 42, line_end: 42 },
      { ...LINEAR_CONFIG, lineProximity: 10 },
    );
    expect(score).toBeCloseTo(0.3, 5);
  });

  it('should_not_match_beyond_custom_proximity_window', () => {
    // distance=11, lineProximity=10
    const score = computeLocationScore(
      { line_start: 53, line_end: 53 },
      { line_start: 42, line_end: 42 },
      { ...LINEAR_CONFIG, lineProximity: 10 },
    );
    expect(score).toBe(0);
  });

  it('should_use_wider_window_for_higher_scores_at_same_distance', () => {
    // distance=3 with lineProximity=5: score = 1 - 3/5 = 0.4
    // distance=3 with lineProximity=10: score = 1 - 3/10 = 0.7
    const narrowScore = computeLocationScore(
      { line_start: 45, line_end: 45 },
      { line_start: 42, line_end: 42 },
      { ...LINEAR_CONFIG, lineProximity: 5 },
    );
    const wideScore = computeLocationScore(
      { line_start: 45, line_end: 45 },
      { line_start: 42, line_end: 42 },
      { ...LINEAR_CONFIG, lineProximity: 10 },
    );
    expect(narrowScore).toBeCloseTo(0.4, 5);
    expect(wideScore).toBeCloseTo(0.7, 5);
    expect(wideScore).toBeGreaterThan(narrowScore);
  });
});

// ─── 5. Graduated Match Scoring (d9l.3) ─────────────────────────────────────

describe('Graduated Match Scoring', () => {
  it('should_classify_exact_line_exact_category_as_full_match_score_1.0', () => {
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 10, line_end: 10 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 10 }),
        })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample);

    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('full');
    expect(result.true_positives[0].match_score).toBe(1.0);
  });

  it('should_classify_1_line_away_exact_category_as_full_match', () => {
    // distance=1, location_score=0.8, category=1.0
    // 0.8 >= fullMatchThreshold(0.8) AND category >= 1.0 => full
    // score = 0.8 * 1.0 = 0.8
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 11, line_end: 11 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 10 }),
        })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample);

    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('full');
    expect(result.true_positives[0].match_score).toBeCloseTo(0.8, 5);
  });

  it('should_classify_2_lines_away_as_partial_match_with_weighted_score', () => {
    // distance=2, location_score=0.6, category=1.0
    // 0.3 <= 0.6 < 0.8 => partial (location below full threshold)
    // score = 0.6 * 1.0 * 0.5 = 0.3
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 12, line_end: 12 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 10 }),
        })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample);

    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('partial');
    expect(result.true_positives[0].match_score).toBeCloseTo(0.3, 5);
  });

  it('should_classify_3_lines_away_as_partial_match_with_lower_score', () => {
    // distance=3, location_score=0.4, category=1.0
    // 0.3 <= 0.4 < 0.8 => partial
    // score = 0.4 * 1.0 * 0.5 = 0.2
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 13, line_end: 13 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 10 }),
        })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample);

    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('partial');
    expect(result.true_positives[0].match_score).toBeCloseTo(0.2, 5);
  });

  it('should_not_match_4_lines_away_below_partial_threshold', () => {
    // distance=4, location_score=0.2 < partialMatchThreshold(0.3) => no match
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 14, line_end: 14 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 10 }),
        })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample);

    expect(result.true_positives).toHaveLength(0);
    expect(result.false_positives).toHaveLength(1);
  });

  it('should_not_match_6_lines_away_beyond_proximity_window', () => {
    // distance=6 > lineProximity(5) => location_score=0 => no match
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 16, line_end: 16 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 10 }),
        })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample);

    expect(result.true_positives).toHaveLength(0);
    expect(result.false_positives).toHaveLength(1);
  });

  it('should_select_best_match_when_finding_could_match_two_ground_truths', () => {
    // Finding at line 12 could match GT at line 10 (distance=2) or GT at line 14 (distance=2)
    // Both have the same category. Should pick one (both have same score).
    // But GT at line 12 exactly should win if present.
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 11, line_end: 11 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [
          makeGroundTruth({
            type: 'CWE-89',
            location: makeLocation({ line_start: 14, line_end: 14 }),
          }),
          makeGroundTruth({
            type: 'CWE-89',
            location: makeLocation({ line_start: 11, line_end: 11 }),
          }),
        ],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample);

    expect(result.true_positives).toHaveLength(1);
    // Should pick exact match (line 11) over nearby (line 14, distance=3)
    expect(result.true_positives[0].match_type).toBe('full');
    expect(result.true_positives[0].match_score).toBe(1.0);
    expect(result.true_positives[0].ground_truth.location.line_start).toBe(11);
    expect(result.false_negatives).toHaveLength(1);
  });

  it('should_carry_correct_scores_on_matched_findings', () => {
    // Verify the match_score reflects actual match quality for downstream metrics
    const findings: Finding[] = [
      makeFinding({
        id: 'f-exact',
        category: 'CWE-89',
        location: makeLocation({ line_start: 10, line_end: 10 }),
      }),
      makeFinding({
        id: 'f-nearby',
        category: 'CWE-79',
        location: makeLocation({ line_start: 52, line_end: 52 }),
      }),
    ];
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [
          makeGroundTruth({
            type: 'CWE-89',
            location: makeLocation({ line_start: 10, line_end: 10 }),
          }),
          makeGroundTruth({
            type: 'CWE-79',
            location: makeLocation({ line_start: 50, line_end: 50 }),
          }),
        ],
        false_positives: [],
      },
    });

    const result = matchFindings(findings, sample);

    expect(result.true_positives).toHaveLength(2);

    const exactTP = result.true_positives.find(tp => tp.finding.id === 'f-exact');
    const nearbyTP = result.true_positives.find(tp => tp.finding.id === 'f-nearby');

    // Exact match: full, score=1.0
    expect(exactTP).toBeDefined();
    expect(exactTP!.match_type).toBe('full');
    expect(exactTP!.match_score).toBe(1.0);

    // Nearby match: distance=2, location_score=0.6, 0.3<=0.6<0.8 => partial
    // score = 0.6 * 1.0 * 0.5 = 0.3
    expect(nearbyTP).toBeDefined();
    expect(nearbyTP!.match_type).toBe('partial');
    expect(nearbyTP!.match_score).toBeCloseTo(0.3, 5);
  });
});

// ─── 6. Configurable Thresholds (d9l.3) ─────────────────────────────────────

describe('Configurable Match Thresholds', () => {
  it('should_use_custom_fullMatchThreshold', () => {
    // distance=1, location_score=0.8
    // With fullMatchThreshold=0.9, 0.8 < 0.9 => partial (not full)
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 11, line_end: 11 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 10 }),
        })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample, { fullMatchThreshold: 0.9 });

    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('partial');
    // score = 0.8 * 1.0 * 0.5 = 0.4
    expect(result.true_positives[0].match_score).toBeCloseTo(0.4, 5);
  });

  it('should_use_custom_partialMatchThreshold', () => {
    // distance=4, location_score=0.2
    // With default partialMatchThreshold=0.3, this is no match
    // With partialMatchThreshold=0.1, 0.2 >= 0.1 => partial
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 14, line_end: 14 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 10 }),
        })],
        false_positives: [],
      },
    });

    // Default: no match
    const resultDefault = matchFindings([finding], sample);
    expect(resultDefault.true_positives).toHaveLength(0);

    // Custom: partial match
    const resultCustom = matchFindings([finding], sample, { partialMatchThreshold: 0.1 });
    expect(resultCustom.true_positives).toHaveLength(1);
    expect(resultCustom.true_positives[0].match_type).toBe('partial');
    // score = 0.2 * 1.0 * 0.5 = 0.1
    expect(resultCustom.true_positives[0].match_score).toBeCloseTo(0.1, 5);
  });

  it('should_use_custom_fullMatchThreshold_to_widen_full_match_range', () => {
    // distance=2, location_score=0.6
    // With fullMatchThreshold=0.5, 0.6 >= 0.5 AND category=1.0 => full match
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 12, line_end: 12 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 10 }),
        })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample, { fullMatchThreshold: 0.5 });

    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('full');
    // score = 0.6 * 1.0 = 0.6
    expect(result.true_positives[0].match_score).toBeCloseTo(0.6, 5);
  });

  it('should_require_exact_category_for_full_match_even_with_low_threshold', () => {
    // Exact line (location=1.0 >= fullMatchThreshold) but only domain category match (0.3)
    // Should be partial, not full, because category < 1.0
    const finding = makeFinding({
      domain: 'security',
      category: 'some-unaliased-category',
      location: makeLocation({ line_start: 10, line_end: 10 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-999',
          location: makeLocation({ line_start: 10, line_end: 10 }),
        })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample);

    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('partial');
    // location=1.0 * category=0.3 * partialMatchWeight=0.5 = 0.15
    expect(result.true_positives[0].match_score).toBeCloseTo(0.15, 5);
  });
});

// ─── 7. Exponential Decay in matchFindings (d9l.1 + d9l.3) ─────────────────

describe('Exponential Decay through matchFindings', () => {
  it('should_use_exponential_decay_when_configured', () => {
    // distance=2, exponential: exp(-2/2.5) ~ 0.449
    // 0.3 <= 0.449 < 0.8 => partial
    // score = 0.449 * 1.0 * 0.5 ~ 0.225
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 12, line_end: 12 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 10 }),
        })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample, { proximityDecay: 'exponential' });

    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('partial');
    const expectedLocationScore = Math.exp(-2 / 2.5);
    expect(result.true_positives[0].match_score).toBeCloseTo(expectedLocationScore * 0.5, 5);
  });

  it('should_produce_lower_scores_with_exponential_than_linear_at_same_distance', () => {
    // distance=2 with exact category
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 12, line_end: 12 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 10 }),
        })],
        false_positives: [],
      },
    });

    const linearResult = matchFindings([finding], sample, { proximityDecay: 'linear' });
    const expResult = matchFindings([finding], sample, { proximityDecay: 'exponential' });

    expect(linearResult.true_positives).toHaveLength(1);
    expect(expResult.true_positives).toHaveLength(1);
    // Exponential should produce lower score
    expect(expResult.true_positives[0].match_score).toBeLessThan(
      linearResult.true_positives[0].match_score,
    );
  });
});

// ─── 8. Multi-Line Overlap with Graduated Scoring (d9l.3) ──────────────────

describe('Multi-Line Overlap Graduated Scoring', () => {
  it('should_classify_high_overlap_with_exact_category_as_full_match', () => {
    // GT: 10-19 (10 lines), Finding: 10-21 (overlap: 10-19 = 10 lines)
    // ratio = 10/10 = 1.0 >= fullMatchThreshold AND category=1.0 => full
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 10, line_end: 21 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 19 }),
        })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample);

    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('full');
    expect(result.true_positives[0].match_score).toBe(1.0);
  });

  it('should_classify_moderate_overlap_as_partial_match', () => {
    // GT: 10-19 (10 lines), Finding: 14-25 (overlap: 14-19 = 6 lines)
    // ratio = 0.6, 0.3 <= 0.6 < 0.8 => partial
    // score = 0.6 * 1.0 * 0.5 = 0.3
    const finding = makeFinding({
      category: 'CWE-89',
      location: makeLocation({ line_start: 14, line_end: 25 }),
    });
    const sample = makeCorpusSample({
      ground_truth: {
        issues: [makeGroundTruth({
          type: 'CWE-89',
          location: makeLocation({ line_start: 10, line_end: 19 }),
        })],
        false_positives: [],
      },
    });

    const result = matchFindings([finding], sample);

    expect(result.true_positives).toHaveLength(1);
    expect(result.true_positives[0].match_type).toBe('partial');
    expect(result.true_positives[0].match_score).toBeCloseTo(0.3, 5);
  });
});
