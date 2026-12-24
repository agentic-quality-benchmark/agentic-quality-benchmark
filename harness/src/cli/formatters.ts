/**
 * CLI Output Formatters
 *
 * Provides table, JSON, and Markdown output formatting for
 * AQB metrics and domain breakdowns.
 */

import type { AQBMetrics, DomainMetrics, Domain } from '../types.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Pad a string to a fixed width, right-aligned for numbers. */
function padRight(str: string, width: number): string {
  return str + ' '.repeat(Math.max(0, width - str.length));
}

/** Format a number to fixed decimal places. */
function fmt(n: number, decimals = 2): string {
  if (!Number.isFinite(n)) return 'N/A';
  return n.toFixed(decimals);
}

// ─── Table Formatter ────────────────────────────────────────────────────────

/**
 * Format metrics and optional per-domain breakdown as an ASCII table.
 *
 * Produces box-drawing output like:
 * ```
 * +---------------+-----------+--------+-------+------------------+
 * | Domain        | Precision | Recall | F1    | Fabrication Rate |
 * +---------------+-----------+--------+-------+------------------+
 * | security      | 0.95      | 0.88   | 0.91  | 0.02             |
 * +---------------+-----------+--------+-------+------------------+
 * | AGGREGATE     | 0.89      | 0.82   | 0.85  | 0.01             |
 * +---------------+-----------+--------+-------+------------------+
 * ```
 */
export function formatTable(
  metrics: AQBMetrics,
  domainMetrics?: Partial<Record<Domain, DomainMetrics>>,
): string {
  const colWidths = {
    domain: 24,
    precision: 11,
    recall: 8,
    f1: 7,
    fabrication: 18,
  };

  const totalWidth =
    colWidths.domain +
    colWidths.precision +
    colWidths.recall +
    colWidths.f1 +
    colWidths.fabrication +
    6; // 5 separators + end pipe

  const sep = '+' + '-'.repeat(colWidths.domain + 2) +
    '+' + '-'.repeat(colWidths.precision + 2) +
    '+' + '-'.repeat(colWidths.recall + 2) +
    '+' + '-'.repeat(colWidths.f1 + 2) +
    '+' + '-'.repeat(colWidths.fabrication + 2) + '+';

  const lines: string[] = [];

  // Header
  lines.push(sep);
  lines.push(
    '| ' + padRight('Domain', colWidths.domain) +
    ' | ' + padRight('Precision', colWidths.precision) +
    ' | ' + padRight('Recall', colWidths.recall) +
    ' | ' + padRight('F1', colWidths.f1) +
    ' | ' + padRight('Fabrication Rate', colWidths.fabrication) + ' |',
  );
  lines.push(sep);

  // Domain rows
  if (domainMetrics) {
    const domains = Object.keys(domainMetrics).sort() as Domain[];
    for (const domain of domains) {
      const dm = domainMetrics[domain];
      if (!dm) continue;
      lines.push(
        '| ' + padRight(domain, colWidths.domain) +
        ' | ' + padRight(fmt(dm.precision), colWidths.precision) +
        ' | ' + padRight(fmt(dm.recall), colWidths.recall) +
        ' | ' + padRight(fmt(dm.f1), colWidths.f1) +
        ' | ' + padRight('--', colWidths.fabrication) + ' |',
      );
    }
    lines.push(sep);
  }

  // Aggregate row
  lines.push(
    '| ' + padRight('AGGREGATE', colWidths.domain) +
    ' | ' + padRight(fmt(metrics.precision), colWidths.precision) +
    ' | ' + padRight(fmt(metrics.recall), colWidths.recall) +
    ' | ' + padRight(fmt(metrics.f1), colWidths.f1) +
    ' | ' + padRight(fmt(metrics.fabrication_rate), colWidths.fabrication) + ' |',
  );
  lines.push(sep);

  return lines.join('\n');
}

// ─── JSON Formatter ─────────────────────────────────────────────────────────

/**
 * Format data as pretty-printed JSON.
 */
export function formatJSON(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

// ─── Markdown Formatter ─────────────────────────────────────────────────────

/**
 * Format metrics and optional per-domain breakdown as a Markdown table.
 */
export function formatMarkdown(
  metrics: AQBMetrics,
  domainMetrics?: Partial<Record<Domain, DomainMetrics>>,
): string {
  const lines: string[] = [];

  lines.push('## AQB Evaluation Results');
  lines.push('');
  lines.push('| Domain | Precision | Recall | F1 | Fabrication Rate |');
  lines.push('|--------|-----------|--------|----|------------------|');

  if (domainMetrics) {
    const domains = Object.keys(domainMetrics).sort() as Domain[];
    for (const domain of domains) {
      const dm = domainMetrics[domain];
      if (!dm) continue;
      lines.push(
        `| ${domain} | ${fmt(dm.precision)} | ${fmt(dm.recall)} | ${fmt(dm.f1)} | -- |`,
      );
    }
  }

  lines.push(
    `| **AGGREGATE** | **${fmt(metrics.precision)}** | **${fmt(metrics.recall)}** | **${fmt(metrics.f1)}** | **${fmt(metrics.fabrication_rate)}** |`,
  );

  lines.push('');
  lines.push('### Additional Metrics');
  lines.push('');
  lines.push(`- **Severity-Weighted Recall**: ${fmt(metrics.severity_weighted_recall)}`);
  lines.push(`- **False Positive Rate**: ${fmt(metrics.false_positive_rate)}`);
  lines.push(`- **Total Latency**: ${fmt(metrics.total_latency_ms, 0)}ms`);
  lines.push(`- **Mean Time to Detect**: ${fmt(metrics.mean_time_to_detect_ms, 0)}ms`);

  if (Number.isFinite(metrics.findings_per_dollar)) {
    lines.push(`- **Findings per Dollar**: ${fmt(metrics.findings_per_dollar)}`);
  }

  return lines.join('\n');
}
