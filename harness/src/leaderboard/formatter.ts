/**
 * AQB Leaderboard Formatters
 *
 * Provides table, markdown, and JSON output for leaderboard data.
 */

import { conditionWarnings, conditionsLabel, coverageLabel, coverageWarnings } from './store.js';
import type { Leaderboard, LeaderboardEntry } from './store.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Pad a string to a given width, right-aligned for numbers. */
function padRight(value: string, width: number): string {
  return value.padEnd(width);
}

/** Format a number to a fixed-decimal string (e.g. 0.93). */
function fmtNum(n: number, decimals = 2): string {
  if (!isFinite(n)) return 'N/A';
  return n.toFixed(decimals);
}

// ─── Table Formatter ────────────────────────────────────────────────────────

/**
 * Format leaderboard as an ASCII box-drawing table.
 *
 * ```
 * ┌──────┬───────────┬─────────┬───────────┬────────┬───────┬──────────────────┐
 * │ Rank │ Tool      │ Version │ Precision │ Recall │ F1    │ Fabrication Rate │
 * ├──────┼───────────┼─────────┼───────────┼────────┼───────┼──────────────────┤
 * │ 1    │ tool-a    │ 2.0.0   │ 0.95      │ 0.92   │ 0.93  │ 0.01             │
 * └──────┴───────────┴─────────┴───────────┴────────┴───────┴──────────────────┘
 * ```
 */
export function formatLeaderboardTable(leaderboard: Leaderboard): string {
  const entries = leaderboard.entries;

  if (entries.length === 0) {
    return 'No entries in leaderboard.';
  }

  // Column definitions: header + value extractor
  const columns: { header: string; extract: (e: LeaderboardEntry) => string }[] = [
    { header: 'Rank', extract: (e) => String(e.rank ?? '-') },
    { header: 'Tool', extract: (e) => e.tool_name },
    { header: 'Version', extract: (e) => e.tool_version },
    { header: 'Precision', extract: (e) => fmtNum(e.precision) },
    { header: 'Recall', extract: (e) => fmtNum(e.recall) },
    { header: 'F1', extract: (e) => fmtNum(e.f1) },
    { header: 'Fabrication Rate', extract: (e) => fmtNum(e.fabrication_rate) },
  ];
  // Ranks between runs under different conditions are not comparisons
  if (entries.some((e) => e.conditions)) {
    columns.push({ header: 'Conditions', extract: (e) => conditionsLabel(e, entries[0]) });
  }
  // A rank from a run that lost or skipped samples is not a full-corpus rank
  columns.push({ header: 'Coverage', extract: coverageLabel });

  // Compute column widths (max of header and all values)
  const widths = columns.map((col) => {
    const headerLen = col.header.length;
    const maxValueLen = entries.reduce(
      (max, entry) => Math.max(max, col.extract(entry).length),
      0,
    );
    return Math.max(headerLen, maxValueLen);
  });

  // Build row strings
  const topBorder =
    '┌' + widths.map((w) => '─'.repeat(w + 2)).join('┬') + '┐';
  const headerRow =
    '│' +
    columns.map((col, i) => ' ' + padRight(col.header, widths[i]) + ' ').join('│') +
    '│';
  const separator =
    '├' + widths.map((w) => '─'.repeat(w + 2)).join('┼') + '┤';
  const dataRows = entries.map(
    (entry) =>
      '│' +
      columns
        .map((col, i) => ' ' + padRight(col.extract(entry), widths[i]) + ' ')
        .join('│') +
      '│',
  );
  const bottomBorder =
    '└' + widths.map((w) => '─'.repeat(w + 2)).join('┴') + '┘';

  return [topBorder, headerRow, separator, ...dataRows, bottomBorder].join('\n');
}

// ─── Markdown Formatter ─────────────────────────────────────────────────────

/**
 * Format leaderboard as a GitHub-flavored markdown table.
 */
export function formatLeaderboardMarkdown(leaderboard: Leaderboard): string {
  const lines: string[] = [];

  lines.push(`# AQB Leaderboard`);
  lines.push('');
  lines.push(`- **Corpus Version**: ${leaderboard.corpus_version || 'N/A'}`);
  lines.push(`- **Last Updated**: ${leaderboard.last_updated}`);
  lines.push(`- **Entries**: ${leaderboard.entries.length}`);
  lines.push('');

  if (leaderboard.entries.length === 0) {
    lines.push('No entries in leaderboard.');
    return lines.join('\n');
  }

  lines.push(
    '| Rank | Tool | Version | Precision | Recall | F1 | SWR | Fabrication Rate | Samples | Coverage |',
  );
  lines.push(
    '|------|------|---------|-----------|--------|----|-----|------------------|---------|----------|',
  );

  for (const entry of leaderboard.entries) {
    lines.push(
      `| ${entry.rank ?? '-'} | ${entry.tool_name} | ${entry.tool_version} | ${fmtNum(entry.precision)} | ${fmtNum(entry.recall)} | ${fmtNum(entry.f1)} | ${fmtNum(entry.severity_weighted_recall)} | ${fmtNum(entry.fabrication_rate)} | ${entry.sample_count} | ${coverageLabel(entry)} |`,
    );
  }

  lines.push('');
  lines.push(...conditionWarnings(leaderboard.entries).map((w) => `> ${w}`));
  lines.push(...coverageWarnings(leaderboard.entries).map((w) => `> ${w}`));
  return lines.join('\n');
}

// ─── JSON Formatter ─────────────────────────────────────────────────────────

/**
 * Format leaderboard as pretty-printed JSON.
 */
export function formatLeaderboardJSON(leaderboard: Leaderboard): string {
  return JSON.stringify(leaderboard, null, 2);
}
