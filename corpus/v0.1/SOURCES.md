# Corpus v0.1: where the samples come from

Every sample records its origin in `metadata.source`. There are five origins.

| Origin | Samples | Languages | Licence of the code | Labels come from |
|---|---|---|---|---|
| Written for AQB | 168 | TypeScript, Python, Java, Go, other | CC BY 4.0 | the sample's author |
| NIST Juliet Test Suite for Java 1.3 | 256 | Java | CC0 1.0 | NIST, by construction of each test case |
| BugsInPy | 74 | Python | the upstream project's licence, in `metadata.license` | the fixing commit of each bug |
| SWE-rebench V2 | 296 | Rust 106, TypeScript 190 | the upstream project's licence, in `metadata.license` | the fixing pull request of each bug |
| SWE-bench-Live MultiLang | 13 | Rust 3, TypeScript 10 | the upstream project's licence, in `metadata.license` | the fixing pull request of each bug |

The counts are those of the committed corpus; `manifest.json` holds the per-domain numbers.

## Imported samples can be rebuilt

The importers are in `harness/src/importers/`. They are deterministic: running one again over the
same source rewrites nothing.

```bash
cd harness
npm run aqb -- import-juliet   --source <unpacked Juliet Java 1.3> --corpus ../corpus/v0.1
npm run aqb -- import-bugsinpy --source <BugsInPy checkout>        --corpus ../corpus/v0.1
npm run aqb -- import-swe-tasks --source <task snapshot>           --corpus ../corpus/v0.1
```

The task snapshot for `import-swe-tasks` is written by a script, from the repository root:

```bash
GITHUB_TOKEN=<token> uv run --no-project --with duckdb python corpus/tools/fetch_swe_tasks.py --out <task snapshot>
python3 corpus/tools/third_party.py   # refresh THIRD-PARTY.md after an import
```

- Juliet: <https://samate.nist.gov/SARD/test-suites/111>. The archive used had SHA-256
  `d985f4177c2bcd7b03455a05c1c8f2e755f55c9eb250accd052f05f877347e60`.
- BugsInPy: <https://github.com/soarsmu/BugsInPy>. Code is fetched from each project's own
  repository at the bug's pre-fix commit.
- SWE-rebench V2: <https://huggingface.co/datasets/nebius/SWE-rebench-V2> (CC BY 4.0), revision
  `d7608f017a29ab256400ad4b73d5248d97204966`.
- SWE-bench-Live MultiLang: <https://huggingface.co/datasets/SWE-bench-Live/MultiLang> (MIT),
  revision `dd79647e74fd1db6297b636edbed3a528bf0ef05`. The fetch script reads each project's
  licence and each issue's labels from the GitHub API, which is why it needs a token.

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

## SWE-rebench V2 and SWE-bench-Live

Both datasets pair a GitHub issue with the pull request that resolved it, for use as coding
tasks. The importer turns the bug fixes among them into detection samples: one sample per task,
holding the single source file the fix changed, as it was before the fix. Ground truth is one
issue at the lines the fix changed. Where the fix only adds lines, it is the two lines the
addition went between.

A task is used only if all of this holds:

- **It is a bug fix.** SWE-rebench V2 gives each task categories; every one must be a bug
  category, and the dataset's own quality code must be `A`. Those categories were assigned by a
  language model upstream. SWE-bench-Live has no categories, so the linked issue must carry a bug
  label and no feature or not-a-bug label, or have no such label and a title that says bug, crash,
  panic, regression or wrong result.
- **The fix is in one place.** It changes exactly one existing source file of the language, plus
  at most tests, documentation and lock files. Outside the file's own unit tests it is a single
  hunk of at most 15 lines, replaced by at most 30, or a pure addition of at most 15.
- **The file is of moderate size**: at most 800 lines, none longer than 400 characters.
- **The patch fits the file.** Every line the patch shows for the hunk, removed or unchanged, is
  at the stated line number of the file fetched at the pre-fix commit.
- **The licence allows redistribution**: MIT, MIT-0, Apache-2.0, BSD, ISC, Unlicense, CC0, 0BSD,
  Zlib or BSL-1.0.

At most six samples are taken per project and 200 per language, newest first. The snapshot held
2,652 candidate tasks; 309 became samples. Of the rest, 565 changed more than one source file,
433 were over the per-project limit, 353 were in files over 800 lines and 284 needed more than one
hunk. For TypeScript the 200 limit was reached before the older tasks were looked at.

Rust files often hold their unit tests in a `#[cfg(test)]` module. Hunks inside that module are
the tests added with the fix and are left out of ground truth; a task is dropped if the fix and
the tests cannot be told apart.

Each sample also holds, under `fix`, the same file after the fix (rebuilt by applying the patch to
the pre-fix text), the lines where the fix landed, and the issue title. A detection run never
shows any of it. The paired fix run and the receipt check use it.

Each sample records the date the issue was opened in `metadata.source_date`. They run from 2017
to July 2026: 64 are from 2025 or later, 6 from 2026.

## What these samples do not tell you

- **Juliet and BugsInPy are public and old.** Language models have very likely seen both, and may
  have seen the fixes. A good score on these samples is weaker evidence than the same score on
  code a model cannot have seen. The held-out set this benchmark plans does not exist yet.
- **The Rust and TypeScript bugs are public too**, and both source datasets are published for
  training and evaluating coding agents. Split a result on `metadata.source_date` to see how much
  of it comes from bugs older than the model.
- **Real bugs carry one label: `logic-error`.** Their source records no narrower class, so the
  matcher accepts any defect class at the right place for them. Their severity comes from the
  upstream category (SWE-rebench V2) or is `medium` (SWE-bench-Live); it was not assessed.
- **No clean real code.** No clean samples are made from the fixed files, here or for BugsInPy,
  so the fabrication rate is measured on constructed code only.
- **No sample has been reviewed by a person.** `metadata.human_verified` is `false` on all 807.
  On imported samples `verified_by` names the upstream dataset and the importer. On the 168
  samples written for AQB, `verified_by` and `verification_date` hold placeholder role names
  (`aqb-team`, `domain-reviewer` and similar) and dates; no review took place, so their labels
  are unchecked. The schema requires both fields, which is why they are still there.
- **Juliet code is synthetic.** It is small, regular and written to exhibit one flaw.
- **A location in real code is where the fix was made**, which is usually but not always where a
  reviewer would point.
