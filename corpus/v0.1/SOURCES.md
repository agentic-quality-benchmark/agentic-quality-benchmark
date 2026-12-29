# Corpus v0.1: where the samples come from

Every sample records its origin in `metadata.source`. There are seven origins.

| Origin | Samples | Languages | Licence of the code | Labels come from |
|---|---|---|---|---|
| Written for AQB | 380 | TypeScript, Python, Java, Go, Rust, JavaScript, other | CC BY 4.0 | the sample's author |
| NIST Juliet Test Suite for Java 1.3 | 256 | Java | CC0 1.0 | NIST, by construction of each test case |
| BugsInPy | 74 | Python | the upstream project's licence, in `metadata.license` | the fixing commit of each bug |
| SWE-rebench V2 | 296 | Rust 106, TypeScript 190 | the upstream project's licence, in `metadata.license` | the fixing pull request of each bug |
| SWE-bench-Live MultiLang | 13 | Rust 3, TypeScript 10 | the upstream project's licence, in `metadata.license` | the fixing pull request of each bug |
| GitHub Advisory Database | 53 | TypeScript 16, Go 13, Python 12, Java 5, JavaScript 5, Rust 2 | the upstream project's licence, in `metadata.license` | the advisory's CWE and its fix commit |
| Long-unchanged project files | 134 | TypeScript 59, Python 36, Rust 28, Go 6, Java 5 | the upstream project's licence, in `metadata.license` | the project's history: no change in two years |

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

The snapshot for `import-stable-files` is written the same way, after the bugs are imported:

```bash
GITHUB_TOKEN=<token> python3 corpus/tools/fetch_stable_files.py --corpus corpus/v0.1 --out <file snapshot> \
    --bugsinpy <BugsInPy checkout> --funnel
cd harness && npm run aqb -- import-stable-files --source <file snapshot> --corpus ../corpus/v0.1
```

It reads each project's history as it is on the day it runs, so a later run can list other files.
The importer only adds: a file already in the corpus keeps its sample id and counts towards the
limits below, and a new file takes the next free id. `--funnel` prints, per project, how many
files each rule removed.

The snapshot for `import-advisories` (published security fixes) is written by a third script:

```bash
GITHUB_TOKEN=<token> python3 corpus/tools/fetch_advisories.py --out <advisory snapshot> --max-pages 4
cd harness && npm run aqb -- import-advisories --source <advisory snapshot> --corpus ../corpus/v0.1
```

It reads the newest advisories on the day it runs, so a later run lists newer ones.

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

Each sample also holds, under `fix`, the same file after the fix, the lines where the fix landed
and a one-line summary. A detection run never shows any of it. The paired fix run and the receipt
check use it.

- The fixed file is rebuilt by applying the bug's patch to the pre-fix text. The importer then
  fetches the file from the project's repository at the fix commit and drops the bug unless the
  two are identical. All 74 are identical.
- `fix.location` is one line range in the fixed file. For a fix with several hunks (18 of the 74)
  it runs from the first changed line to the last, so it also covers the unchanged lines between
  the hunks. Ground truth of the pre-fix file still has one issue per hunk.
- `fix.summary` is the subject line of the fix commit, read from the GitHub API. It is not an
  issue title as in the Rust and TypeScript samples, and it is only as informative as the commit:
  9 of the 74 are merge commits whose subject is "Merge pull request #N from …".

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

## Published security fixes

Until these were added, every vulnerable sample in the security domain was Juliet code or was
written for the benchmark, and the only real project files there were clean. A tool could score by
learning "a real project file is clean". These 53 samples are real vulnerable code: one source file
each, from an open-source project, as it was at the commit just before a published security fix.

The source is the GitHub Advisory Database (<https://github.com/advisories>, CC BY 4.0), read
through the GitHub API on 2026-12-26. Only the advisory's id, CWE ids, severity, publication date
and one-line summary are used; the advisory text is not copied. The code comes from each project's
own repository and stays under that project's licence.

An advisory is used only if all of this holds:

- **It is reviewed, not withdrawn, and names its fix.** It gives the package's repository on
  github.com and references exactly one commit of that repository, and that commit has one parent.
- **Its weakness class has a category here.** The CWE must map to one of the security categories
  the corpus already had; no category was added. Narrower ids go under the id the category uses
  (CWE-23 and CWE-36 under CWE-22, CWE-77 under CWE-78, CWE-80 under CWE-79, CWE-259 and CWE-321
  under CWE-798). An advisory that names two categories is left out, and so is one that also names
  a race or a memory error.
- **The fix is in one place.** It changes exactly one existing source file (TypeScript,
  JavaScript, Python, Go, Java or Rust), plus at most tests, documentation, changelogs and lock
  files. It has at most three hunks, each at most 15 lines wide and adding at most 30 lines, and
  at most three places that get a label (see below).
- **The file is of moderate size**: at most 800 lines, none longer than 400 characters, no
  carriage returns.
- **The patch fits the file.** Every line the patch shows, removed or unchanged, is at the stated
  line number of the file fetched at the parent commit.
- **The file does not name its advisory.** A file or path that holds an advisory id (CVE or GHSA)
  anywhere, or the words "vulnerab", "exploit" or "CVE-" within ten lines of a changed line, is
  left out.
- **The licence allows redistribution**, as for the bugs.

Ground truth comes from the lines the fix changed, by these rules:

- A run of lines the fix removed or replaced is one issue, at exactly those lines, without the
  comments, imports and blank lines at either end.
- Lines the fix only added get no issue when the fix also replaced code somewhere: they are then
  the helpers and constants the replacement needs.
- When the fix only added lines, an addition inside a function body (a check put in front of
  something) is one issue of one line: the first statement after the place it was added, or the
  last one before it when it was added at the end of a block. New functions, methods, classes and
  constants get no issue.
- A change of nothing but imports, comments, log lines or blank lines gets no issue.
- An advisory whose fix leaves no issue under these rules is left out.

The issue type is the CWE id and the severity is the advisory's. 45 samples have one issue, 7 have
two and 1 has three. As for the bugs, each sample holds under `fix` the file after the fix, where
the hunk of the first issue landed and the advisory's summary line; a detection run shows none of
it.

At most three samples are taken per project, 20 per language and 20 per category, newest first.
The category limit is there because path traversal alone would otherwise be half of the set.

### The labels were reviewed by a language model, not by a person

The first import made 60 samples under simpler rules: one issue per hunk, at the hunk's whole
range, or at the two lines around an addition. On 2026-12-26 a language model (Claude), in a
separate session from the one that wrote the importer, read each of the 60 files with its fix and
judged the label: 33 good, 23 weak, 4 bad. The weak ones were mostly labels on a helper, a
constant, an import or a blank line that came with the fix, and ranges padded with lines that were
not wrong. The bad ones had a class that did not fit what the fix does. The review also found that
the matcher gives no credit for a finding next to a label of two or more lines unless it covers
half of it, so a padded range makes a precise finding miss.

What was done with it:

- The rules above replaced the first ones. They settle most of the weak labels without help.
- The remaining corrections are in `corpus/tools/advisory-overrides.json`, one entry per reviewed
  advisory, each with a reason. The importer reads it. An entry can leave the advisory out, remove
  a label, or move one; it names a label by its line range and the import fails if the rules no
  longer give that label.
- 13 of the 60 were left out: 4 whose class does not fit or has no category here (the three the
  review called bad for that reason, and one weak one, a signature check filed as a broken
  algorithm), 5 whose weakness cannot be seen or placed from the one file, 2 where the same
  weakness is in other lines the fix left alone, and 2 whose changed lines were not the weakness
  (one of them the fourth the review called bad).
- Of the 47 kept, 17 had a label removed or moved by an entry and 30 were confirmed as the rules
  give them. All 47 carry `review:language-model` in `metadata.verified_by`. `human_verified`
  stays `false`: no person has checked a label.
- A reviewed sample keeps its id, and the id of one left out is not used again.
- Leaving 13 out made room under the category limit for 6 more path traversal advisories from the
  same snapshot (ids 421 to 426). A second review, on 2026-12-28, read those six: it judged 2
  labels good, 3 weak and 1 wrong. Two labels were removed (a second label on one weakness, and a
  line the fix only reflowed) and two were narrowed to the one line that is wrong. All 53 samples
  now carry the review mark.
- The same review went back to the four samples where a place other than the fix had been noted.
  An issue can now name such places in `also_at`: a finding at any of them matches the issue.
  Path traversal 402, 404 and 426 and XSS 407 have them. In XSS 415 the other place was judged
  not to be the weakness, and its three-line label was narrowed to one line.

Where the review was not followed: it proposed ranges of several lines for some labels, and one
line was used instead, because of how the matcher treats ranges; it proposed moving one label
(SSRF 407) to a twelve-line range, and the label stayed where the fix was made; and it proposed
keeping five samples, some with a label moved or a class changed, that were left out instead
(path traversal 415 and 416, XSS 405 and 408, weak cryptography 401).

### Numbers

The fetch script asked for reviewed advisories of npm, pip, Go, Rust and Maven packages with one
of the 22 CWE ids the importer has a category for, the newest 400 per ecosystem: 1,753
advisories. Of these, 513 referenced no commit of the package's repository, 285 referenced more
than one, 67 were withdrawn, 37 pointed at a merge commit, 6 had no repository on github.com and 4
commits were not found. The other 841 went to the importer, and 53 became samples from 45
projects. Of the rest:

| Rejected | Reason |
|---|---|
| 364 | the fix does not change exactly one existing source file |
| 277 | the licence is missing or not on the allow-list |
| 40 | more than three hunks |
| 36 | file longer than 800 lines |
| 17 | over the per-category limit (all path traversal) |
| 13 | left out after the review |
| 13 | no category for the CWE, or weaknesses of two kinds |
| 12 | a hunk adds more than 30 lines |
| 10 | a hunk wider than 15 lines |
| 2 | the file names an advisory or has a giveaway word near the change |
| 1 | no changed line is a place to point at |
| 1 | over the per-project limit |
| 2 | carriage returns, or a line over 400 characters |

By category: path traversal 20, XSS 14, SSRF 7, open redirect 5, command injection 3, and one
each for SQL injection, format string, HTTP response splitting and unsafe reflection. LDAP and
XPath injection, weak cryptography and hard-coded secrets have none.

What to keep in mind:

- **Published advisories are well known.** A language model may have seen the advisory, the fix or
  both. `metadata.source_date` is the date the advisory was published, so a result can be split by
  date: 52 are from 2026 (2026-02-18 to 2026-12-22) and one is from 2021.
- **The class is the advisory's.** A language model checked that it fits the code; no person did.
  Path traversal 425 is the weakest fit: the advisory also lists link following (CWE-59), which
  the matcher treats as related to path traversal, not the same.
- **A label is where the fix was made.** A report at another place of the same flow, such as the
  call that finally opens the file, counts against the tool unless the issue lists that place in
  `also_at`. 41 samples do. On 2026-12-29 a model read all 53 for such places and proposed 81; a
  second model kept 67 and 64 were added (three more were cut to treat like cases alike). Places
  in another file of the project are not shown in the sample and cannot be listed. One issue is still credited once: a tool that reports both the
  check and the call gets one match and one false positive.
- **One upstream comment points near a label.** In path traversal 423 the project's own comment
  above the labelled line names the attack. It is part of the real file and was kept.
- **The file may hold other weaknesses.** Only the published one is in ground truth, so a correct
  report of another one counts against the tool.
- **Few of these projects have a clean file beside them.** 15 clean files from 8 of the 45
  projects are in the security domain (see "Files beside the published security fixes" below),
  which brings its share of clean samples to 58 of 270 (21.5%). For the other 37 projects, and
  for every JavaScript, Rust and Python one, the project still gives the answer away.
- **The fixed files and the summaries can name the advisory.** Five fixed files hold a CVE or
  GHSA id in a comment. Neither is shown in a detection run; the paired fix run shows the fixed
  file and the receipt check shows the summary.

## Long-unchanged project files

The real bugs had no clean counterparts, so the fabrication rate was measured on constructed code
only. These 134 samples are clean real code: one source file each. 119 are from the projects the
Rust, TypeScript and Python bugs come from, so that a clean file cannot be told from a flawed one
by its project, language or style; the other 15 are from the projects of the published security
fixes and follow a different rule, described at the end of this section.

A file is used only if all of this holds:

- **It did not change for two years.** It is the same git blob at the commit a bug of that
  project was taken from and on the project's default branch at least 730 days later. For
  TypeScript and Rust that commit is the project's newest bug that is two years old; for Python
  it can be any of the project's bugs that is two years old, and the newest that fits is recorded. Where
  the project had no commit in the month after those two years, its head today is used.
  `metadata.source_date` is the first date and `metadata.unchanged_until` the second. The
  importer recomputes the blob id of the file it fetches and drops the file if it differs.
- **It is ordinary source code**: not a test, example, benchmark, generated or vendored file, not
  a module index or constants file, and not a file that holds a bug in the corpus. A Python file is
  also left out if it sits at the top of its repository (setup and vendored helper scripts) or if
  any BugsInPy fix touches it, whether or not that bug is in the corpus.
- **It is of moderate size**: 1.5 to 40 kB, 40 to 800 lines, no line over 400 characters.
- **The licence allows redistribution**, as for the bugs.

Files are taken one per project in turn, at most four per project, up to 50 TypeScript and 28
Rust files for the defects domain, a quarter of the real bugs in each language. Of the 189
projects with a bug in the corpus, 78 gave a file: 40 had no two years of history after any of
their bugs, in 70 no suitable file had stayed unchanged, and one had too many files to list.

Python is handled differently, because only 6 of its 13 projects gave any file. With the newest
bug commit only, and four files per project, 10 Python files qualified against 74 Python bugs.
Starting from every bug commit added scrapy and luigi, and a Python project may give up to 10
files, but never more than four if it has fewer than four bugs in the corpus and never more
than it has bugs otherwise. The quota is 40; 35 files qualified for the defects domain: 10 from
thefuck, 10 from luigi, 9 from scrapy, 4 from youtube-dl, 1 each from cookiecutter and httpie.
The size limits are the same as for the other languages. What each project lost at each rule:

| Project | Bug commits | Python files | Excluded path | Bug file | Size | Changed | Unchanged |
|---|---|---|---|---|---|---|---|
| cookiecutter/cookiecutter | 3 | 84 | 69 | 4 | 2 | 8 | 1 |
| cool-RR/PySnooper | 1 | 9 | 5 | 3 | 1 | 0 | 0 |
| explosion/spaCy | 1 | 639 | 391 | 5 | 113 | 130 | 0 |
| httpie/cli | 4 | 53 | 30 | 6 | 4 | 12 | 1 |
| keras-team/keras | 12 | 200 | 122 | 27 | 15 | 36 | 0 |
| nvbn/thefuck | 12 | 389 | 203 | 22 | 144 | 3 | 17 |
| pandas-dev/pandas | 8 | 1191 | 994 | 70 | 32 | 95 | 0 |
| psf/black | 1 | 58 | 48 | 3 | 1 | 6 | 0 |
| sanic-org/sanic | 1 | 88 | 71 | 4 | 0 | 13 | 0 |
| scrapy/scrapy | 12 | 398 | 180 | 30 | 111 | 41 | 36 |
| spotify/luigi | 11 | 286 | 186 | 16 | 6 | 52 | 26 |
| tiangolo/fastapi | 6 | 450 | 428 | 9 | 7 | 6 | 0 |
| ytdl-org/youtube-dl | 2 | 797 | 38 | 15 | 95 | 546 | 103 |

"Bug file" counts files that hold a corpus bug or that a BugsInPy fix touches. keras, pandas,
spaCy, fastapi, sanic, black and PySnooper gave nothing: no source file of a suitable size stayed
unchanged for two years after any of their bugs.

Files whose path names a security concern (auth, sessions, cookies, crypto, escaping, permissions,
secrets) go to the security domain: 6 files, 5 TypeScript and 1 Python. The path is a weak signal.
None of these six projects has a vulnerable file in the corpus.

### Files beside the published security fixes

15 more clean files in the security domain come from the projects of the 53 published security
fixes: 6 Go, 5 Java and 4 TypeScript, from 8 projects. A file is kept only while its project's
fix is itself a sample, and per language there are never more such files than fixes. For these the two-year rule is turned
round, because most of the advisories are from 2026 and "two years later" does not exist yet:

- **The file did not change for the two years before the fix, and has not changed since.** It is
  the same git blob at a commit at least 730 days before the vulnerable commit (the parent of the
  project's newest fix in the corpus), at that commit, and at the head of the project's default
  branch on the day of the fetch (2026-12-26). `metadata.unchanged_since` is the first date,
  `metadata.source_date` the second and `metadata.unchanged_until` the third. The importer checks
  the dates and recomputes the blob id of the file it fetches.
- **This is weaker evidence than for the other files.** There the project fixed a known bug and
  then left the file alone for two years. Here most of the quiet time lies before the
  vulnerability was published; after it there are only the months up to the fetch.
- **No file the fix touched.** Every file changed by a fix commit of the project is left out.
- **Its path names a security concern.** The words are those above and also: valid, validate,
  validator(s), validation, guard(s), token(s), login, signin, sanitise, sanitiser, sanitization,
  xss, redirect(s), upload(s), tls, cert(s), certificate(s), security. A word counts only as a
  whole word of the path, after splitting camelCase. When 17 files were first taken, 4 of them
  matched only the added words, and one project (vuejs/core) gave a file only because of them.
- **The same exclusions, size limits and licences** as above, and also no file at the top of a
  repository, under `bin/`, or in third-party code a project repackages (`cglib`, `asm`,
  `objenesis`, `javapoet`).

At most 3 files per project, one per project in turn, and per language no more clean files than
there are fixes. What each rule removed, summed over the projects of a language (a file is counted
at the first rule that removes it, in column order):

| Language | Fixes | Projects | Files | Excluded path | Fix file | Size | Path not security | Changed | Unchanged | Projects with one | Taken |
|---|---|---|---|---|---|---|---|---|---|---|---|
| typescript | 18 | 15 | 10315 | 5537 | 15 | 1438 | 3038 | 233 | 54 | 2 | 4 |
| python | 16 | 15 | 3367 | 1642 | 9 | 375 | 1221 | 120 | 0 | 0 | 0 |
| go | 12 | 10 | 11375 | 7601 | 12 | 1239 | 2353 | 164 | 6 | 4 | 6 |
| java | 7 | 6 | 30382 | 11400 | 6 | 4748 | 11421 | 2070 | 737 | 3 | 7 |
| javascript | 5 | 4 | 4568 | 2570 | 4 | 974 | 951 | 69 | 0 | 0 | 0 |
| rust | 2 | 2 | 719 | 235 | 2 | 108 | 356 | 18 | 0 | 0 | 0 |

The table was measured on the first import of 60 fixes from 52 projects, which gave 17 files.
After the label review dropped 13 fixes, the 3 files of one project went with its fix and one
file from another project took a freed place: 15 files remain.

8 of the 52 projects have less than two years of history before their fix. In 35 more no file
passed every rule, most often because no file with such a path stayed unchanged. So the clean
files cover Java, Go and TypeScript only. Python, JavaScript and Rust have none from these
projects, and a model can still learn that a real Python, JavaScript or Rust file in the
security domain is vulnerable.

Two years without a change is evidence that nobody found a defect, not proof that there is none.

## Samples written for AQB in December 2026

213 samples were written by a language model (Claude), 204 of them on 2026-12-25: 190 that bring twelve thin
domains to 25 samples each, and 14 clean security samples that give each security category a
clean counterpart. They are marked `verified_by: ["author:language-model", "unreviewed"]`. Line
numbers in their ground truth were computed from text anchors, not typed. A second model pass
read every one of them looking for wrong labels, second defects and clean samples that are not
clean, and what it found was repaired. No person has reviewed them.

`visual-regression/screenshot-mismatch` had no samples. It is defined here as a visual test whose
screenshot will differ from its approved baseline for a reason that is not a UI change: dynamic
content that is not frozen, animations not settled, fonts or images not awaited, or a viewport
that differs from the one the baseline records.

8 more were written the same way on 2026-12-26 for `fabrication-stress-test`, two per category,
which brings that domain from 20 to 28 samples and adds its first Rust samples (4). They are code
with no defect, and their `false_positives` name the places a reviewer is likely to report by
mistake. The four Rust samples were compiled, linted with clippy and run against tests, the Python
sample was run against tests and the TypeScript sample was type-checked under `--strict` and run.
The Go and Java samples were not compiled, because the machine had neither toolchain: their logic
was run only as a Python transliteration. The author model re-read all 8 looking for a real
defect; no second model pass and no person has reviewed them.

## Labels of the samples written for AQB, reviewed on 2026-12-28

The 270 flawed samples written for AQB (240 in the twelve thin domains, 14 in defects, 16 in
security) had 505 issues. Only 193 of them pointed at one line; 57 pointed at two lines and 255
at three or more. The matcher gives a one-line finding half credit against a two-line label and
none against a longer one, so a tool that named the exact line at fault was often scored as
wrong. Many labels also sat one to five lines above the text they describe.

A language model read every one of the 270 samples and decided, for each issue: the one line a
careful reviewer would point at, the other places where reporting the same issue is honest
(`also_at`: the other end of a mismatch, the call that uses an unchecked value, the declaration
and the use), and whether two listed issues were one defect seen from two places. The decisions
were applied by a script that checks every line number against the text of the file.

- 251 samples changed. All 488 remaining issues point at one line; 425 of them list other places.
- 17 issues were merged into the issue they repeated. One proposed merge was not made because
  the two issues have different types.
- The range an issue had before is always kept as one of its other places, so no finding that
  matched before stops matching. A tool that reported both halves of a merged pair now gets one
  match and one unmatched finding.
- Types, severities, descriptions and file contents were not changed.
- A second model audited 42 of the 251, chosen at random: no wrong line and no place too loose
  in 83 issues, no wrong merge in 5; one sample lacked three places, which were added. By that
  sample, a handful of the 251 may still lack a place where a correct report would be fair.
- The blind control's recall on the whole corpus moved from 24.4% to 24.9%.

**Content problems noted, and repaired on 2026-12-29.** The same reading turned up 61 problems in the
content of 47 samples, beyond 28 notes on shifted labels, which are fixed (a few descriptions
still cite the old line numbers in their text). They were left for a change of their own,
because repairing them changes files or answers and needs its own review:

| Kind | Notes |
|---|---|
| A real problem in the files that the answer does not list | 24 |
| A listed issue that is doubtful as described (for example an equivalent mutant) | 12 |
| A comment or string that gives the answer away | 11 |
| Other (wrong line cited in a description, two defects in one issue) | 14 |

The list, by sample, is in the description of the pull request that made the label change.

The repair, on 2026-12-29: five models each took a share of the 47 samples, checked every note
against the stored files (running the Python and TypeScript ones) and repaired it by fixed rules.
Three other models then reviewed every repair against the original.

- 46 samples changed. One note no longer applied: the issue it questioned had already been merged.
- A real problem of the kind the sample tests is now listed as an issue. A problem of another
  kind (a hard-coded password in a change-coupling sample, a rounding error in a dependency
  sample) was fixed in the code, so it is no longer there to be reported.
- Give-away comments and strings were removed or reworded, and the labels below them re-numbered.
- An issue that was not true as described was made true by a small change to the code or test,
  reworded to what the files show, or replaced. Six seeded mutants were equivalent to the
  original (no input could tell them apart); each is replaced by a mutant on the same or the
  next line that a stated input does tell apart.
- The 46 samples have 33 more issues than before (1,191 in the corpus, from 1,158), and 23 of
  them have changed file content.
- The reviewers passed 43 repairs as written and corrected 3: one repair had split a single
  shell-injection defect into an issue per parameter, one description gave a wrong total, and
  one more leak of the listed kind was found and added.
- Not checked by a compiler: the edits to Go and Java samples (no toolchain was at hand). The
  two rewritten timing tests were run against a stand-in for the cache they test, which is not
  part of the sample. Three mutation samples ship no tests, so "survives" is true of them
  trivially. A person has read none of this.

## No verdict words

A sample written for AQB must not say whether it is clean. `aqb validate-corpus` warns when a
file name or a comment of such a sample states a verdict or reassures about one ("safe",
"thread-safe", "avoids overflow", "proven", "FIXME", "bug"). Before this check 44 such places were
in clean samples and 4 in flawed ones, so the words alone gave much of the answer away. They were
rewritten without changing a line number. Imported project code keeps its own comments.

## What these samples do not tell you

- **Juliet and BugsInPy are public and old.** Language models have very likely seen both, and may
  have seen the fixes. A good score on these samples is weaker evidence than the same score on
  code a model cannot have seen. The sealed held-out set (`corpus/held-out/`) is drawn from the same
  public datasets, so it does not change this.
- **The Rust and TypeScript bugs are public too**, and both source datasets are published for
  training and evaluating coding agents. Split a result on `metadata.source_date` to see how much
  of it comes from bugs older than the model.
- **Real bugs carry one label: `logic-error`.** Their source records no narrower class, so the
  matcher accepts any defect class at the right place for them. Their severity comes from the
  upstream category (SWE-rebench V2) or is `medium` (SWE-bench-Live); it was not assessed.
- **Clean real code is not made from fixed files.** A file with one bug fixed is not known to be
  free of others, here or for BugsInPy. The clean real code is the long-unchanged files above.
- **No sample has been reviewed by a person.** `metadata.human_verified` is `false` on all 1,206.
  On imported samples `verified_by` names the upstream dataset and the importer. On the 167
  samples written for AQB before December 2026, `verified_by` and `verification_date` hold placeholder role names
  (`aqb-team`, `domain-reviewer` and similar) and dates; no review took place, so their labels
  are unchecked. The schema requires both fields, which is why they are still there.
- **Juliet code is synthetic.** It is small, regular and written to exhibit one flaw.
- **A location in real code is where the fix was made**, which is usually but not always where a
  reviewer would point.
