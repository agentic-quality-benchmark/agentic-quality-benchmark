import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { stripJavaComments, splitMembers, reduceJulietFile, importJuliet } from '../src/importers/juliet.js';
import { parsePatch, importBugsInPy, BUGSINPY_PROJECTS, BUGSINPY_EXCLUDED } from '../src/importers/bugsinpy.js';
import { findTelltale } from '../src/importers/common.js';
import { validateCorpus } from '../src/corpus/validator.js';
import { loadCorpusFromDirectory } from '../src/corpus/loader.js';

// ─── Fixtures ───────────────────────────────────────────────────────────────

/** A file in the Juliet layout, written for this test. */
const JULIET_41 = `/* TEMPLATE GENERATED TESTCASE FILE
Filename: CWE476_NULL_Pointer_Dereference__String_41.java
*/
/*
* @description
* CWE: 476 Null Pointer Dereference
* */

package testcases.CWE476_NULL_Pointer_Dereference;

import testcasesupport.*;

public class CWE476_NULL_Pointer_Dereference__String_41 extends AbstractTestCase
{
    private void badSink(String data ) throws Throwable
    {

        /* POTENTIAL FLAW: null dereference will occur if data is null */
        IO.writeLine("" + data.length());

    }

    public void bad() throws Throwable
    {
        String data;

        /* POTENTIAL FLAW: data is null */
        data = null;

        badSink(data  );
    }

    public void good() throws Throwable
    {
        goodG2B();
        goodB2G();
    }

    private void goodG2BSink(String data ) throws Throwable
    {
        /* POTENTIAL FLAW: null dereference will occur if data is null */
        IO.writeLine("" + data.length());
    }

    /* goodG2B() - use goodsource and badsink */
    private void goodG2B() throws Throwable
    {
        String data;
        /* FIX: hardcode data to non-null */
        data = "This is not null";
        goodG2BSink(data  );
    }

    private void goodB2GSink(String data ) throws Throwable
    {
        /* FIX: validate that data is non-null */
        if (data != null)
        {
            IO.writeLine("" + data.length()); // safe: "bad" is only a word here
        }
        else
        {
            IO.writeLine("data is null");
        }
    }

    /* goodB2G() - use badsource and goodsink */
    private void goodB2G() throws Throwable
    {
        String data;
        /* POTENTIAL FLAW: data is null */
        data = null;
        goodB2GSink(data  );
    }

    public static void main(String[] args) throws ClassNotFoundException,
           InstantiationException, IllegalAccessException
    {
        mainFromParent(args);
    }
}
`;

const PATCH = `diff --git a/pkg/rules/fix_it.py b/pkg/rules/fix_it.py
index 75fcc7c..2720cda 100644
--- a/pkg/rules/fix_it.py
+++ b/pkg/rules/fix_it.py
@@ -2,5 +2,5 @@ import re

 def pick(command):
-    found = re.findall(r'unknown "([a-z]+)"', command.output)[0]
+    found = re.findall(r'unknown "([^"]+)"', command.output)[0]
     return found

@@ -9,3 +9,4 @@ def other(x):
     y = x
+    y = y or 0
     return y
diff --git a/tests/rules/test_fix_it.py b/tests/rules/test_fix_it.py
--- a/tests/rules/test_fix_it.py
+++ b/tests/rules/test_fix_it.py
@@ -1,2 +1,3 @@
 def test_it():
+    assert True
     pass
`;

const BUGGY_FILE = [
  'import re',
  '',
  'def pick(command):',
  '    found = re.findall(r\'unknown "([a-z]+)"\', command.output)[0]',
  '    return found',
  '',
  '',
  'def other(x):',
  '    y = x',
  '    return y',
  '',
].join('\n');

// ─── Juliet ─────────────────────────────────────────────────────────────────

describe('stripJavaComments', () => {
  it('removes comments but not comment-looking text inside strings', () => {
    const out = stripJavaComments('String s = "http://x/*y*/"; // note\nint a = 1; /* gone */ int b = 2;');
    expect(out).toContain('"http://x/*y*/"');
    expect(out).not.toMatch(/note|gone/);
    expect(out).toContain('int b = 2;');
  });
});

describe('splitMembers', () => {
  it('splits fields and methods, including a brace-initialised field', () => {
    const members = splitMembers('\n  private boolean on = true;\n  private int[] xs = {1, 2};\n  void a() { if (on) { b(); } }\n  int b() { return 1; }\n');
    expect(members?.map((m) => `${m.kind}:${m.name}`)).toEqual(['field:on', 'field:xs', 'method:a', 'method:b']);
  });

  it('refuses a nested class', () => {
    expect(splitMembers('\n  static class Inner { void x() {} }\n')).toBeNull();
  });
});

describe('reduceJulietFile', () => {
  it('defect: keeps only the flawed variant and points at the sink statement', () => {
    const r = reduceJulietFile(JULIET_41, 'defect', 'seed');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const lines = r.value.code.split('\n');
    expect(lines[r.value.flaw!.line_start - 1].trim()).toBe('IO.writeLine("" + data.length());');
    expect(r.value.code).toContain('private void runSink(String data ) throws Throwable');
    expect(r.value.code).toContain('public void run() throws Throwable');
    expect(r.value.code).toContain('data = null;');
    // nothing of the fixed variants, the entry points or the comments
    expect(r.value.code).not.toMatch(/!= null|This is not null|main\(|\/\*|\/\//);
  });

  it('clean: keeps only the variant whose sink is fixed', () => {
    const r = reduceJulietFile(JULIET_41, 'clean', 'seed');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.flaw).toBeUndefined();
    expect(r.value.code).toContain('if (data != null)');
    expect(r.value.code).toContain('data = null;');
    expect(r.value.code).not.toContain('This is not null');
  });

  it('leaves no word that names the answer', () => {
    for (const variant of ['defect', 'clean'] as const) {
      const r = reduceJulietFile(JULIET_41, variant, 'seed');
      expect(r.ok && findTelltale(r.value.code)).toBeNull();
      expect(r.ok && r.value.code).not.toMatch(/CWE|Juliet|testcase|AbstractTestCase|NULL_Pointer/i);
    }
  });

  it('gives the defect and the clean variant the same shape of names', () => {
    const d = reduceJulietFile(JULIET_41, 'defect', 'a');
    const c = reduceJulietFile(JULIET_41, 'clean', 'b');
    expect(d.ok && d.value.className).toMatch(/^Module\d{4}$/);
    expect(c.ok && c.value.className).toMatch(/^Module\d{4}$/);
  });

  it('rejects a file whose code still names the answer', () => {
    const leaky = JULIET_41.replace('IO.writeLine("" + data.length());', 'IO.writeLine("the flaw is here" + data.length());');
    const r = reduceJulietFile(leaky, 'defect', 'seed');
    expect(r).toEqual({ ok: false, reason: 'telltale word survives: "flaw"' });
  });

  it('rejects a clean variant when only the input, not the sink, is fixed', () => {
    const onlyG2B = JULIET_41.replace(/private void goodB2GSink[\s\S]*?goodB2GSink\(data {2}\);\n {4}\}\n/, '');
    expect(reduceJulietFile(onlyG2B, 'clean', 'seed')).toEqual({ ok: false, reason: 'no sink-fixed variant (goodB2G or good1)' });
  });
});

// ─── BugsInPy ───────────────────────────────────────────────────────────────

describe('parsePatch', () => {
  it('gives each hunk its line range in the pre-fix file', () => {
    const files = parsePatch(PATCH);
    expect(files.map((f) => f.path)).toEqual(['pkg/rules/fix_it.py', 'tests/rules/test_fix_it.py']);
    const [replace, insert] = files[0].hunks;
    expect(replace).toMatchObject({ line_start: 4, line_end: 4 });
    expect(replace.removed).toEqual([{ line: 4, text: '    found = re.findall(r\'unknown "([a-z]+)"\', command.output)[0]' }]);
    // a pure insertion is located by the lines around it
    expect(insert).toMatchObject({ line_start: 9, line_end: 10, removed: [] });
  });
});

describe('importers write a valid corpus', () => {
  let tmp: string;
  let corpus: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-import-'));
    corpus = path.join(tmp, 'corpus');
    fs.mkdirSync(corpus);
    fs.writeFileSync(path.join(corpus, 'manifest.json'), JSON.stringify({
      domains: {
        defects: { categories: ['null-deref'], current_samples: 0 },
        security: { categories: [], current_samples: 0 },
      },
      total_current_samples: 0,
    }, null, 2));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('Juliet: one defect and one clean sample, valid, and a second run changes nothing', () => {
    const dir = path.join(tmp, 'juliet', 'src', 'testcases', 'CWE476_NULL_Pointer_Dereference');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'CWE476_NULL_Pointer_Dereference__String_41.java'), JULIET_41);

    const options = { sourceDir: path.join(tmp, 'juliet'), corpusDir: corpus };
    const first = importJuliet(options);
    expect(first.written).toBe(2);
    expect(first.by_category['defects/null-deref']).toEqual({ defect: 1, clean: 1 });

    const samples = loadCorpusFromDirectory(corpus);
    expect(samples.map((s) => s.id).sort()).toEqual(['defects-adversarial-negatives-101', 'defects-null-deref-101']);
    const defect = samples.find((s) => s.id === 'defects-null-deref-101')!;
    expect(defect.metadata).toMatchObject({ license: 'CC0-1.0', human_verified: false, sourcing_method: 'synthetic' });
    expect(defect.ground_truth.issues[0].type).toBe('null-deref');
    const clean = samples.find((s) => s.id === 'defects-adversarial-negatives-101')!;
    expect(clean.metadata).toMatchObject({ sourcing_method: 'adversarial_negative', mimics: 'null-deref' });
    expect(clean.ground_truth.issues).toEqual([]);

    const manifest = JSON.parse(fs.readFileSync(path.join(corpus, 'manifest.json'), 'utf-8'));
    expect(manifest.total_current_samples).toBe(2);
    expect(manifest.domains.defects.categories).toContain('null-deref');
    expect(validateCorpus(samples, manifest).errors.filter((e) => e.field !== 'adversarial_negative_ratio')).toEqual([]);

    const second = importJuliet(options);
    expect(second.written).toBe(0);
    expect(second.unchanged).toBe(2);
  });

  function bugsInPyCheckout(project: string, patch: string): string {
    const bug = path.join(tmp, 'bip', 'projects', project, 'bugs', '1');
    fs.mkdirSync(bug, { recursive: true });
    fs.writeFileSync(path.join(bug, 'bug.info'),
      'python_version="3.7.0"\r\nbuggy_commit_id="2ced7a7f33ae0bec3ffc7a43ce95330bdf6cfcb9"\r\nfixed_commit_id ="444908c"\r\n');
    fs.writeFileSync(path.join(bug, 'bug_patch.txt'), patch);
    return path.join(tmp, 'bip');
  }

  it('BugsInPy: one sample per bug with ground truth at the patched lines', async () => {
    const urls: string[] = [];
    const report = await importBugsInPy({
      sourceDir: bugsInPyCheckout('thefuck', PATCH),
      corpusDir: corpus,
      cacheDir: path.join(tmp, 'cache'),
      fetchText: async (url) => { urls.push(url); return BUGGY_FILE; },
    });

    expect(urls).toEqual(['https://raw.githubusercontent.com/nvbn/thefuck/2ced7a7f33ae0bec3ffc7a43ce95330bdf6cfcb9/pkg/rules/fix_it.py']);
    expect(report.written).toBe(1);
    const [sample] = loadCorpusFromDirectory(corpus);
    expect(sample.id).toBe('defects-logic-error-101');
    expect(sample.language).toBe('python');
    expect(sample.files).toEqual([{ path: 'pkg/rules/fix_it.py', content: BUGGY_FILE }]);
    expect(sample.ground_truth.issues.map((i) => [i.location.line_start, i.location.line_end])).toEqual([[4, 4], [9, 10]]);
    expect(sample.metadata).toMatchObject({
      sourcing_method: 'historical_bugfix',
      license: 'MIT',
      human_verified: false,
      source_url: 'https://github.com/nvbn/thefuck/commit/444908c',
    });
  });

  it('BugsInPy: rejects a bug when the patch does not match the fetched file', async () => {
    const report = await importBugsInPy({
      sourceDir: bugsInPyCheckout('thefuck', PATCH),
      corpusDir: corpus,
      cacheDir: path.join(tmp, 'cache'),
      fetchText: async () => BUGGY_FILE.replace('[a-z]+', '[A-Z]+'),
    });
    expect(report.written).toBe(0);
    expect(report.rejected.filter((r) => r.item.includes('/'))).toEqual([
      { item: 'thefuck/1', reason: 'patch does not apply at the recorded lines of the fetched file' },
    ]);
  });

  it('BugsInPy: leaves out projects without a permissive licence', () => {
    for (const excluded of Object.keys(BUGSINPY_EXCLUDED)) expect(BUGSINPY_PROJECTS[excluded]).toBeUndefined();
    for (const { license } of Object.values(BUGSINPY_PROJECTS)) {
      expect(['MIT', 'BSD-3-Clause', 'Apache-2.0', 'Unlicense']).toContain(license);
    }
  });
});
