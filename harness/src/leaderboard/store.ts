/**
 * AQB Leaderboard Storage
 *
 * Manages loading, saving, ranking, and updating the leaderboard.
 * Entries are ranked by a composite score:
 *   0.4*F1 + 0.3*SWR + 0.2*(1-fabrication_rate) + 0.1*precision
 */

import { readFileSync, writeFileSync } from 'node:fs';
import type { Scorecard } from '../types.js';
import { compareConditions } from '../conditions.js';
import type { RunConditions } from '../conditions.js';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface LeaderboardEntry {
  tool_name: string;
  tool_version: string;
  corpus_version: string;
  run_date: string;
  f1: number;
  precision: number;
  recall: number;
  fabrication_rate: number;
  severity_weighted_recall: number;
  sample_count: number;
  conditions?: RunConditions;
  rank?: number;
}

export interface Leaderboard {
  entries: LeaderboardEntry[];
  last_updated: string;
  corpus_version: string;
}

// ─── Composite Score ────────────────────────────────────────────────────────

/**
 * Compute the composite ranking score for a leaderboard entry.
 *
 * Formula: 0.4*F1 + 0.3*SWR + 0.2*(1 - fabrication_rate) + 0.1*precision
 */
export function compositeScore(entry: LeaderboardEntry): number {
  return (
    0.4 * entry.f1 +
    0.3 * entry.severity_weighted_recall +
    0.2 * (1 - entry.fabrication_rate) +
    0.1 * entry.precision
  );
}

// ─── Ranking ────────────────────────────────────────────────────────────────

/**
 * Rank entries by composite score (descending).
 * Ties are broken by severity_weighted_recall, then by f1.
 * Returns a new array with rank fields assigned (1-based).
 */
export function rankEntries(entries: LeaderboardEntry[]): LeaderboardEntry[] {
  if (entries.length === 0) return [];

  const sorted = [...entries].sort((a, b) => {
    const scoreA = compositeScore(a);
    const scoreB = compositeScore(b);
    if (scoreB !== scoreA) return scoreB - scoreA;

    // Tiebreaker 1: severity_weighted_recall
    if (b.severity_weighted_recall !== a.severity_weighted_recall) {
      return b.severity_weighted_recall - a.severity_weighted_recall;
    }

    // Tiebreaker 2: f1
    return b.f1 - a.f1;
  });

  return sorted.map((entry, index) => ({
    ...entry,
    rank: index + 1,
  }));
}

/** How an entry's run conditions compare with the top entry's. */
export function conditionsLabel(entry: LeaderboardEntry, top: LeaderboardEntry): string {
  if (entry === top) return entry.conditions ? 'reference' : 'not recorded';
  const { status } = compareConditions(top.conditions, entry.conditions);
  return status === 'unequal' ? 'UNEQUAL' : status;
}

/**
 * One warning per entry whose run was not, or cannot be shown to be, under the
 * same conditions as the top entry's. Ranks between them are not comparisons.
 */
export function conditionWarnings(entries: LeaderboardEntry[]): string[] {
  const [first, ...rest] = entries;
  return rest.flatMap((entry) => {
    const { status, differences, unverified } = compareConditions(first.conditions, entry.conditions);
    if (status === 'equal') return [];
    const what = status === 'unequal' ? 'unequal conditions' : 'conditions not verified';
    const why = [...differences.map((d) => d.split(':')[0]), ...unverified].join('; ');
    return [`Warning: ${entry.tool_name} vs ${first.tool_name}: ${what} (${why})`];
  });
}

// ─── Load / Save ────────────────────────────────────────────────────────────

/**
 * Load leaderboard from a JSON file on disk.
 * If the file does not exist or is invalid, returns an empty leaderboard.
 */
export function loadLeaderboard(path: string): Leaderboard {
  try {
    const raw = readFileSync(path, 'utf-8');
    const parsed = JSON.parse(raw) as Leaderboard;

    // Minimal validation
    if (!parsed.entries || !Array.isArray(parsed.entries)) {
      return createEmptyLeaderboard();
    }

    return {
      entries: parsed.entries,
      last_updated: parsed.last_updated ?? new Date().toISOString(),
      corpus_version: parsed.corpus_version ?? '',
    };
  } catch {
    return createEmptyLeaderboard();
  }
}

/**
 * Save leaderboard to a JSON file on disk.
 */
export function saveLeaderboard(path: string, leaderboard: Leaderboard): void {
  const json = JSON.stringify(leaderboard, null, 2);
  writeFileSync(path, json, 'utf-8');
}

// ─── Add Entry ──────────────────────────────────────────────────────────────

/**
 * Add a scorecard result to the leaderboard and re-rank.
 *
 * If an entry with the same tool_name + tool_version already exists,
 * it is replaced with the new data.
 */
export function addToLeaderboard(
  leaderboard: Leaderboard,
  scorecard: Scorecard,
): Leaderboard {
  const newEntry: LeaderboardEntry = {
    tool_name: scorecard.tool_name,
    tool_version: scorecard.tool_version,
    corpus_version: scorecard.corpus_version,
    run_date: scorecard.run_date,
    f1: scorecard.aggregate.f1,
    precision: scorecard.aggregate.precision,
    recall: scorecard.aggregate.recall,
    fabrication_rate: scorecard.aggregate.fabrication_rate,
    severity_weighted_recall: scorecard.aggregate.severity_weighted_recall,
    sample_count: scorecard.sample_count,
    conditions: scorecard.conditions,
  };

  // Remove existing entry for the same tool + version (dedup)
  const filtered = leaderboard.entries.filter(
    (e) =>
      !(e.tool_name === newEntry.tool_name && e.tool_version === newEntry.tool_version),
  );

  filtered.push(newEntry);

  const ranked = rankEntries(filtered);

  return {
    entries: ranked,
    last_updated: new Date().toISOString(),
    corpus_version: scorecard.corpus_version || leaderboard.corpus_version,
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function createEmptyLeaderboard(): Leaderboard {
  return {
    entries: [],
    last_updated: new Date().toISOString(),
    corpus_version: '',
  };
}
