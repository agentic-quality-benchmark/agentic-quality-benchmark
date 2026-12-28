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
 *
 * The text transformation itself is in `juliet-reduce.ts`.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { CorpusSample, Domain, Difficulty, Severity } from '../types.js';
import {
  IMPORT_DATE,
  newReport,
  recordSample,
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

export { stripJavaComments, splitMembers, reduceJulietFile } from './juliet-reduce.js';
export type { ClassMember, Reduced, ReduceResult } from './juliet-reduce.js';
import { reduceJulietFile } from './juliet-reduce.js';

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
