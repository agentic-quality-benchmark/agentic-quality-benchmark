/**
 * Tests for harness/src/leaderboard/ — storage, ranking, formatters.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  loadLeaderboard, saveLeaderboard, addToLeaderboard, rankEntries, compositeScore,
} from '../src/leaderboard/store.js';
import {
  formatLeaderboardTable, formatLeaderboardMarkdown, formatLeaderboardJSON,
} from '../src/leaderboard/formatter.js';
import type { LeaderboardEntry, Leaderboard } from '../src/leaderboard/store.js';
import type { Scorecard, AQBMetrics, Difficulty, Domain, Language, DomainMetrics } from '../src/types.js';

// ─── Factories ──────────────────────────────────────────────────────────────

function makeEntry(o: Partial<LeaderboardEntry> = {}): LeaderboardEntry {
  return {
    tool_name: 'tool-a', tool_version: '1.0.0', corpus_version: 'v0.1',
    run_date: '2026-03-01T00:00:00.000Z', f1: 0.90, precision: 0.92,
    recall: 0.88, fabrication_rate: 0.02, severity_weighted_recall: 0.85,
    sample_count: 100, ...o,
  };
}

function makeMetrics(o: Partial<AQBMetrics> = {}): AQBMetrics {
  return {
    precision: 0.92, recall: 0.88, f1: 0.90, false_positive_rate: 0.05,
    fabrication_rate: 0.02, severity_weighted_recall: 0.85,
    mean_time_to_detect_ms: 50, total_latency_ms: 5000,
    token_cost_usd: 1.0, findings_per_dollar: 20, ...o,
  };
}

function makeScorecard(o: Partial<Scorecard> = {}): Scorecard {
  return {
    tool_name: 'tool-a', tool_version: '1.0.0', corpus_version: 'v0.1',
    run_date: '2026-03-01T00:00:00.000Z', aggregate: makeMetrics(),
    by_domain: {} as Record<Domain, DomainMetrics>,
    by_difficulty: { 1: { recall: 1 }, 2: { recall: 0.9 }, 3: { recall: 0.8 }, 4: { recall: 0.6 }, 5: { recall: 0.4 } } as Record<Difficulty, { recall: number }>,
    by_language: {} as Record<Language, { precision: number; recall: number; f1: number }>,
    sample_count: 100, evaluation_duration_ms: 5000, ...o,
  };
}

function makeLb(o: Partial<Leaderboard> = {}): Leaderboard {
  return { entries: [], last_updated: '2026-03-01T00:00:00.000Z', corpus_version: 'v0.1', ...o };
}

// ─── Temp Dir ───────────────────────────────────────────────────────────────

let tmpDir: string;
beforeEach(() => { tmpDir = mkdtempSync(join(tmpdir(), 'aqb-lb-')); });
afterEach(() => { if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true }); });

// ─── Load / Save ────────────────────────────────────────────────────────────

describe('loadLeaderboard', () => {
  it('should load a valid leaderboard from file', () => {
    const p = join(tmpDir, 'lb.json');
    writeFileSync(p, JSON.stringify({ entries: [makeEntry({ rank: 1 })], last_updated: '2026-03-01T00:00:00.000Z', corpus_version: 'v0.1' }));
    const lb = loadLeaderboard(p);
    expect(lb.entries).toHaveLength(1);
    expect(lb.entries[0].tool_name).toBe('tool-a');
    expect(lb.corpus_version).toBe('v0.1');
  });

  it('should return empty leaderboard for non-existent file', () => {
    const lb = loadLeaderboard(join(tmpDir, 'nope.json'));
    expect(lb.entries).toHaveLength(0);
    expect(lb.corpus_version).toBe('');
  });

  it('should return empty leaderboard for invalid JSON', () => {
    const p = join(tmpDir, 'bad.json');
    writeFileSync(p, 'not json {{{');
    expect(loadLeaderboard(p).entries).toHaveLength(0);
  });

  it('should return empty leaderboard when entries field is missing', () => {
    const p = join(tmpDir, 'no-entries.json');
    writeFileSync(p, JSON.stringify({ corpus_version: 'v0.1' }));
    expect(loadLeaderboard(p).entries).toHaveLength(0);
  });
});

describe('saveLeaderboard', () => {
  it('should save and read back leaderboard from file', () => {
    const p = join(tmpDir, 'save.json');
    saveLeaderboard(p, makeLb({ entries: [makeEntry({ rank: 1 })] }));
    expect(existsSync(p)).toBe(true);
    const parsed = JSON.parse(readFileSync(p, 'utf-8'));
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].tool_name).toBe('tool-a');
  });

  it('should round-trip through load', () => {
    const p = join(tmpDir, 'rt.json');
    const lb = makeLb({ entries: rankEntries([makeEntry({ tool_name: 'alpha', f1: 0.95 }), makeEntry({ tool_name: 'beta', f1: 0.80 })]) });
    saveLeaderboard(p, lb);
    const loaded = loadLeaderboard(p);
    expect(loaded.entries).toHaveLength(2);
    expect(loaded.entries[0].tool_name).toBe('alpha');
    expect(loaded.entries[1].tool_name).toBe('beta');
  });
});

// ─── Composite Score ────────────────────────────────────────────────────────

describe('compositeScore', () => {
  it('should compute 0.4*F1 + 0.3*SWR + 0.2*(1-fab) + 0.1*precision', () => {
    // 0.4*0.90 + 0.3*0.85 + 0.2*(1-0.02) + 0.1*0.92 = 0.903
    expect(compositeScore(makeEntry())).toBeCloseTo(0.903, 3);
  });

  it('should return 1.0 for a perfect entry', () => {
    expect(compositeScore(makeEntry({ f1: 1, severity_weighted_recall: 1, fabrication_rate: 0, precision: 1 }))).toBeCloseTo(1.0, 5);
  });

  it('should return 0.2 for zero-metrics entry (only 1-fab term)', () => {
    expect(compositeScore(makeEntry({ f1: 0, severity_weighted_recall: 0, fabrication_rate: 0, precision: 0 }))).toBeCloseTo(0.2, 5);
  });
});

// ─── Ranking ────────────────────────────────────────────────────────────────

describe('rankEntries', () => {
  it('should rank entries by composite score descending', () => {
    const ranked = rankEntries([
      makeEntry({ tool_name: 'low', f1: 0.50, severity_weighted_recall: 0.50 }),
      makeEntry({ tool_name: 'high', f1: 0.95, severity_weighted_recall: 0.92 }),
      makeEntry({ tool_name: 'mid', f1: 0.75, severity_weighted_recall: 0.70 }),
    ]);
    expect(ranked[0].tool_name).toBe('high');
    expect(ranked[0].rank).toBe(1);
    expect(ranked[1].tool_name).toBe('mid');
    expect(ranked[1].rank).toBe(2);
    expect(ranked[2].tool_name).toBe('low');
    expect(ranked[2].rank).toBe(3);
  });

  it('should rank higher F1 first when all else equal', () => {
    const ranked = rankEntries([
      makeEntry({ tool_name: 'b', f1: 0.80, precision: 0.80, severity_weighted_recall: 0.80, fabrication_rate: 0.02 }),
      makeEntry({ tool_name: 'a', f1: 0.90, precision: 0.80, severity_weighted_recall: 0.80, fabrication_rate: 0.02 }),
    ]);
    expect(ranked[0].tool_name).toBe('a');
    expect(ranked[0].rank).toBe(1);
  });

  it('should rank lower fabrication rate higher when other metrics equal', () => {
    const ranked = rankEntries([
      makeEntry({ tool_name: 'high-fab', f1: 0.90, precision: 0.90, severity_weighted_recall: 0.85, fabrication_rate: 0.10 }),
      makeEntry({ tool_name: 'low-fab', f1: 0.90, precision: 0.90, severity_weighted_recall: 0.85, fabrication_rate: 0.01 }),
    ]);
    expect(ranked[0].tool_name).toBe('low-fab');
  });

  it('should break ties by SWR when composite scores are equal', () => {
    // A: 0.4*0.9 + 0.3*0.8 + 0.2*(1-0.1) + 0.1*0.8 = 0.86
    // B: 0.4*0.9 + 0.3*0.9 + 0.2*(1-0.2) + 0.1*0.7 = 0.86
    const a = makeEntry({ tool_name: 'a', f1: 0.9, severity_weighted_recall: 0.8, fabrication_rate: 0.1, precision: 0.8 });
    const b = makeEntry({ tool_name: 'b', f1: 0.9, severity_weighted_recall: 0.9, fabrication_rate: 0.2, precision: 0.7 });
    expect(compositeScore(a)).toBeCloseTo(compositeScore(b), 10);
    const ranked = rankEntries([a, b]);
    expect(ranked[0].tool_name).toBe('b'); // higher SWR wins tie
  });

  it('should return empty array for empty input', () => {
    expect(rankEntries([])).toHaveLength(0);
  });

  it('should handle a single entry', () => {
    const ranked = rankEntries([makeEntry()]);
    expect(ranked).toHaveLength(1);
    expect(ranked[0].rank).toBe(1);
  });
});

// ─── addToLeaderboard ───────────────────────────────────────────────────────

describe('addToLeaderboard', () => {
  it('should add a scorecard to an empty leaderboard', () => {
    const updated = addToLeaderboard(makeLb(), makeScorecard());
    expect(updated.entries).toHaveLength(1);
    expect(updated.entries[0].tool_name).toBe('tool-a');
    expect(updated.entries[0].rank).toBe(1);
  });

  it('should add multiple tools and rank them', () => {
    let lb = makeLb();
    lb = addToLeaderboard(lb, makeScorecard({ tool_name: 'tool-a', aggregate: makeMetrics({ f1: 0.90 }) }));
    lb = addToLeaderboard(lb, makeScorecard({ tool_name: 'tool-b', aggregate: makeMetrics({ f1: 0.80 }) }));
    expect(lb.entries).toHaveLength(2);
    expect(lb.entries[0].tool_name).toBe('tool-a');
    expect(lb.entries[0].rank).toBe(1);
  });

  it('should replace existing entry with same tool_name + tool_version', () => {
    let lb = addToLeaderboard(makeLb(), makeScorecard({ aggregate: makeMetrics({ f1: 0.80 }) }));
    expect(lb.entries[0].f1).toBe(0.80);
    lb = addToLeaderboard(lb, makeScorecard({ aggregate: makeMetrics({ f1: 0.95 }) }));
    expect(lb.entries).toHaveLength(1);
    expect(lb.entries[0].f1).toBe(0.95);
  });

  it('should not replace entry with different version', () => {
    let lb = addToLeaderboard(makeLb(), makeScorecard({ tool_version: '1.0.0' }));
    lb = addToLeaderboard(lb, makeScorecard({ tool_version: '2.0.0' }));
    expect(lb.entries).toHaveLength(2);
  });

  it('should update corpus_version from scorecard', () => {
    const updated = addToLeaderboard(makeLb({ corpus_version: 'v0.1' }), makeScorecard({ corpus_version: 'v0.2' }));
    expect(updated.corpus_version).toBe('v0.2');
  });

  it('should set last_updated to current time', () => {
    const before = Date.now();
    const updated = addToLeaderboard(makeLb(), makeScorecard());
    expect(new Date(updated.last_updated).getTime()).toBeGreaterThanOrEqual(before - 1000);
  });
});

// ─── Table Formatter ────────────────────────────────────────────────────────

describe('formatLeaderboardTable', () => {
  it('should produce a valid ASCII table with box-drawing chars and data', () => {
    const lb = makeLb({ entries: rankEntries([
      makeEntry({ tool_name: 'tool-a', tool_version: '2.0.0', f1: 0.93 }),
      makeEntry({ tool_name: 'tool-b', tool_version: '1.5.0', f1: 0.86 }),
    ]) });
    const table = formatLeaderboardTable(lb);
    for (const ch of ['┌', '┐', '├', '┤', '└', '┘', '│']) expect(table).toContain(ch);
    for (const h of ['Rank', 'Tool', 'Version', 'Precision', 'Recall', 'F1', 'Fabrication Rate']) expect(table).toContain(h);
    expect(table).toContain('tool-a');
    expect(table).toContain('tool-b');
  });

  it('should handle empty leaderboard gracefully', () => {
    expect(formatLeaderboardTable(makeLb())).toBe('No entries in leaderboard.');
  });

  it('should have consistent row widths', () => {
    const lb = makeLb({ entries: rankEntries([
      makeEntry({ tool_name: 'short' }),
      makeEntry({ tool_name: 'a-very-long-tool-name', tool_version: '10.20.30' }),
    ]) });
    const lines = formatLeaderboardTable(lb).split('\n');
    expect(new Set(lines.map(l => l.length)).size).toBe(1);
  });
});

// ─── Markdown Formatter ─────────────────────────────────────────────────────

describe('formatLeaderboardMarkdown', () => {
  it('should produce valid markdown with header and table', () => {
    const md = formatLeaderboardMarkdown(makeLb({ corpus_version: 'v0.1', entries: rankEntries([makeEntry()]) }));
    expect(md).toContain('# AQB Leaderboard');
    expect(md).toContain('**Corpus Version**: v0.1');
    expect(md).toContain('| Rank |');
    expect(md).toContain('|------|');
    expect(md).toContain('tool-a');
  });

  it('should handle empty leaderboard gracefully', () => {
    const md = formatLeaderboardMarkdown(makeLb());
    expect(md).toContain('No entries in leaderboard.');
    expect(md).not.toContain('| Rank |');
  });

  it('should include SWR and sample count columns', () => {
    const md = formatLeaderboardMarkdown(makeLb({ entries: rankEntries([makeEntry({ severity_weighted_recall: 0.85, sample_count: 200 })]) }));
    expect(md).toContain('SWR');
    expect(md).toContain('Samples');
    expect(md).toContain('200');
  });
});

// ─── JSON Formatter ─────────────────────────────────────────────────────────

describe('formatLeaderboardJSON', () => {
  it('should produce valid parseable JSON', () => {
    const parsed = JSON.parse(formatLeaderboardJSON(makeLb({ entries: rankEntries([makeEntry()]) })));
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].tool_name).toBe('tool-a');
  });

  it('should use 2-space indentation', () => {
    expect(formatLeaderboardJSON(makeLb({ entries: [makeEntry()] }))).toContain('  "entries"');
  });

  it('should produce valid JSON for empty leaderboard', () => {
    expect(() => JSON.parse(formatLeaderboardJSON(makeLb()))).not.toThrow();
  });

  it('should round-trip through parse/stringify', () => {
    const lb = makeLb({ entries: rankEntries([makeEntry({ tool_name: 'alpha', f1: 0.95 }), makeEntry({ tool_name: 'beta', f1: 0.80 })]) });
    const parsed = JSON.parse(formatLeaderboardJSON(lb)) as Leaderboard;
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0].tool_name).toBe('alpha');
    expect(parsed.entries[0].rank).toBe(1);
  });
});

// ─── Integration ────────────────────────────────────────────────────────────

describe('leaderboard integration', () => {
  it('should support full save -> load -> add -> save -> load workflow', () => {
    const p = join(tmpDir, 'int.json');
    saveLeaderboard(p, makeLb());
    let lb = loadLeaderboard(p);
    expect(lb.entries).toHaveLength(0);

    lb = addToLeaderboard(lb, makeScorecard({ tool_name: 'tool-a', aggregate: makeMetrics({ f1: 0.90 }) }));
    saveLeaderboard(p, lb);
    lb = loadLeaderboard(p);
    lb = addToLeaderboard(lb, makeScorecard({ tool_name: 'tool-b', tool_version: '2.0.0', aggregate: makeMetrics({ f1: 0.95 }) }));
    saveLeaderboard(p, lb);

    const final = loadLeaderboard(p);
    expect(final.entries).toHaveLength(2);
    expect(final.entries[0].tool_name).toBe('tool-b');
    expect(final.entries[0].rank).toBe(1);
    expect(final.entries[1].tool_name).toBe('tool-a');
    expect(final.entries[1].rank).toBe(2);
  });
});
