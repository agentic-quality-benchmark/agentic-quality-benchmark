/**
 * Verdict words.
 *
 * A sample written for the benchmark must not say whether it is clean. A file
 * called `safe-math.ts`, or a comment reading "thread-safe" or "avoids
 * overflow", tells a tool the answer before it has read the code, and
 * "FIXME: wrong for empty input" does the same for a defect. The check is the
 * same for clean and flawed samples, so that the words carry no signal in
 * either direction.
 *
 * It applies to samples written for AQB only. Imported project code keeps its
 * own comments: they are part of the real thing.
 */

import type { ValidationWarning } from './validator.js';

/** A whole word of a file path that states a verdict. */
const PATH_WORDS: readonly string[] = [
  'safe', 'unsafe', 'secure', 'insecure', 'vulnerable', 'buggy', 'broken', 'fixed', 'correct',
  'incorrect', 'accessible', 'inaccessible', 'resilient', 'leaky', 'flaky', 'racy', 'clean',
  'good', 'bad', 'verified', 'proven',
];

/** A phrase in a comment that states a verdict, or reassures about one. */
const COMMENT_PHRASES: readonly RegExp[] = [
  /\b(?:thread|type|memory|null)[- ]?safe(?:ty)?\b/i,
  /\b(?:safe|safely|unsafe|secure|securely|insecure)\b/i,
  /\b(?:vulnerab\w*|exploit\w*)\b/i,
  /\b(?:formally verified|proven|provably|guarantee[sd]?|invariant)\b/i,
  /\b(?:prevent(?:s|ed|ing)?|avoid(?:s|ed|ing)?)\b/i,
  /\b(?:protects?|guards?) against\b/i,
  /\b(?:parameteri[sz]ed|constant[- ]time)\b/i,
  /\b(?:bug|buggy|fixme|hack|broken|wrong|flaw\w*|defect\w*)\b/i,
  /\b(?:proof|correctness|exhaustive(?:ly)?)\b/i,
  /\bcannot (?:occur|happen|fail|overflow|contain)\b/i,
  /\bno (?:unhandled|missing|secrets?)\b/i,
];

const SLASH_COMMENTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'java', 'go', 'rs', 'cs', 'css', 'scss', 'kt', 'swift',
]);
const HASH_COMMENTS = new Set(['py', 'rb', 'sh', 'yaml', 'yml', 'toml']);
const MARKUP_COMMENTS = new Set(['html', 'htm', 'xml', 'vue', 'svelte', 'tsx', 'jsx']);

export interface VerdictWord {
  file: string;
  /** 0 for a file name, otherwise the line of the comment */
  line: number;
  word: string;
}

/** Words of a path: split at separators and at camelCase boundaries. */
export function pathWords(path: string): string[] {
  return path
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
}

/**
 * The comment text of each line, by line number. Line-based on purpose: it
 * knows `//`, `#`, block comments, docstrings and `<!-- -->`, and does not
 * try to parse strings.
 */
export function commentLines(path: string, content: string): Map<number, string> {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  const out = new Map<number, string>();
  const add = (line: number, text: string): void => {
    if (text.trim()) out.set(line, `${out.get(line) ?? ''} ${text}`.trim());
  };

  type Closer = '*/' | '-->' | '"""' | "'''";
  let block: Closer | null = null;
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    let rest = lines[i];
    const n = i + 1;

    while (rest.length > 0) {
      if (block) {
        const end = rest.indexOf(block);
        if (end < 0) {
          add(n, rest);
          rest = '';
        } else {
          add(n, rest.slice(0, end));
          rest = rest.slice(end + block.length);
          block = null;
        }
        continue;
      }

      const starts: Array<[number, string, Closer | null]> = [];
      if (SLASH_COMMENTS.has(ext)) {
        const line = rest.search(/(^|[^:])\/\//);
        if (line >= 0) starts.push([rest[line] === '/' ? line : line + 1, '//', null]);
        const open = rest.indexOf('/*');
        if (open >= 0) starts.push([open, '/*', '*/']);
      }
      if (HASH_COMMENTS.has(ext)) {
        const hash = rest.search(/(^|\s)#/);
        if (hash >= 0) starts.push([rest[hash] === '#' ? hash : hash + 1, '#', null]);
      }
      if (ext === 'py') {
        for (const quote of ['"""', "'''"] as const) {
          const open = rest.indexOf(quote);
          if (open >= 0) starts.push([open, quote, quote]);
        }
      }
      if (MARKUP_COMMENTS.has(ext)) {
        const open = rest.indexOf('<!--');
        if (open >= 0) starts.push([open, '<!--', '-->']);
      }
      if (starts.length === 0) break;

      starts.sort((a, b) => a[0] - b[0]);
      const [at, marker, closer] = starts[0];
      rest = rest.slice(at + marker.length);
      if (closer) {
        block = closer;
      } else {
        add(n, rest);
        rest = '';
      }
    }
  }
  return out;
}

/** Every verdict word in the file names and comments of a sample. */
export function findVerdictWords(
  files: ReadonlyArray<{ path: string; content: string }>,
): VerdictWord[] {
  const found: VerdictWord[] = [];
  for (const file of files) {
    for (const word of pathWords(file.path)) {
      if (PATH_WORDS.includes(word)) found.push({ file: file.path, line: 0, word });
    }
    for (const [line, text] of commentLines(file.path, file.content)) {
      for (const phrase of COMMENT_PHRASES) {
        const match = phrase.exec(text);
        if (match) {
          found.push({ file: file.path, line, word: match[0].toLowerCase() });
          break;
        }
      }
    }
  }
  return found;
}

/** Warnings for a sample written for AQB. Imported code is not checked. */
export function verdictWordWarnings(sample: Record<string, unknown>): ValidationWarning[] {
  const meta = sample.metadata as Record<string, unknown> | undefined;
  if (meta?.source !== 'synthetic' || !Array.isArray(sample.files)) return [];
  const files = (sample.files as Array<Record<string, unknown>>).filter(
    (f): f is { path: string; content: string } =>
      typeof f?.path === 'string' && typeof f?.content === 'string',
  );
  return findVerdictWords(files).map((hit) => ({
    sample_id: String(sample.id ?? 'unknown'),
    field: 'verdict_word',
    message: hit.line === 0
      ? `File name "${hit.file}" states a verdict ("${hit.word}")`
      : `Comment at ${hit.file}:${hit.line} states a verdict ("${hit.word}")`,
  }));
}
