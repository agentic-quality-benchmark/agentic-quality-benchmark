/**
 * Juliet importer, text side: turning one Juliet Java file into a reduced
 * class with no comments, neutral names and one variant only.
 *
 * `juliet.ts` selects the files and writes the samples; this module does
 * not touch the file system.
 */

import { findTelltale, shortHash } from './common.js';

// ─── Java text handling ─────────────────────────────────────────────────────

const FLAW_MARK = '\u0001';

/**
 * Remove every comment from Java source. A block comment that begins with
 * "POTENTIAL FLAW" is replaced by FLAW_MARK so the flagged statement can be
 * located afterwards. String and char literals are left intact.
 */
export function stripJavaComments(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '"' || c === "'") {
      const quote = c;
      let j = i + 1;
      while (j < n && source[j] !== quote) {
        if (source[j] === '\\') j++;
        j++;
      }
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && next === '/') {
      while (i < n && source[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end;
      const body = source.slice(i + 2, stop).trim();
      if (/^(POTENTIAL )?FLAW\b/i.test(body)) out += FLAW_MARK;
      i = stop + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

export interface ClassMember {
  kind: 'method' | 'field';
  name: string;
  text: string;
}

/**
 * Split a class body (the text between the class braces, comments already
 * stripped) into top-level members. Returns null when the body holds
 * something this importer does not handle (nested class, initializer block).
 */
export function splitMembers(body: string): ClassMember[] | null {
  const members: ClassMember[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  const n = body.length;

  const push = (end: number): boolean => {
    const text = body.slice(start, end);
    start = end;
    if (text.trim() === '') return true;
    const head = text.split('{')[0];
    if (/\b(class|interface|enum)\b/.test(head)) return false;
    const isMethod = text.includes('{') && !head.includes('=');
    if (isMethod) {
      const m = /([A-Za-z_]\w*)\s*\([^)]*\)[^{]*$/.exec(head);
      if (!m) return false; // initializer block
      members.push({ kind: 'method', name: m[1], text });
    } else {
      const decl = head.split('=')[0].replace(/;\s*$/, '').trim();
      const m = /([A-Za-z_]\w*)\s*$/.exec(decl);
      if (!m) return false;
      members.push({ kind: 'field', name: m[1], text });
    }
    return true;
  };

  while (i < n) {
    const c = body[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && body[j] !== c) {
        if (body[j] === '\\') j++;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        // A field initialised with a brace block ends at the following ';'
        let j = i + 1;
        while (j < n && /[ \t]/.test(body[j])) j++;
        const end = body[j] === ';' ? j + 1 : i + 1;
        if (!push(end)) return null;
        i = end;
        continue;
      }
    } else if (c === ';' && depth === 0) {
      if (!push(i + 1)) return null;
    }
    i++;
  }
  return body.slice(start).trim() === '' ? members : null;
}

// ─── Transformation ─────────────────────────────────────────────────────────

export interface Reduced {
  code: string;
  /** 1-based line range of the flagged statement; undefined for a clean variant */
  flaw?: { line_start: number; line_end: number };
  className: string;
}

export type ReduceResult = { ok: true; value: Reduced } | { ok: false; reason: string };

const fail = (reason: string): ReduceResult => ({ ok: false, reason });

/**
 * Reduce a Juliet source file to one variant.
 *
 * @param source  file content
 * @param variant 'defect' keeps bad() and helpers; 'clean' keeps one sink-fixed variant
 * @param seed    stable text used to derive the neutral class name
 */
export function reduceJulietFile(source: string, variant: 'defect' | 'clean', seed: string): ReduceResult {
  const stripped = stripJavaComments(source);

  const classMatch = /public\s+class\s+(\w+)[^{]*\{/.exec(stripped);
  if (!classMatch) return fail('no public class');
  const bodyStart = classMatch.index + classMatch[0].length;
  const bodyEnd = stripped.lastIndexOf('}');
  if (bodyEnd <= bodyStart) return fail('class body not found');

  const preamble = stripped.slice(0, classMatch.index);
  const members = splitMembers(stripped.slice(bodyStart, bodyEnd));
  if (!members) return fail('class has members the importer does not handle');

  const methods = members.filter((m) => m.kind === 'method');
  const methodNames = new Set(methods.map((m) => m.name));

  let root: string;
  if (variant === 'defect') {
    if (!methodNames.has('bad')) return fail('no bad() method');
    root = 'bad';
  } else {
    const candidate = ['goodB2G', 'good1'].find((name) => methodNames.has(name));
    if (!candidate) return fail('no sink-fixed variant (goodB2G or good1)');
    root = candidate;
  }

  // The variant's own methods: the root and helpers named <root>Sink / <root>Source
  const keep = (name: string) => name === root || (name.startsWith(root) && /^(Sink|Source)/.test(name.slice(root.length)));
  const kept = members.filter((m) => m.kind === 'field' || keep(m.name));
  if (!kept.some((m) => m.kind === 'method')) return fail('nothing left after reduction');

  if (variant === 'clean' && root === 'goodB2G') {
    // goodB2G keeps the tainted source on purpose; only the sink is fixed.
    // A flaw mark inside a kept *Sink method would mean the sink is not fixed.
    if (kept.some((m) => /Sink$/.test(m.name) && m.text.includes(FLAW_MARK))) return fail('sink of the fixed variant is flagged');
  }
  if (variant === 'clean' && root === 'good1' && kept.some((m) => m.text.includes(FLAW_MARK))) {
    return fail('fixed variant still contains flagged code');
  }

  // Which flaw mark is the defect: the one in a *Sink helper, else the last one in the root method.
  let flawMember: string | undefined;
  if (variant === 'defect') {
    const sink = kept.find((m) => m.kind === 'method' && /Sink$/.test(m.name) && m.text.includes(FLAW_MARK));
    const rootMember = kept.find((m) => m.name === root);
    if (sink) flawMember = sink.name;
    else if (rootMember?.text.includes(FLAW_MARK)) flawMember = root;
    else {
      const any = kept.find((m) => m.text.includes(FLAW_MARK));
      if (!any) return fail('no flagged statement in bad()');
      flawMember = any.name;
    }
  }

  // Keep exactly one mark: the last one in the chosen member.
  const KEEP = '\u0002';
  const parts = kept.map((m) => {
    let text = m.text;
    if (m.name === flawMember && m.kind === 'method') {
      const last = text.lastIndexOf(FLAW_MARK);
      text = text.slice(0, last) + KEEP + text.slice(last + 1);
    }
    return text.split(FLAW_MARK).join('');
  });

  // Neutral names
  const className = `Module${(parseInt(shortHash(seed, 6), 16) % 9000) + 1000}`;
  let body = parts.join('');
  const renames = methods
    .map((m) => m.name)
    .filter(keep)
    .sort((a, b) => b.length - a.length);
  for (const name of renames) {
    body = body.replace(new RegExp(`\\b${name}\\b`, 'g'), `run${name.slice(root.length)}`);
  }

  let header = preamble
    .replace(/package\s+[\w.]+\s*;/, 'package app;')
    .replace(/^\s*import\s+[\w.]*AbstractTestCase\w*\s*;\s*\n/gm, '')
    .replace(/\btestcasesupport\b/g, 'support');
  header = header.replace(/^\s*\n+/, '');

  // String literals that point into the suite's own tree name the test case
  body = body.replace(/"[^"\n]*(testcases|CWE\d+)[^"\n]*"/g, '"/var/app/data/records.xml"');

  let text = `${header}public class ${className}\n{${body}\n}\n`;
  text = text.replace(new RegExp(`\\b${classMatch[1]}\\b`, 'g'), className);

  // Tidy: trailing spaces, runs of blank lines
  const lines: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (line === '' && lines[lines.length - 1] === '') continue;
    lines.push(line);
  }
  // A blank line directly after an opening brace reads oddly once comments are gone
  const tidy: string[] = [];
  for (const line of lines) {
    if (line === '' && /\{\s*$/.test(tidy[tidy.length - 1] ?? '')) continue;
    // ... and so does one directly before a closing brace
    if (/^\s*\}\s*$/.test(line) && tidy[tidy.length - 1] === '') tidy.pop();
    tidy.push(line);
  }

  // Resolve the flaw mark to a line range and remove it
  let flaw: Reduced['flaw'];
  const out: string[] = [];
  let pending = false;
  for (const line of tidy) {
    if (line.includes(KEEP)) {
      const rest = line.replace(KEEP, '').replace(/\s+$/, '');
      if (rest.trim() === '') {
        pending = true;
        continue;
      }
      out.push(rest);
      flaw = { line_start: out.length, line_end: out.length };
      continue;
    }
    out.push(line);
    if (pending && line.trim() !== '') {
      flaw = { line_start: out.length, line_end: out.length };
      pending = false;
    }
  }
  if (flaw) {
    // Extend to the end of the statement, a few lines at most
    let end = flaw.line_start;
    while (end < out.length && end - flaw.line_start < 3 && !/[;{]\s*$/.test(out[end - 1])) end++;
    flaw.line_end = end;
  }
  if (variant === 'defect' && !flaw) return fail('flagged statement not located');

  const code = out.join('\n').replace(/\n+$/, '\n');
  const telltale = findTelltale(code);
  if (telltale) return fail(`telltale word survives: "${telltale}"`);

  return { ok: true, value: { code, flaw, className } };
}
