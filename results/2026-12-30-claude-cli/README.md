# Haiku on defects and on security again, at the longer time limit

Run on 2026-12-30 with the `claude-cli` adapter (served model `claude-haiku-5-5`) at commit
`ab5ee79`, against the defects and security samples of corpus v0.1 and of the sealed held-out set
v0.4 (commitment `4678c7ec…558b8`). Those samples are the same as in the runs of 2026-12-29.

**Why again.** The four runs of 2026-12-29 with these names were started without `--concurrency`
and `--timeout`, so they ran 4 at a time with 30 seconds a sample, and ten samples failed. These
four ran with `--concurrency 8 --timeout 240000`, like every other run of that day. They replace
the Haiku per-domain rows in `results/2026-12-29-claude-cli/README.md`.

The adapter has a limit of its own of 180 seconds on one call, inside the 240 seconds. It is now
recorded in each file (`conditions.resources.call_timeout_ms`, `budget.adapter_call_timeout_ms`).
It applied to the 240-second runs of 2026-12-29 as well, which did not record it.

These are one run each of a plain prompt with no tools. They are not a ranking of anything.

## What ran

| File | Samples | Failed | Cost (list price) |
|---|---|---|---|
| `public-haiku-defects.json` | 608 public defects | 1 (unreadable reply) | $0.99 |
| `held-out-haiku-defects.json` | 312 held-out defects | 0 | $0.48 |
| `public-haiku-security.json` | 270 public security | 0 | $0.27 |
| `held-out-haiku-security.json` | 127 held-out security | 0 | $0.12 |

$1.85 in all. No sample timed out. The issues of the one failed sample count as missed.

```bash
npm run aqb -- run --adapter claude-cli --corpus ../corpus/v0.1 --domain defects|security \
    --concurrency 8 --timeout 240000 --format json
npm run aqb -- held-out-run --input ../corpus/held-out/v0.4.sealed --key <key file> \
    --adapter claude-cli --domain <same> --against <the public result file> \
    --concurrency 8 --timeout 240000 --format json
```

## Public against held-out

Issues found out of issues present, and clean files flagged out of clean files.

| Run | Recall, public | Recall, held-out | p | Clean files flagged, public | held-out | p |
|---|---|---|---|---|---|---|
| Haiku, defects | 34.3% (171 of 499) | 35.5% (89 of 251) | 0.75 | 59.2% of 147 | 56.0% of 75 | 0.65 |
| Haiku, security | 74.0% (171 of 231) | 78.6% (88 of 112) | 0.36 | 25.9% of 58 | 25.0% of 20 | 0.94 |

Neither run has higher recall on the public set, and no difference is beyond chance.

## Against the 30-second runs

| Run | Recall, public: 30 s | 240 s | Recall, held-out: 30 s | 240 s |
|---|---|---|---|---|
| Haiku, defects | 33.1% | 34.3% | 34.3% | 35.5% |
| Haiku, security | 73.2% | 74.0% | 82.1% | 78.6% |

The short limit cost about one point of recall on defects, where the ten failures were. The
security runs differ by more than their failures explain (none public, one held-out): that is
the run-to-run variation of the model, which the stability eval of 2026-12-29 measured. The
held-out security gap of the 30-second run (p = 0.07) did not repeat (p = 0.36).

## Public scores

Precision and recall give partial credit for a near miss, so recall is a little lower than the
found-or-not counts above.

| Run | Precision | Recall | Clean files flagged |
|---|---|---|---|
| Haiku, defects only | 0.147 | 0.299 | 59.2% of 147 |
| Haiku, security only | 0.558 | 0.686 | 25.9% of 58 |
