# Corpus v0.1: where the samples come from

Every sample records its origin in `metadata.source`. There are three origins.

| Origin | Samples | Languages | Licence of the code | Labels come from |
|---|---|---|---|---|
| Written for AQB | 168 | TypeScript, Python, Java, Go, other | CC BY 4.0 | the sample's author |
| NIST Juliet Test Suite for Java 1.3 | 256 | Java | CC0 1.0 | NIST, by construction of each test case |
| BugsInPy | 74 | Python | the upstream project's licence, in `metadata.license` | the fixing commit of each bug |

The counts are those of the committed corpus; `manifest.json` holds the per-domain numbers.

## Imported samples can be rebuilt

The importers are in `harness/src/importers/`. They are deterministic: running one again over the
same source rewrites nothing.

```bash
cd harness
npm run aqb -- import-juliet   --source <unpacked Juliet Java 1.3> --corpus ../corpus/v0.1
npm run aqb -- import-bugsinpy --source <BugsInPy checkout>        --corpus ../corpus/v0.1
```

- Juliet: <https://samate.nist.gov/SARD/test-suites/111>. The archive used had SHA-256
  `d985f4177c2bcd7b03455a05c1c8f2e755f55c9eb250accd052f05f877347e60`.
- BugsInPy: <https://github.com/soarsmu/BugsInPy>. Code is fetched from each project's own
  repository at the bug's pre-fix commit.

## Juliet

A Juliet file holds a flawed method and its fixed variants in one class whose name states the CWE,
with comments marking the flaw and the fix. The importer reduces each file to one variant, removes
all comments, gives the class, package and methods neutral names, and drops the sample if a word
naming the answer is still present.

- **Defect samples** keep the flawed variant. Ground truth is the statement Juliet flags at the
  sink.
- **Clean samples** keep a variant in which the sink itself is repaired. Variants that leave the
  flawed sink in place and only make the input safe are not used as clean code, because a reviewer
  who flags them is giving defensible advice. This is why several injection categories have no
  clean samples from Juliet.
- Up to 12 test cases per CWE, spread across Juliet's functional variants and 15 of its
  single-file flow variants. Juliet has tens of thousands of near-identical cases; taking more
  would add volume, not information.

## BugsInPy

One sample per bug: the single source file the fix touched, as it was before the fix. Ground truth
is the line range each hunk of the fix changed. The importer checks that the lines the patch
removes are at those line numbers in the fetched file and drops the bug otherwise.

A bug is used only if its fix touches exactly one existing non-test source file of at most 500
lines, in at most three hunks of at most 15 lines each. Most pandas bugs fail the size limit. At
most 12 bugs are taken per project.

No clean samples are made from the fixed files. A file with one bug fixed is not known to be free
of others.

Projects under the GPL (ansible) or without a single SPDX licence reported by GitHub (matplotlib,
tqdm) are left out.

## What these samples do not tell you

- **Juliet and BugsInPy are public and old.** Language models have very likely seen both, and may
  have seen the fixes. A good score on these samples is weaker evidence than the same score on
  code a model cannot have seen. The held-out set this benchmark plans does not exist yet.
- **No sample has been reviewed by a person.** `metadata.human_verified` is `false` on all 498.
  On imported samples `verified_by` names the upstream dataset and the importer. On the 168
  samples written for AQB, `verified_by` and `verification_date` hold placeholder role names
  (`aqb-team`, `domain-reviewer` and similar) and dates; no review took place, so their labels
  are unchecked. The schema requires both fields, which is why they are still there.
- **Juliet code is synthetic.** It is small, regular and written to exhibit one flaw. BugsInPy is
  the only part of the corpus that is real project code.
- **A BugsInPy location is where the fix was made**, which is usually but not always where a
  reviewer would point.
