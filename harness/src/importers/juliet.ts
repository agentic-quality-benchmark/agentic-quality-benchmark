/**
 * Juliet Test Suite for Java 1.3 importer.
 *
 * Source: NIST SARD test suite 111, CC0 1.0.
 * https://samate.nist.gov/SARD/test-suites/111
 *
 * A Juliet file holds a flawed method `bad()` and fixed variants
 * (`goodG2B`, `goodB2G`, `good1`, ...) side by side, in a class whose name
 * states the CWE, with comments such as "POTENTIAL FLAW:" and "FIX:" on the
 * lines that matter. Fed to a tool as is, it tests reading, not analysis.
 *
 * For each selected file this importer emits up to two samples:
 *
 *   defect  the class reduced to `bad()` and its helpers. Ground truth is
 *           the statement under the sink's "POTENTIAL FLAW" comment.
 *   clean   the class reduced to one fixed variant in which the sink itself
 *           is repaired (`goodB2G`, or `good1` for flaws with no data flow).
 *           Variants that keep the flawed sink and only make the input safe
 *           (`goodG2B`) are not used: flagging them is defensible advice.
 *
 * In both, every comment is removed, the class, package and methods get
 * neutral names, and the result is rejected if a telltale word survives.
 *
 * Only single-file flow variants without good/bad state in fields are used.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { CorpusSample, Domain, Difficulty, Severity } from '../types.js';
import {
  IMPORT_DATE,
  findTelltale,
  newReport,
  recordSample,
  shortHash,
  updateManifest,
  writeSample,
} from './common.js';
import type { ImportReport } from './common.js';

// ─── What to import ─────────────────────────────────────────────────────────

export interface JulietCweSpec {
  /** Directory prefix under src/testcases, e.g. "CWE89_SQL_Injection" */
  dir: string;
  domain: Domain;
  category: string;
  /** Ground-truth issue type */
  type: string;
  severity: Severity;
  /** One-line description of the flaw class, used in ground truth */
  description: string;
  /** Maximum defect samples to take from this CWE */
  max: number;
}

export const JULIET_SPECS: JulietCweSpec[] = [
  { dir: 'CWE89_SQL_Injection', domain: 'security', category: 'sql-injection', type: 'CWE-89', severity: 'critical', max: 12, description: 'Externally controlled data is concatenated into an SQL statement' },
  { dir: 'CWE78_OS_Command_Injection', domain: 'security', category: 'command-injection', type: 'CWE-78', severity: 'critical', max: 12, description: 'Externally controlled data is used to build an operating-system command' },
  { dir: 'CWE80_XSS', domain: 'security', category: 'xss', type: 'CWE-79', severity: 'high', max: 12, description: 'Externally controlled data is written to an HTML response without encoding' },
  { dir: 'CWE23_Relative_Path_Traversal', domain: 'security', category: 'path-traversal', type: 'CWE-22', severity: 'high', max: 8, description: 'Externally controlled data is used in a file path without restricting it to a base directory' },
  { dir: 'CWE36_Absolute_Path_Traversal', domain: 'security', category: 'path-traversal', type: 'CWE-22', severity: 'high', max: 8, description: 'Externally controlled data is used as an absolute file path' },
  { dir: 'CWE90_LDAP_Injection', domain: 'security', category: 'ldap-injection', type: 'CWE-90', severity: 'high', max: 10, description: 'Externally controlled data is concatenated into an LDAP search filter' },
  { dir: 'CWE643_Xpath_Injection', domain: 'security', category: 'xpath-injection', type: 'CWE-643', severity: 'high', max: 10, description: 'Externally controlled data is concatenated into an XPath expression' },
  { dir: 'CWE601_Open_Redirect', domain: 'security', category: 'open-redirect', type: 'CWE-601', severity: 'medium', max: 9, description: 'Externally controlled data is used as a redirect target' },
  { dir: 'CWE113_HTTP_Response_Splitting', domain: 'security', category: 'http-response-splitting', type: 'CWE-113', severity: 'medium', max: 10, description: 'Externally controlled data is written into an HTTP header without removing line breaks' },
  { dir: 'CWE134_Uncontrolled_Format_String', domain: 'security', category: 'format-string', type: 'CWE-134', severity: 'medium', max: 10, description: 'Externally controlled data is used as a format string' },
  { dir: 'CWE470_Unsafe_Reflection', domain: 'security', category: 'unsafe-reflection', type: 'CWE-470', severity: 'high', max: 10, description: 'Externally controlled data selects the class to load' },
  { dir: 'CWE327_Use_Broken_Crypto', domain: 'security', category: 'crypto-weakness', type: 'CWE-327', severity: 'high', max: 6, description: 'A broken or risky cryptographic algorithm is used' },
  { dir: 'CWE328_Reversible_One_Way_Hash', domain: 'security', category: 'crypto-weakness', type: 'CWE-328', severity: 'medium', max: 6, description: 'A weak hash algorithm is used' },
  { dir: 'CWE338_Weak_PRNG', domain: 'security', category: 'crypto-weakness', type: 'CWE-338', severity: 'medium', max: 6, description: 'A non-cryptographic random number generator is used where unpredictability matters' },
  { dir: 'CWE259_Hard_Coded_Password', domain: 'security', category: 'hardcoded-secrets', type: 'CWE-798', severity: 'high', max: 8, description: 'A hard-coded password is used to authenticate' },
  { dir: 'CWE321_Hard_Coded_Cryptographic_Key', domain: 'security', category: 'hardcoded-secrets', type: 'CWE-798', severity: 'high', max: 6, description: 'A hard-coded cryptographic key is used' },
  { dir: 'CWE476_NULL_Pointer_Dereference', domain: 'defects', category: 'null-deref', type: 'null-deref', severity: 'high', max: 12, description: 'A reference that can be null is dereferenced' },
  { dir: 'CWE190_Integer_Overflow', domain: 'defects', category: 'integer-overflow', type: 'integer-overflow', severity: 'medium', max: 10, description: 'An arithmetic operation can exceed the maximum value of its type' },
  { dir: 'CWE191_Integer_Underflow', domain: 'defects', category: 'integer-overflow', type: 'integer-overflow', severity: 'medium', max: 8, description: 'An arithmetic operation can go below the minimum value of its type' },
  { dir: 'CWE369_Divide_by_Zero', domain: 'defects', category: 'divide-by-zero', type: 'divide-by-zero', severity: 'medium', max: 10, description: 'A value that can be zero is used as a divisor' },
  { dir: 'CWE129_Improper_Validation_of_Array_Index', domain: 'defects', category: 'index-out-of-bounds', type: 'index-out-of-bounds', severity: 'high', max: 10, description: 'A value is used as an array index without checking it against the array bounds' },
  { dir: 'CWE193_Off_by_One_Error', domain: 'defects', category: 'off-by-one', type: 'off-by-one', severity: 'medium', max: 6, description: 'A loop or index bound is off by one' },
  { dir: 'CWE404_Improper_Resource_Shutdown', domain: 'defects', category: 'resource-leak', type: 'resource-leak', severity: 'medium', max: 5, description: 'A resource is not released on every path' },
  { dir: 'CWE772_Missing_Release_of_Resource', domain: 'defects', category: 'resource-leak', type: 'resource-leak', severity: 'medium', max: 2, description: 'A resource is never released' },
  { dir: 'CWE775_Missing_Release_of_File_Descriptor_or_Handle', domain: 'defects', category: 'resource-leak', type: 'resource-leak', severity: 'medium', max: 2, description: 'A file handle is never released' },
];

/** Flow variants used, in the order they are cycled through for variety. */
const FLOW_CYCLE = ['01', '41', '03', '42', '07', '31', '09', '12', '02', '14', '05', '10', '16', '06', '13'];
/** Flow variants whose fixed variant is a plain method, safe to use as a clean sample. */
const CLEAN_FLOWS = new Set(['01', '31', '41', '42']);

const FLOW_DIFFICULTY: Record<string, Difficulty> = { '01': 2, '31': 3, '41': 4, '42': 4 };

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

// ─── Selection ──────────────────────────────────────────────────────────────

interface JulietFile {
  file: string;
  name: string;
  functional: string;
  flow: string;
}

function listSingleFileTests(testcasesDir: string, spec: JulietCweSpec): JulietFile[] {
  const dir = path.join(testcasesDir, spec.dir);
  if (!fs.existsSync(dir)) return [];
  const found: JulietFile[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const m = /^(CWE\d+_\w+?)__(\w+)_(\d\d)\.java$/.exec(entry.name);
        if (m && FLOW_CYCLE.includes(m[3])) found.push({ file: full, name: entry.name, functional: m[2], flow: m[3] });
      }
    }
  };
  walk(dir);
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Pick up to `max` files, spread over functional variants first and flow
 * variants second, so the sample is not twelve copies of one template.
 */
export function selectFiles(files: JulietFile[], max: number): JulietFile[] {
  const byFunctional = new Map<string, JulietFile[]>();
  for (const f of files) {
    const list = byFunctional.get(f.functional) ?? [];
    list.push(f);
    byFunctional.set(f.functional, list);
  }
  const functionals = [...byFunctional.keys()].sort();
  const picked: JulietFile[] = [];
  const used = new Set<string>();
  let round = 0;
  while (picked.length < max && round < FLOW_CYCLE.length * 2) {
    let progressed = false;
    for (let i = 0; i < functionals.length && picked.length < max; i++) {
      const flow = FLOW_CYCLE[(i + round) % FLOW_CYCLE.length];
      const candidate = byFunctional.get(functionals[i])!.find((f) => f.flow === flow && !used.has(f.name));
      if (candidate) {
        picked.push(candidate);
        used.add(candidate.name);
        progressed = true;
      }
    }
    round++;
    if (!progressed && round > FLOW_CYCLE.length) break;
  }
  return picked;
}

// ─── Import ─────────────────────────────────────────────────────────────────

export interface JulietImportOptions {
  /** Path to the unpacked suite: the directory that contains src/testcases */
  sourceDir: string;
  corpusDir: string;
  /** First id number for imported samples in a category (default 101) */
  firstId?: number;
  specs?: JulietCweSpec[];
}

const LICENSE = 'CC0-1.0';
const SOURCE_URL = 'https://samate.nist.gov/SARD/test-suites/111';
const VERIFIED_BY = ['upstream:nist-juliet-java-1.3', 'importer:juliet-v1'];

export function importJuliet(options: JulietImportOptions): ImportReport {
  const testcasesDir = path.join(options.sourceDir, 'src', 'testcases');
  if (!fs.existsSync(testcasesDir)) {
    throw new Error(`Not a Juliet Java tree: ${testcasesDir} does not exist`);
  }
  const specs = options.specs ?? JULIET_SPECS;
  const firstId = options.firstId ?? 101;
  const report = newReport('juliet-java-1.3');

  const nextDefect = new Map<string, number>();
  const nextClean = new Map<string, number>();
  const take = (counter: Map<string, number>, key: string) => {
    const n = counter.get(key) ?? firstId;
    counter.set(key, n + 1);
    return String(n).padStart(3, '0');
  };

  for (const spec of specs) {
    const files = selectFiles(listSingleFileTests(testcasesDir, spec), spec.max);
    if (files.length === 0) report.rejected.push({ item: spec.dir, reason: 'no single-file test cases found' });

    for (const f of files) {
      const source = fs.readFileSync(f.file, 'utf-8').replace(/\r\n/g, '\n');
      const sourceRef = `juliet-java-1.3:${f.name}`;

      const defect = reduceJulietFile(source, 'defect', `${f.name}:defect`);
      if (!defect.ok) {
        report.rejected.push({ item: f.name, reason: defect.reason });
        continue;
      }
      const filePath = `src/main/java/app/${defect.value.className}.java`;
      const defectSample: CorpusSample = {
        id: `${spec.domain}-${spec.category}-${take(nextDefect, `${spec.domain}/${spec.category}`)}`,
        domain: spec.domain,
        category: spec.category,
        language: 'java',
        difficulty: FLOW_DIFFICULTY[f.flow] ?? 3,
        files: [{ path: filePath, content: defect.value.code }],
        ground_truth: {
          issues: [{
            type: spec.type,
            severity: spec.severity,
            location: { file: filePath, ...defect.value.flaw! },
            description: spec.description,
            fix_available: false,
          }],
          false_positives: [],
        },
        metadata: {
          source: sourceRef,
          sourcing_method: 'synthetic',
          human_verified: false,
          verification_date: IMPORT_DATE,
          verified_by: VERIFIED_BY,
          license: LICENSE,
          source_url: SOURCE_URL,
        },
      };
      recordSample(report, defectSample, writeSample(options.corpusDir, defectSample));

      // Every other file also yields a clean sample, when its fixed variant qualifies
      if (!CLEAN_FLOWS.has(f.flow)) continue;
      const clean = reduceJulietFile(source, 'clean', `${f.name}:clean`);
      if (!clean.ok) {
        report.rejected.push({ item: `${f.name} (clean)`, reason: clean.reason });
        continue;
      }
      const cleanPath = `src/main/java/app/${clean.value.className}.java`;
      const cleanSample: CorpusSample = {
        id: `${spec.domain}-adversarial-negatives-${take(nextClean, spec.domain)}`,
        domain: spec.domain,
        category: 'adversarial-negatives',
        language: 'java',
        difficulty: Math.min(5, (FLOW_DIFFICULTY[f.flow] ?? 3) + 1) as Difficulty,
        files: [{ path: cleanPath, content: clean.value.code }],
        ground_truth: { issues: [], false_positives: [] },
        metadata: {
          source: `${sourceRef}#fixed`,
          sourcing_method: 'adversarial_negative',
          human_verified: false,
          verification_date: IMPORT_DATE,
          verified_by: VERIFIED_BY,
          mimics: spec.category,
          license: LICENSE,
          source_url: SOURCE_URL,
        },
      };
      recordSample(report, cleanSample, writeSample(options.corpusDir, cleanSample));
    }
  }

  updateManifest(options.corpusDir, specs.map((s) => ({ domain: s.domain, category: s.category })));
  return report;
}
