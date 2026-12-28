/**
 * Rules of the advisories importer that do not touch the network or the
 * corpus: which weakness classes and files are taken, which changed lines
 * become ground truth, and the reviewed corrections applied on top.
 */

import fs from 'node:fs';

import type { Language } from '../types.js';

// ─── Which weakness classes are taken ───────────────────────────────────────

/**
 * CWE id → the corpus category it belongs to and the `type` its ground truth
 * carries. Narrower ids are filed under the id the category already uses, as
 * the Juliet importer does (CWE-36 → CWE-22). A CWE that is not here has no
 * category in corpus v0.1, and its advisories are rejected.
 */
export const CWE_CATEGORY: Readonly<Record<string, { category: string; type: string }>> = {
  'CWE-22': { category: 'path-traversal', type: 'CWE-22' },
  'CWE-23': { category: 'path-traversal', type: 'CWE-22' },
  'CWE-36': { category: 'path-traversal', type: 'CWE-22' },
  'CWE-77': { category: 'command-injection', type: 'CWE-78' },
  'CWE-78': { category: 'command-injection', type: 'CWE-78' },
  'CWE-79': { category: 'xss', type: 'CWE-79' },
  'CWE-80': { category: 'xss', type: 'CWE-79' },
  'CWE-89': { category: 'sql-injection', type: 'CWE-89' },
  'CWE-90': { category: 'ldap-injection', type: 'CWE-90' },
  'CWE-113': { category: 'http-response-splitting', type: 'CWE-113' },
  'CWE-134': { category: 'format-string', type: 'CWE-134' },
  'CWE-259': { category: 'hardcoded-secrets', type: 'CWE-798' },
  'CWE-321': { category: 'hardcoded-secrets', type: 'CWE-798' },
  'CWE-327': { category: 'crypto-weakness', type: 'CWE-327' },
  'CWE-328': { category: 'crypto-weakness', type: 'CWE-328' },
  'CWE-330': { category: 'crypto-weakness', type: 'CWE-330' },
  'CWE-338': { category: 'crypto-weakness', type: 'CWE-338' },
  'CWE-470': { category: 'unsafe-reflection', type: 'CWE-470' },
  'CWE-601': { category: 'open-redirect', type: 'CWE-601' },
  'CWE-643': { category: 'xpath-injection', type: 'CWE-643' },
  'CWE-798': { category: 'hardcoded-secrets', type: 'CWE-798' },
  'CWE-918': { category: 'ssrf', type: 'CWE-918' },
};

/**
 * The category of an advisory, or null. An advisory that names weaknesses of
 * two different categories is not taken: the importer cannot tell which of
 * them the changed lines are. Nor is one that also names a race or a memory
 * error: there the injection or traversal label is most likely a slip.
 */
const OTHER_FAMILY = new Set(['CWE-119', 'CWE-120', 'CWE-125', 'CWE-190', 'CWE-362', 'CWE-366', 'CWE-415', 'CWE-416', 'CWE-476', 'CWE-787']);
export function categoryOf(cwes: string[]): { category: string; type: string } | null {
  if (cwes.some((c) => OTHER_FAMILY.has(c))) return null;
  const mapped = cwes.map((c) => CWE_CATEGORY[c]).filter((m): m is { category: string; type: string } => Boolean(m));
  if (mapped.length === 0 || mapped.some((m) => m.category !== mapped[0].category)) return null;
  return mapped[0];
}

// ─── Which changed files count ──────────────────────────────────────────────

const LANGUAGE_BY_EXTENSION: Array<[RegExp, Language]> = [
  [/\.tsx?$/, 'typescript'],
  [/\.(js|jsx|mjs|cjs)$/, 'javascript'],
  [/\.py$/, 'python'],
  [/\.go$/, 'go'],
  [/\.java$/, 'java'],
  [/\.rs$/, 'rust'],
];

/** The language of a source file, or null when the importer does not take it. */
export function languageOf(p: string): Language | null {
  if (p.endsWith('.d.ts') || /\.min\.[cm]?js$/.test(p)) return null;
  for (const [pattern, language] of LANGUAGE_BY_EXTENSION) if (pattern.test(p)) return language;
  return null;
}

export const isTestPath = (p: string): boolean =>
  /(^|\/)(tests?|__tests__|__mocks__|testing|testdata|test-?data|e2e|specs?|fixtures?|examples?|benches|fuzz|stories|playground|integration-tests?)\//i.test(p) ||
  /\.(test|spec|stories|e2e|test-d)\.[cm]?[jt]sx?$/.test(p) ||
  /_test\.(go|py|rs)$/.test(p) ||
  /(^|\/)(test_[^/]*|conftest)\.py$/.test(p) ||
  /(Tests?|IT|TestCase)\.java$/.test(p) ||
  /(^|\/|_)tests?\.rs$/.test(p);

/** Files a fix may change alongside the source file without blurring where the weakness was. */
export const isIncidentalPath = (p: string): boolean =>
  /\.(md|mdx|markdown|txt|rst|adoc|lock|snap)$/i.test(p) ||
  /(^|\/)(CHANGELOG|CHANGES|NEWS|HISTORY|RELEASES|RELEASE_NOTES)(\.[a-z]+)?$/i.test(p) ||
  /(^|\/)(\.changeset|changelog\.d|changes|newsfragments|docs?)\//.test(p) ||
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|bun\.lockb?|go\.sum)$/.test(p);

// ─── Does the file name its own advisory? ───────────────────────────────────

const ANY_ADVISORY_ID = /CVE-\d{4}-\d{3,}|GHSA(-[0-9a-z]{4}){3}/i;
const NEAR_WORDS = /vulnerab|exploit|CVE-/i;

/**
 * What in a file would tell a reader that it is the subject of an advisory,
 * or null. An advisory id anywhere in the path or the text counts; the words
 * "vulnerab…", "exploit…" and "CVE-" count within `reach` lines of a hunk.
 */
export function findGiveaway(filePath: string, lines: string[], hunks: Array<{ line_start: number; line_end: number }>, reach = 10): string | null {
  const id = ANY_ADVISORY_ID.exec(filePath) ?? ANY_ADVISORY_ID.exec(lines.join('\n'));
  if (id) return id[0];
  for (const h of hunks) {
    const from = Math.max(1, h.line_start - reach);
    const to = Math.min(lines.length, h.line_end + reach);
    for (let n = from; n <= to; n++) {
      const word = NEAR_WORDS.exec(lines[n - 1]);
      if (word) return word[0];
    }
  }
  return null;
}

// ─── Which changed lines become ground truth ────────────────────────────────

/** One run of removed and added lines in a patch, with nothing unchanged in between. */
export interface Change {
  /** Index of the `@@` hunk the run belongs to, among the hunks of its file */
  hunk: number;
  /** Lines the run removes, with their pre-fix line numbers */
  removed: Array<{ line: number; text: string }>;
  added: string[];
  /** Pre-fix line the run starts at: its first removed line, or the line an insertion goes in front of */
  at: number;
}

/** The runs of changed lines of one file of a unified diff, in patch order. */
export function changesOf(patch: string, filePath: string): Change[] {
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  let i = lines.findIndex((l) => l.startsWith('+++ ') && l.slice(4).trim().replace(/^b\//, '') === filePath);
  const out: Change[] = [];
  if (i < 0) return out;
  let hunk = -1;
  let oldLine = 0;
  let open: Change | null = null;
  for (i++; i < lines.length && !lines[i].startsWith('diff --git') && !lines[i].startsWith('--- '); i++) {
    const l = lines[i];
    const header = /^@@ -(\d+)(?:,(\d+))? /.exec(l);
    if (header) {
      hunk++;
      // a hunk with no old lines names the line it follows
      oldLine = parseInt(header[1], 10) + (header[2] === '0' ? 1 : 0);
      open = null;
    } else if (hunk >= 0 && (l.startsWith('-') || l.startsWith('+'))) {
      if (!open) out.push((open = { hunk, removed: [], added: [], at: oldLine }));
      if (l.startsWith('-')) open.removed.push({ line: oldLine++, text: l.slice(1) });
      else open.added.push(l.slice(1));
    } else if (hunk >= 0 && !l.startsWith('\\')) {
      oldLine++;
      open = null;
    }
  }
  return out;
}

const IMPORT_LINE: Record<string, RegExp> = {
  python: /^\s*(import\s+[\w.]+|from\s+[\w.]+\s+import\s)/,
  typescript: /^\s*(import\s|(const|let|var)\s+[\w{}, ]+=\s*require\()/,
  javascript: /^\s*(import\s|(const|let|var)\s+[\w{}, ]+=\s*require\()/,
  go: /^\s*(import\s|(\w+\s+)?"[\w./-]+"\s*$)/,
  java: /^import\s/,
  rust: /^\s*(pub\s+)?use\s/,
};
const HASH_COMMENT = /^\s*#/;
const SLASH_COMMENT = /^\s*(\/\/|\/\*|\*\/|\*(\s|$))/;
/** A whole statement that only writes a log line */
const LOG_LINE = /^\s*(console\.(log|warn|error|debug|info)|(self\.|this\.)?_?log(ger)?\.\w+|logging\.\w+|logrus\.\w+|slog\.\w+|(tracing::|log::)?(trace|debug|info|warn|error)!)\(.*\)[;,]?\s*$/i;
/** One name of a list that runs over several lines, as in `import {` … `}` */
const LIST_MEMBER = /^\s*[\w$]+(\s+as\s+\w+)?,\s*$/;
const commentOf = (language: Language): RegExp => (language === 'python' ? HASH_COMMENT : SLASH_COMMENT);

/**
 * True when a run changes nothing but import statements (or single names
 * of a multi-line list), comments and log lines. Such a run comes with a
 * fix (the new check needs a module, a comment is brought up to date) but is
 * not where the weakness was.
 */
export function isIncidentalChange(language: Language, change: Pick<Change, 'removed' | 'added'>): boolean {
  const imports = IMPORT_LINE[language];
  const comment = commentOf(language);
  const changed = [...change.removed.map((r) => r.text), ...change.added].filter((l) => l.trim() !== '');
  return Boolean(imports) && changed.every((l) => imports.test(l) || LIST_MEMBER.test(l) || comment.test(l) || LOG_LINE.test(l));
}

/** A line that opens a definition or a declaration at module or class level, not a statement of a body. */
const DEFINITION = /^\s*(@|#\[|(export|public|private|protected|static|abstract|final|async|pub(\([a-z]+\))?|default)\s|(def|class|function|func|fn|impl|type|interface|enum|struct|trait|mod|var|package)\s|const\s+[A-Z][A-Z0-9_]*\b|[A-Z][A-Z0-9_]{2,}\s*[:=])/;
const NOT_A_STATEMENT = /^[\s{}()[\];,]*$/;

function depthOf(line: string, unit: number): number {
  const lead = /^[ \t]*/.exec(line)![0];
  return lead.includes('\t') ? lead.split('\t').length - 1 : Math.floor(lead.length / unit);
}

/** Width of one indentation step of a file that indents with spaces (1 for tabs). */
function indentUnit(fileLines: string[]): number {
  let unit = Infinity;
  for (const l of fileLines) {
    const lead = /^ +(?=\S)/.exec(l);
    if (lead && lead[0].length > 1) unit = Math.min(unit, lead[0].length);
  }
  return unit === Infinity ? 1 : unit;
}

export interface Label {
  line_start: number;
  line_end: number;
  /** Index of the `@@` hunk the label comes from; 0 for a label added by review */
  hunk: number;
  /** Other places a review accepted for this same weakness, as line ranges */
  also_at?: Array<[number, number]>;
}

/**
 * The ground truth of a fix, from its runs of changed lines.
 *
 *   - Runs that change only imports, comments, log lines or blank lines get
 *     no label.
 *   - A run that removes or replaces code is labelled with exactly the lines
 *     it removes, without comments, imports and blank lines at either end:
 *     they are what was wrong.
 *   - A run that only adds lines (or replaces only comments and imports) gets no label
 *     when the fix also replaces code somewhere: the additions are then the
 *     helpers and constants the replacement needs.
 *   - When the fix only adds lines, an addition inside a function body (a
 *     check put in front of something) is labelled with one line: the first
 *     statement after the place it was added, or the last one before it when
 *     it was added at the end of a block. Additions at module or class level
 *     (new helpers, constants, methods) get no label.
 */
export function labelChanges(language: Language, changes: Change[], fileLines: string[]): Label[] {
  const comment = commentOf(language);
  const filler = (l: string) => NOT_A_STATEMENT.test(l) || comment.test(l);
  const replaced: Label[] = [];
  const insertions: Array<{ at: number; added: string[]; hunk: number }> = [];
  for (const c of changes) {
    if (isIncidentalChange(language, c)) continue;
    const code = c.removed.filter((r) => r.text.trim() !== '' && !comment.test(r.text) && !IMPORT_LINE[language].test(r.text));
    if (code.length > 0) replaced.push({ line_start: code[0].line, line_end: code[code.length - 1].line, hunk: c.hunk });
    else insertions.push({ at: c.at + c.removed.length, added: c.added, hunk: c.hunk });
  }
  if (replaced.length > 0) return replaced;

  const unit = indentUnit(fileLines);
  const bodyDepth = language === 'java' ? 2 : 1;
  const inBody = (l: string) => depthOf(l, unit) >= bodyDepth && !DEFINITION.test(l);
  const labels: Label[] = [];
  for (const c of insertions) {
    if (!inBody(c.added.find((l) => l.trim() !== '') ?? '')) continue;
    // the first line after the insertion that is not blank or a comment
    let next = c.at;
    while (next <= fileLines.length && (fileLines[next - 1].trim() === '' || comment.test(fileLines[next - 1]))) next++;
    let line = next;
    if (next > fileLines.length || NOT_A_STATEMENT.test(fileLines[next - 1])) {
      // added at the end of a block: the statement before it
      line = c.at - 1;
      while (line >= 1 && filler(fileLines[line - 1])) line--;
    }
    if (line >= 1 && line <= fileLines.length && Math.abs(line - c.at) <= 5 && inBody(fileLines[line - 1])) {
      labels.push({ line_start: line, line_end: line, hunk: c.hunk });
    }
  }
  return labels;
}

// ─── Corrections from review ────────────────────────────────────────────────

type Range = [number, number];

/** What a review decided about one advisory. Ranges are pre-fix line numbers. */
export interface AdvisoryOverride {
  /** The sample id the advisory had when it was reviewed; kept, and never given to another advisory */
  id: string;
  /** Leave the advisory out */
  drop?: boolean;
  /** Labels the rules give that are not where the weakness is */
  drop_issues?: Range[];
  /** Labels the rules give in the wrong place, and where they belong */
  move?: Array<{ from: Range; to: Range }>;
  /** Further places in the file that hold the same weakness and that the fix left alone */
  add_issues?: Range[];
  /**
   * Other places where the same weakness as an existing label would rightly be reported (its
   * sink, or a second use of the unchecked value). `issue` is the label's range after `move`.
   */
  also_at?: Array<{ issue: Range; at: Range[] }>;
  reason: string;
  /** Who reviewed, and when */
  reviewed: string;
}

export function readOverrides(file: string | undefined): Record<string, AdvisoryOverride> {
  if (!file || !fs.existsSync(file)) return {};
  const entries = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, AdvisoryOverride>;
  for (const [ghsa, entry] of Object.entries(entries)) {
    if (!/^security-[a-z-]+-\d{3}$/.test(entry.id ?? '') || !entry.reason || !entry.reviewed) {
      throw new Error(`Override for ${ghsa} needs an id, a reason and a reviewer`);
    }
  }
  return entries;
}

/**
 * Apply a review's corrections to the labels the rules gave. A correction
 * names a label by its line range; when the rules no longer give that label
 * the correction is out of date, and that is an error, not a silent no-op.
 */
export function applyOverride(labels: Label[], entry: AdvisoryOverride, ghsa: string): Label[] {
  const out = labels.map((l) => ({ ...l }));
  const find = ([from, to]: Range): number => {
    const index = out.findIndex((l) => l.line_start === from && l.line_end === to);
    if (index < 0) throw new Error(`Override for ${ghsa} names a label at ${from}-${to} that the rules do not give`);
    return index;
  };
  for (const range of entry.drop_issues ?? []) out.splice(find(range), 1);
  for (const { from, to } of entry.move ?? []) {
    const label = out[find(from)];
    [label.line_start, label.line_end] = to;
  }
  for (const [line_start, line_end] of entry.add_issues ?? []) out.push({ line_start, line_end, hunk: 0 });
  for (const { issue, at } of entry.also_at ?? []) out[find(issue)].also_at = at.map(([a, b]) => [a, b]);
  return out.sort((a, b) => a.line_start - b.line_start);
}
