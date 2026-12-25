/**
 * AQB Leaderboard Module
 *
 * Public API for leaderboard storage, ranking, and formatting.
 */

export {
  loadLeaderboard,
  saveLeaderboard,
  addToLeaderboard,
  rankEntries,
  compositeScore,
  coverageLabel,
  coverageWarnings,
} from './store.js';

export type {
  LeaderboardEntry,
  Leaderboard,
  EntryCoverage,
} from './store.js';

export {
  formatLeaderboardTable,
  formatLeaderboardMarkdown,
  formatLeaderboardJSON,
} from './formatter.js';
