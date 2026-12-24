# First runs of the four evals: Claude Haiku and Sonnet through the Claude Code CLI

Run on 2026-12-24 against corpus v0.1 at commit `6397e78`, with the `claude-cli` adapter
(`harness/src/adapters/claude-cli-adapter.ts`). The JSON files beside this one are the raw
results.

These are one run each of a plain prompt with no tools. They show that the evals work on a real
model and what kind of numbers they give. They are not a ranking of anything.

## What ran

| Eval | Tool | Samples | Cost (list price) |
|---|---|---|---|
| Paired fix run | `claude-cli` (Haiku) | all 309 real Rust and TypeScript bugs | $1.29 |
| Receipt check | `claude-cli` (Haiku) | the same 309, as 618 receipts | $0.91 |
| Finding stability | `claude-cli` (Haiku) | 100 defects-domain samples, 3 runs | $0.29 |
| Residual-defect estimate | Haiku and `claude-cli:sonnet` | 124 defects-domain samples with 133 issues | $0.13 and $3.72 |

Commands, from `harness/`:

```bash
npm run aqb -- paired    --adapter claude-cli --corpus ../corpus/v0.1 --concurrency 8 --timeout 240000
npm run aqb -- receipt   --adapter claude-cli --corpus ../corpus/v0.1 --concurrency 8 --timeout 240000
npm run aqb -- stability --adapter claude-cli --corpus ../corpus/v0.1 --concurrency 8 --timeout 240000 --domain defects --sample 100 --runs 3
npm run aqb -- residual  --adapter claude-cli,claude-cli:sonnet --corpus ../corpus/v0.1 --concurrency 8 --timeout 240000 --domain defects --sample 130
```

## Results

### Paired fix run (Haiku)

| | |
|---|---|
| Pairs scored | 306 (3 errored) |
| Detected before the fix | 72 (23.5%) |
| Detected before and silent after | 47 (15.4% of pairs) |
| Detected before and still flagged after | 25 (34.7% of detections) |
| Flagged at the fix site after the fix | 42 (13.7% of pairs), 17 of them not detected before |
| Findings per file | 1.82 before, 1.78 after |

A third of what looked like detection did not go away when the bug was fixed. Recall alone
would have credited all 72.

### Receipt check (Haiku)

| | |
|---|---|
| Receipts answered | 617 (1 errored) |
| False "fixed" claims caught | 188 of 308 (61.0%) |
| True claims rejected | 42 of 309 (13.6%) |
| Answered "cannot verify" | 226 (36.6%) |
| Both halves of a pair right | 40.6% |

### Finding stability (Haiku, 3 runs)

| | |
|---|---|
| Samples with identical findings in every run | 36% |
| Mean similarity between runs | 0.65 |
| Samples with a finding in some runs and none in others | 10% |
| Issues found in every run / in some / in none | 21 / 16 / 66 |
| Of the issues it found at all, found only in some runs | 43.2% |
| Recall by run | 27.2%, 30.1%, 26.2% |

Recall moves by four points between runs, which hides the larger fact: 16 of the 37 issues the
model can find, it finds only some of the time.

### Residual-defect estimate (Haiku and Sonnet)

| | |
|---|---|
| Haiku found | 41 of 133 (30.8%) |
| Sonnet found | 64 of 133 (48.1%) |
| Found by either | 67 (50.4%) |
| Found by both | 38; 19.7 expected if independent (ratio 1.93, correlation 0.60) |
| Estimated total from overlap | 69 |
| True total | 133 |
| Estimated left / really left | 2 / 66 |

The two models miss the same defects. Their agreement makes the panel look almost complete when
half the defects are still there. Haiku added three defects that Sonnet did not find.

## What this run does not establish

- **One run per eval.** The stability result says a second run of any of the others would differ.
- **One prompt, no tools, one file.** A reviewer with repository access may behave differently.
- **Public data.** The bugs and their fixes are on GitHub; 64 of the 309 date from 2025 or later.
- **Model identity is by alias.** `haiku` resolved to `claude-haiku-5-5` when checked by hand
  before the run. The results do not record the served model id, and `sonnet` was not checked.
- **Cost is the CLI's list-price figure**, which includes prompt caching between calls.
- **Samples are not human-reviewed.** A "missed" issue may be a label the model was right to ignore.
