# Haiku and Sonnet on the repaired corpus, and the first held-out runs

Run on 2026-12-29 against corpus v0.1 at commit `8ab988b` (after the content repairs and the
second alternate-place review) and the sealed held-out set v0.4 (570 samples, commitment
`4678c7ec…558b8`), with the `claude-cli` adapter. The JSON files beside this one are the raw
results. Held-out files hold totals only, by design.

These are one run each of a plain prompt with no tools. They are not a ranking of anything.

## What ran

| File | Tool | Samples | Cost (list price) |
|---|---|---|---|
| `public-haiku-defects.json` | Haiku | 608 public defects (4 failed) | $0.96 |
| `held-out-haiku-defects.json` | Haiku | 312 held-out defects (5 failed) | not recorded |
| `public-haiku-security.json` | Haiku | 270 public security | $0.27 |
| `held-out-haiku-security.json` | Haiku | 127 held-out security (1 failed) | not recorded |
| `public-haiku-all.json` | Haiku | all 1,206 public (3 failed) | $1.06 |
| `held-out-haiku-all.json` | Haiku | all 570 held-out | not recorded |
| `public-sonnet-security.json` | Sonnet | 270 public security | $4.39 |
| `held-out-sonnet-security.json` | Sonnet | 127 held-out security | not recorded |
| `public-sonnet-defects.json` | Sonnet | 608 public defects | $16.86 |
| `held-out-sonnet-defects.json` | Sonnet | 312 held-out defects | $8.27 |
| `paired-haiku.json` | Haiku | 436 real-fix pairs (1 errored) | $1.39 |
| `receipt-haiku.json` | Haiku | the same 436, as 872 receipts (9 errored) | $1.27 |
| `stability-haiku.json` | Haiku | 100 defects samples, 3 runs | $0.30 |
| `residual-haiku-sonnet.json` | Haiku and Sonnet | 100 defects samples, 109 issues | $0.10 and $3.29 |

Recorded cost is $38.14. The held-out command did not record cost until the two Sonnet defects
runs, which were made later the same day at commit `8843231`; at the public per-sample rates the
four earlier held-out runs come to about $3, so roughly $41 in all. Served models were
`claude-haiku-5-5` and `claude-sonnet-5-6`.

Commands, from `harness/`, all with `--format json`. Every run used `--concurrency 8 --timeout 240000`
except the first four in the table (Haiku on defects and on security, public and held-out), which
were started without those flags and so ran at the defaults: 4 at a time, 30 seconds a sample.

```bash
npm run aqb -- run --adapter claude-cli --corpus ../corpus/v0.1 [--domain defects|security]
npm run aqb -- run --adapter claude-cli:sonnet --corpus ../corpus/v0.1 --domain security
npm run aqb -- held-out-run --input ../corpus/held-out/v0.4.sealed --key <key file> \
    --adapter <same> [--domain <same>] --against <the public result file>
npm run aqb -- paired    --adapter claude-cli --corpus ../corpus/v0.1
npm run aqb -- receipt   --adapter claude-cli --corpus ../corpus/v0.1
npm run aqb -- stability --adapter claude-cli --corpus ../corpus/v0.1 --domain defects --sample 100 --runs 3
npm run aqb -- residual  --adapter claude-cli,claude-cli:sonnet --corpus ../corpus/v0.1 --domain defects --sample 130
```

The residual file was made before commit `8843231`, when `--sample 130` drew 130 samples and
scored the 100 of them that have issues. From that commit on `--sample N` scores N samples with
issues, so the command above now selects a different set.

## Public against held-out

The gap test compares issues found out of issues present, and clean files flagged out of clean
files. A public score that came from having seen the samples would show as a higher public recall.

| Run | Recall, public | Recall, held-out | p | Clean files flagged, public | held-out | p |
|---|---|---|---|---|---|---|
| Haiku, defects | 33.1% | 34.3% | 0.74 | 61.9% | 58.7% | 0.64 |
| Haiku, security | 73.2% | 82.1% | 0.07 | 25.9% | 25.0% | 0.94 |
| Haiku, all domains | 54.7% | 57.7% | 0.26 | 50.7% | 50.8% | 0.99 |
| Sonnet, security | 83.5% | 89.3% | 0.16 | 15.5% | 15.0% | 0.96 |
| Sonnet, defects | 51.1% | 53.8% | 0.49 | 49.0% | 52.0% | 0.67 |

The two Haiku per-domain rows are from the runs at the 30-second limit. They were run again at
240 seconds on 2026-12-30: see `results/2026-12-30-claude-cli/`, which replaces those two rows
(defects 34.3% and 35.5%, p = 0.75; security 74.0% and 78.6%, p = 0.36).

No run has higher recall on the public set than on the held-out one. Clean files flagged
differs in both directions (Sonnet on defects flags 3 points fewer of the public clean files).
No difference is beyond chance. The blind control on the same two sets (a tool
that never reads the file) gives 25.9% public and 24.8% held-out, p = 0.65, so the sets are of
similar difficulty for a guesser too.

## Public scores

Precision and recall here give partial credit for a near miss, so recall is a little lower than
the found-or-not counts in the table above.

| Run | Precision | Recall | Clean files flagged |
|---|---|---|---|
| Haiku, all domains | 0.286 | 0.509 | 50.7% of 292 |
| Haiku, defects only | 0.144 | 0.291 | 61.9% of 147 |
| Haiku, security only | 0.543 | 0.677 | 25.9% of 58 |
| Sonnet, security only | 0.652 | 0.782 | 15.5% of 58 |
| Sonnet, defects only | 0.159 | 0.441 | 49.0% of 147 |

Haiku by domain, from the all-domains run:

| Domain | Samples | Precision | Recall |
|---|---|---|---|
| defects | 605 | 0.150 | 0.304 |
| security | 270 | 0.562 | 0.698 |
| accessibility | 25 | 0.761 | 0.874 |
| performance | 25 | 0.647 | 0.957 |
| flaky-tests | 25 | 0.617 | 0.925 |
| contracts | 25 | 0.590 | 0.639 |
| visual-regression | 25 | 0.576 | 0.891 |
| enterprise-integration | 25 | 0.494 | 0.636 |
| coverage-analysis | 25 | 0.473 | 0.582 |
| code-intelligence | 25 | 0.413 | 0.943 |
| chaos-resilience | 25 | 0.306 | 0.880 |
| requirements | 25 | 0.261 | 0.522 |
| test-generation | 25 | 0.250 | 0.306 |
| quality | 25 | 0.138 | 0.585 |

The twelve small domains are 25 model-written samples each. Their scores are high and rest on
few samples; the defects and security rows carry the weight.

## The four evals, against 24 December

The corpus has grown since (436 real-fix pairs against 309), so the rows are not the same samples.

| Measure | 24 Dec | 29 Dec |
|---|---|---|
| **Paired fix run**: pairs scored | 306 | 435 |
| Detected before the fix | 23.5% | 32.6% (142) |
| Detected before and silent after | 15.4% of pairs | 24.3% (106) |
| Detected before and still flagged after | 34.7% of detections | 25.4% (36 of 142) |
| Flagged at the fix site after the fix | 13.7% | 14.3% (62, 26 of them new) |
| **Receipt check**: false "fixed" claims caught | 61.0% | 63.3% |
| True claims rejected | 13.6% | 12.1% |
| Answered "cannot verify" | 36.6% | 31.7% |
| Both halves of a pair right | 40.6% | 43.8% |
| **Stability**: identical findings in every run | 36% | 28% |
| Mean similarity between runs | 0.65 | 0.61 |
| Finding in some runs, none in others | 10% | 12% |
| Issues found in every run / some / none | 21 / 16 / 66 | 15 / 16 / 53 |
| Of the issues found at all, found only sometimes | 43.2% | 51.6% |
| Recall by run | 27.2%, 30.1%, 26.2% | 27.4%, 25.0%, 26.2% |
| **Residual**: Haiku found | 41 of 133 | 29 of 109 |
| Sonnet found | 64 of 133 | 60 of 109 |
| Found by either | 67 | 65 |
| Found by both / expected if independent | 38 / 19.7 | 24 / 16.0 |
| Estimated total / true total | 69 / 133 | 72 / 109 |
| Estimated left / really left | 2 / 66 | 7 / 44 |

The earlier findings hold. A quarter of detections stay flagged after the bug is fixed. Half of
what Haiku can find it finds only in some runs. Two models that agree leave an estimate of 7
defects remaining where 44 remain.

## What this run does not establish

- **One run per row.** The stability result says a second run would differ by a few points.
- **One prompt, no tools, one file.** A reviewer with repository access may behave differently.
- **Held-out is not unseen-by-everyone.** The held-out samples come from the same public
  sources as the public ones; they are held out of this repository, not of the internet. Each
  held-out run also shows the files to the model provider.
- **Defects stay hard for both models.** Sonnet finds half the defects where Haiku finds a third,
  and still flags half of the clean files. Its precision (0.159) is barely above Haiku's (0.144).
- **Failed samples.** A sample the tool gave no answer for counts as missed issues, in public
  and held-out runs alike; a failed clean sample drops out of the clean-file count.
  The four samples that failed in the public Haiku defects run are among the largest sample
  files (32 to 50 KB) and were all scored in the all-domains run, so the 30-second default is the likely
  cause there, and for the six held-out samples that failed in the per-domain Haiku runs (none
  failed in the all-domains run). Three other public samples failed in the all-domains run under
  the 240-second limit. None of these runs recorded why. For Haiku on defects and security, prefer the
  all-domains rows. The two Sonnet defects runs had no failures.
- **Cost is the CLI's list-price figure**, which includes prompt caching between calls.
- **Samples are not human-reviewed.** A "missed" issue may be a label the model was right to ignore.
