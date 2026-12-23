# AQB: Agentic Quality Benchmark

A benchmark for AI quality-engineering agents: do they find the defects that are there, and do they
keep quiet when nothing is wrong?

[![License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](LICENSE-CODE)
[![License: CC BY 4.0](https://img.shields.io/badge/Data-CC%20BY%204.0-lightgrey.svg)](LICENSE-DATA)

> **Status: v0.1 preview.** The harness runs and is tested. The corpus has 498 samples, most of
> them in two of the fourteen domains. There is no held-out set and no leaderboard yet. See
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

# Run your own adapter module
npm run aqb -- run --adapter ./my-adapter.ts --corpus ../corpus/v0.1 --format json --output results.json

# Check the corpus
npm run aqb -- validate-corpus --corpus ../corpus/v0.1
```

Built-in adapters: `eslint` and `semgrep` (each needs its tool installed) and `axe`, which is a
small set of static HTML checks written for this repository, not axe-core. An adapter for Agentic
QE exists only as a stub and cannot be run. `llm-raw` needs a function that calls your model, so
wrap it in a module and pass the path.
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
  learning-transfer protocol test a tool that remembers.

## How scoring works

| Metric | Meaning |
|--------|---------|
| Precision, recall, F1 | Against labelled issues, matched by file, line proximity and issue type. Partial matches count in proportion. |
| Severity-weighted recall | Recall with critical issues weighted 3, high 2, medium 1, low 0.5 |
| Fabrication rate | Clean samples that drew at least one finding, over clean samples evaluated |
| Unsupported finding rate | Findings that match no ground truth, on any sample, over all findings |
| Cost | Tokens and dollars as the adapter reports them; "unknown" when it does not |
| Guess-neutral score | A correct finding earns its match credit and a wrong one costs p/(1-p), where p is the measured blind-guess hit rate. Guessing scores about 0 |

Read fabrication rate next to recall: a tool that reports nothing scores 0 on both.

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

## What is and is not here

### Corpus v0.1: 498 samples

| Domain | Samples | Of which clean | Origin |
|--------|---------|----------------|--------|
| Defects | 186 | 34 | 18 written for AQB, 94 from Juliet, 74 from BugsInPy |
| Security | 182 | 23 | 20 written for AQB, 162 from Juliet |
| Quality | 20 | 4 | written for AQB |
| Test generation | 20 | 4 | written for AQB |
| Fabrication stress test | 20 | 20 | written for AQB |
| Coverage analysis | 15 | 3 | written for AQB |
| Requirements | 15 | 3 | written for AQB |
| Accessibility, chaos-resilience, code intelligence, contracts, enterprise integration, flaky tests, performance, visual regression | 5 each | 1 each | written for AQB |

Languages: Java 288, Python 111, TypeScript 48, Go 31, other 20. No Rust.

[corpus/v0.1/SOURCES.md](corpus/v0.1/SOURCES.md) says where each part comes from, under which
licence, and how to rebuild the imported part.

### Limits you should know

- **Only security and defects have enough samples to say anything.** Eight domains have five
  samples each; their per-domain scores are a smoke test.
- **Most of the corpus is synthetic.** The 168 samples written for AQB and the 256 Juliet samples
  are small, constructed cases. The 74 BugsInPy samples are the only real project code.
- **Juliet and BugsInPy are public and old.** A model may have seen them, fixes included.
- **Imported samples are not human-reviewed by AQB**, and are marked `human_verified: false`.
- **No held-out set.** `corpus/held-out/` is empty, so results cannot be checked against unseen
  data and there is no official leaderboard.
- **No isolation.** Adapters run in the harness process; there is no Docker runner.
- **Target size is 1,680 samples** across the fourteen domains. v0.1 is 30% of that.

## Repository layout

```
corpus/v0.1/        samples, manifest.json, SOURCES.md
harness/src/        runner, matcher, metrics, adapters, importers, agentic phases, CLI
harness/tests/      unit tests, control adapters, CLI spawn tests
docs/proposal.md    the full design
docs/adr/           18 architecture decision records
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
