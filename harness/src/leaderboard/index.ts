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
} from './store.js';

export type {
  LeaderboardEntry,
  Leaderboard,
} from './store.js';

export {
  formatLeaderboardTable,
  formatLeaderboardMarkdown,
  formatLeaderboardJSON,
} from './formatter.js';
