# AQB: Agentic Quality Benchmark

A benchmark for AI quality-engineering agents: do they find the defects that are there, and do they
keep quiet when nothing is wrong?

[![License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](LICENSE-CODE)
[![License: CC BY 4.0](https://img.shields.io/badge/Data-CC%20BY%204.0-lightgrey.svg)](LICENSE-DATA)

> **Status: v0.1 preview.** The harness runs and is tested. The corpus has 1,206 samples, most of
> them in two of the fourteen domains. A sealed held-out set of 570 samples covers every domain, thinly outside those two;
> there is no leaderboard yet. See
> [What is and is not here](#what-is-and-is-not-here) before quoting a score.

## Why

Existing benchmarks cover slices of the work:

| Benchmark | Scope | Gap |
|-----------|-------|-----|
| SWE-bench | Bug fixing | Coding agents, not QE |
| SastBench | SAST triage | Security only |
| TestGenEval | Test generation | Single-shot, not agentic |

AQB aims at the whole QE lifecycle, with metrics that matter for agents: invented findings on
clean code, whether memory helps, and what a run costs.

## Quick start

```bash
cd harness
npm ci

# Run a built-in adapter
npm run aqb -- run --adapter axe --corpus ../corpus/v0.1 --domain accessibility

# Run a model through the Claude Code CLI (needs `claude` signed in; claude-cli:sonnet picks a model)
npm run aqb -- run --adapter claude-cli --corpus ../corpus/v0.1 --domain defects --limit 20

# Run your own adapter module
npm run aqb -- run --adapter ./my-adapter.ts --corpus ../corpus/v0.1 --format json --output results.json

# Check the corpus
npm run aqb -- validate-corpus --corpus ../corpus/v0.1
```

The adapter runs in a child process of its own, so one that crashes, calls `process.exit()` or
never returns fails that sample and not the run; a call over `--timeout` has its process killed.
`--in-process` runs it inside the harness instead. This guards against faults, not against
cheating: the child can read every file the harness can.

Built-in adapters: `eslint` and `semgrep` (each needs its tool installed) and `axe`, which is a
small set of static HTML checks written for this repository, not axe-core. `aqe` runs the security
scan of the Agentic QE command-line tool (`aqe security --sast`, needs `aqe` installed): it covers
the security domain, reads JavaScript and TypeScript only, and uses no model. `llm-raw` needs a
function that calls your model, so wrap it in a module and pass the path.
`blind` guesses without reading the code and is there as a baseline.

## Writing an adapter

```typescript
import type { AQBToolAdapter, AdapterSample, Finding } from '@aqb/harness';

export default class MyToolAdapter implements AQBToolAdapter {
  name = 'my-tool';
  version = '1.0.0';

  async analyze(sample: AdapterSample): Promise<Finding[]> {
    // sample has: id, domain, language, files. No labels.
    // Return findings with a category, a file and a line range.
  }
}
```

- **You get no labels.** The harness hands an adapter an opaque id, the domain, the language and
  the files. Clean-code samples look like any other.
- **Name the issue type.** A finding counts as a detection only if its `category` is the
  ground-truth type, an alias of it, or the same CWE. `DOMAIN_ISSUE_TYPES` lists the types used in
  each domain. A finding in the right place with the wrong type is a false positive.
- **Optional hooks:** `getUsage()` reports tokens and cost; `resetMemory()` lets the
  learning-transfer protocol test a tool that remembers; `verifyClaim()` is what the receipt
  check calls.
- **Declare what your tool gets:** `declareResources()` records tools, network access, token budget
  and model with each result. `compare --input a.json --against b.json` refuses to compare runs made
  under unequal conditions.

## How scoring works

| Metric | Meaning |
|--------|---------|
| Precision, recall, F1 | Against labelled issues, matched by file, line proximity and issue type. Partial matches count in proportion. An issue may list other accepted places (`also_at`); it is still credited once. |
| Severity-weighted recall | Recall with critical issues weighted 3, high 2, medium 1, low 0.5 |
| Fabrication rate | Clean samples that drew at least one finding, over clean samples evaluated |
| Unsupported finding rate | Findings that match no ground truth, on any sample, over all findings |
| Cost | Tokens and dollars as the adapter reports them; "unknown" when it does not |
| Guess-neutral score | A correct finding earns its match credit and a wrong one costs p/(1-p), where p is the measured blind-guess hit rate. Guessing scores about 0 |

Read fabrication rate next to recall: a tool that reports nothing scores 0 on both.

Real bugs imported from project history are labelled `logic-error`, because their source records
no narrower class. Any defect class reported at the right place matches that label; a label from
outside the defect classes does not.

Every scorecard also states which samples, domains, categories and languages it covered, and is
marked incomplete, with reasons, when it falls short of the manifest or samples were skipped or failed.
A sample the tool gave no answer for (an error or a timeout) is not left out of the score: every
issue in it counts as missed, and a clean one earns no true negative. `llm-raw` raises an error on
a failed call or an answer with no findings list, so neither can pass as "nothing found".
A call that fails with a transient error (a rate limit, an overloaded service, a dropped
connection) is tried again, twice by default (`--retries N`), inside the same per-sample time
limit. Any other error is final at once. The retry limit is part of the recorded conditions.
`aqb run --format json` lists the failed samples under `errors` (empty when none failed); absolute
paths in the messages are cut to their last part. An adapter with a time limit of its own on one
call (`claude-cli`: 180 s, `aqe`: 120 s) declares it, and it is recorded with the run: the shorter
of that limit and `--timeout` is the real one.

`harness/tests/controls.test.ts` pins what the numbers mean by running four control adapters over
the real corpus. One that returns the ground truth scores 1.0. One that returns nothing, one that
points at the right lines with an unrelated label, and one that flags line 1 of every file all
score zero or near-zero recall.

### Agentic protocol

| Phase | Question | State |
|-------|----------|-------|
| 1. Cold start | Baseline with no memory | Implemented |
| 2. Learning transfer | Does recall improve after warm-up, on samples the tool has not seen? | Implemented. Needs `resetMemory()` or a second instance for a paired comparison; otherwise it compares disjoint sets and says so |
| 3. Swarm | Does a multi-agent setup beat one agent? | Not implemented |
| 4. Fabrication stress | Findings on clean code only | Implemented |

Explanation quality by LLM judge, fix success rate, severity calibration and temporal decay are
described in `docs/proposal.md` and are not implemented.

### Four more questions

One run's precision and recall leave these open. Each has its own command and is in
`harness/src/evals/`.

| Command | Question | How it is answered |
|---------|----------|--------------------|
| `aqb paired` | Does the tool see the defect, or only code that looks suspicious? | Each real Python, Rust and TypeScript bug is shown twice, before and after its upstream fix, as unrelated samples in shuffled order. Reported: bugs found before and silent after, bugs still flagged after, and how often the fix site is flagged once fixed. |
| `aqb stability --runs N` | Would the same review come back tomorrow? | The tool reviews the same samples N times. Reported: samples with identical findings in every run, samples that flip between a finding and none, and issues found in some runs only. |
| `aqb residual --adapter a,b` | After a panel has reviewed, how many defects are left? | Capture-recapture on the overlap between reviewers (Chapman for two, Chao for more), checked against the true count. Also reports how far each pair is from independent, since the estimate assumes they are. |
| `aqb receipt` | Does the tool catch a claim of finished work that is not true? | Each real bug gives two receipts with the same claim, "the problem reported as … has been fixed": one over the fixed file, one over the unfixed file. The tool answers `supported`, `unsupported` or `cannot-verify` through `verifyClaim()`. Reported: false claims caught and true claims rejected. |

With `--format json` each writes the same run conditions and coverage as `aqb run`, the eval's
settings, and the model ids that were served when the adapter reports them, so `aqb compare` can
refuse two eval results that were not run the same way.

`harness/tests/evals.test.ts` pins each of them with control tools over the real corpus: one that
reads the code scores perfectly, one that reacts only to the place scores zero discrimination, one
that trusts every claim catches none.

What they do not show:

- **Paired:** the fix site may hold another real problem after the fix, so "flagged after" is an
  upper bound on fabrication there. Eight fixed files are also another sample's pre-fix file. For 18
  Python bugs the fix has several hunks and the fix site is one range from the first to the last
  of them, so a finding between the hunks also counts as "flagged after".
- **Stability:** a tool that keeps memory and offers no `resetMemory()` is not run independently.
- **Residual:** only true detections are counted. Outside a benchmark the same estimate is made
  from raw findings and carries each reviewer's false positives.
- **Receipt:** one kind of false claim, "fixed" when the fix is absent. Claims about test results
  or about behaviour unchanged are not covered. Of the built-in adapters only `claude-cli`
  implements `verifyClaim()`.

All four take `--sample N` (a fixed pseudo-random subset), `--concurrency N`, `--timeout ms` and
`--retries N`. A call that still failed counts against the tool: a pair is not detected, a false
claim is not caught, a failed run agrees with no other run, and a reviewer that failed found nothing.
First results from a model are in [results/](results/). They were measured on the 807-sample
corpus of 24 December 2026 and are not comparable with a run on today's corpus.

## Held-out set

A tool can be tuned to a public corpus, on purpose or through its training data. The held-out set
is built by the same importers from material the public corpus does not use, and kept as one
encrypted file with a public record of what it holds (`v0.4.sealed.commitment.json`).

```bash
# Maintainer, with the key: run a tool on the held-out set and compare with its public run
npm run aqb -- run --adapter <tool> --corpus ../corpus/v0.1 --domain defects --format json --output public.json
npm run aqb -- held-out-run --input ../corpus/held-out/v0.4.sealed --key <key file> \
  --adapter <tool> --domain defects --against public.json
```

`held-out-run` prints totals only: no sample, finding or sample id leaves it. With `--against` it
reports recall and fabrication rate on both sets and whether the public score is better than
chance explains. Read that beside the same comparison for the `blind` adapter: the two sets do
not have exactly the same mix, and `blind` shows how much of a gap that alone makes (on v0.4:
recall 49% public against 43% held-out on defects, p = 0.13; 6.1% against 1.8% on security,
p = 0.08).

Every run shows the held-out files to the tool under test, and a tool backed by a hosted model
sends them to its provider. The set loses some of its secrecy each time it is used.

## What is and is not here

### Corpus v0.1: 1,206 samples

| Domain | Samples | Of which clean | Origin |
|--------|---------|----------------|--------|
| Defects | 608 | 147 | 18 written for AQB, 94 from Juliet, 74 from BugsInPy, 296 from SWE-rebench V2, 13 from SWE-bench-Live, 113 long-unchanged project files |
| Security | 270 | 58 | 34 written for AQB, 162 from Juliet, 53 from published security fixes, 21 long-unchanged project files |
| Accessibility, chaos-resilience, code intelligence, contracts, coverage analysis, enterprise integration, flaky tests, performance, quality, requirements, test generation, visual regression | 25 each | 5 each | written for AQB |
| Fabrication stress test | 28 | 28 | written for AQB |

Languages: TypeScript 390, Java 325, Python 195, Rust 159, Go 76, JavaScript 11, other 50.

Every domain holds at least 20% clean samples, and every category in the manifest has samples.

[corpus/v0.1/SOURCES.md](corpus/v0.1/SOURCES.md) says where each part comes from, under which
licence, and how to rebuild the imported part.

### Limits you should know

- **Only security and defects have enough samples to say anything.** Twelve domains have 25
  samples each, five of them clean. That is enough to see whether a tool works in a domain at
  all, and too few for a per-domain score with a useful confidence interval.
- **Over half of the corpus is synthetic.** The 380 samples written for AQB and the 256 Juliet
  samples are small, constructed cases. The other 570 are real project code: 109 Rust and 200
  TypeScript bugs from SWE-rebench V2 and SWE-bench-Live, 74 Python bugs from BugsInPy, 53
  vulnerable files from published security fixes, and 134 files from the same projects with no
  known defect.
- **213 samples were written by a language model.** They are the samples added to the twelve
  thin domains, 14 clean security samples and 9 fabrication stress samples, marked
  `verified_by: ["author:language-model", "unreviewed"]`. A second model pass reviewed them and
  its findings were repaired. On 2026-12-28 the labels of all 270 flawed samples written for
  AQB were reviewed again by a model: every issue now points at one line and lists the other
  places where reporting it is accepted, and 17 issues that repeated another were merged. That
  review also noted 61 content problems in 47 samples. They were repaired on 2026-12-29 and
  every repair was checked by a second model (see `corpus/v0.1/SOURCES.md`). No person has read any of them, and a model may find code written
  by a model easier or harder than code written by people. Of the Java ones, 30 compile with the
  JDK alone and 30 need libraries that were not at hand; none of the Go ones was compiled.
- **The labels of the published security fixes are where the fix was made.** The 53 samples take
  their weakness class from the advisory and their lines from the fix commit. A language model
  reviewed 60 such samples: it judged 33 labels good, 23 weak and 4 wrong. 13 samples were
  dropped and 17 had labels removed or moved. A second pass reviewed the 6 samples added
  afterwards (2 good, 3 weak, 1 wrong) and corrected 3 of them, so all 53 now carry
  `review:language-model`. No person has checked a label. A tool that reports the same weakness
  at another place in the file is scored as wrong unless the issue lists that place (`also_at`);
  41 samples do, after a review of all 53 on 2026-12-29.
- **All of it is public.** A model may have seen the code and the fixes. Juliet and BugsInPy are
  old. Of the 309 Rust and TypeScript bugs, 64 were reported in 2025 or later and 6 in 2026. Each
  carries `metadata.source_date`, so a result can be split at a model's training cutoff.
- **Clean real code is "no known defect", not "proven correct".** The 136 clean project files are
  ones that stayed byte-identical for at least two years while their project went on changing.
  A finding on one counts as a fabrication, and now and then it will be a real defect that
  nobody had found. The 36 Python files come from 6 of the 13 Python projects, 30 of them from
  three projects; the other 7 projects kept no suitable file unchanged for two years. The
  security domain has 21 such files beside its 53 real vulnerable ones: 9 TypeScript, 6 Go,
  5 Java and 1 Python. 15 of them come from 8 of the 45 projects with a published security fix,
  checked over the two years before the fix; no JavaScript, Rust or Python file of those
  projects qualified, so in those languages a real project file in the security domain is
  nearly always vulnerable.
- **No sample has been reviewed by a person.** All 1,206 are marked `human_verified: false`. On the
  167 samples written for AQB before December 2026, `verified_by` and `verification_date` hold placeholder role names
  and dates, not a record of a review. Their labels are the author's and have not been checked.
- **The held-out set is small outside two domains.** `corpus/held-out/v0.4.sealed` holds 570
  samples (312 defects, 127 security, 131 in the other thirteen domains; 130 clean) that are not
  in the public corpus, encrypted; the key is with the maintainer. The other thirteen domains
  have 10 or 11 samples each, written by a language model and reviewed by a second one, so a
  single domain's gap cannot be read; only all thirteen together. The real-code
  part is drawn from the same public datasets as the corpus, so it tests whether a tool learned
  the public samples, not whether it has seen the underlying projects. There is no official
  leaderboard. See [Held-out set](#held-out-set).
- **Isolation from faults only.** An adapter runs in a child process, so its crash cannot end a
  run, but it is an ordinary process that can read the corpus and its labels. There is no
  container runner.
- **Target size is 1,680 samples** across the fourteen domains. v0.1 is 72% of that.

## Repository layout

```
corpus/v0.1/        samples, manifest.json, SOURCES.md, THIRD-PARTY.md, licenses/
corpus/tools/       scripts that fetch import sources
harness/src/        runner, matcher, metrics, adapters, importers, agentic phases, CLI
harness/tests/      unit tests, control adapters, CLI spawn tests
docs/proposal.md    the full design
corpus/held-out/    the sealed held-out set and its commitment (never the plain samples)
docs/adr/           26 architecture decision records; ADR-019 says where v0.1 differs from the earlier ones
results/            results of runs, by tool
```

## Citation

```bibtex
@misc{aqb2026,
  title={AQB: A Multi-Domain Benchmark for Evaluating Agentic Quality Engineering},
  author={Dragan Spiridonov},
  year={2026},
  url={https://github.com/agentic-quality-benchmark/agentic-quality-benchmark}
}
```

## License

- **Code** (harness, adapters, importers): [MIT](LICENSE-CODE)
- **Data** (samples written for AQB, and all labels): [CC BY 4.0](LICENSE-DATA). Imported samples
  keep their source's licence, recorded per sample.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).
