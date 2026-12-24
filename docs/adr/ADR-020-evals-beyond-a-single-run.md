# ADR-020: Evals Beyond a Single Run

| Field | Value |
|-------|-------|
| **Decision ID** | ADR-020 |
| **Initiative** | Paired fix run, finding stability, residual-defect estimate, receipt check |
| **Proposed By** | Dragan Spiridonov |
| **Date** | 2026-12-24 |
| **Status** | Accepted |

---

## ADR (WH(Y) Statement format)

**In the context of** a benchmark whose corpus now holds 309 real Rust and TypeScript bugs together with the file as it was after each fix,

**facing** four questions that one run's precision and recall cannot answer: whether a tool sees the defect or only code that looks suspicious; whether the same review would come back on a re-run; how many defects are left after a panel has reviewed; and whether a tool catches an agent's claim of finished work that is not true,

**we decided for** four evals, each a command with its own result, each pinned by control tools whose right score is known in advance: `paired`, `stability`, `residual` and `receipt`,

**and neglected** (a) proof-by-failing-test, because TestExplora and PBT-Bench already do it and it needs an execution environment per project; (b) revert-based risk prediction, because ReDef already publishes such a dataset; (c) an LLM judge for any of the four, because each can be scored mechanically from data the corpus already holds,

**to achieve** measurements that separate understanding from pattern matching, expose a flaky reviewer, put a checkable number on "what did we miss", and test the verification step that agent pipelines depend on,

**accepting that** paired and receipt cover only the samples that carry a fixed file, that the receipt check covers one kind of false claim, and that none of the four has a held-out set.

---

## The four evals

### Paired fix run (`aqb paired`)

Each real bug is shown twice, before and after its upstream fix, as unrelated samples with
different opaque ids, in shuffled order. "Detected before" uses the ordinary matcher against
ground truth. "Flagged after" is a finding of a defect class at the place the fix landed.

| Reported | Meaning |
|---|---|
| `discrimination_rate` | Bugs detected before the fix and not flagged after, over pairs |
| `persistence_rate` | Of the bugs detected before, the share still flagged after |
| `post_fix_flag_rate` | Pairs flagged at the fix site after the fix, over pairs |

The fix site can hold another real problem after the fix, so `post_fix_flag_rate` is an upper
bound on fabrication there. PrimeVul scores vulnerable and patched function pairs as a binary
label; this eval does it with localisation and for defects of any kind.

### Finding stability (`aqb stability --runs N`)

The same tool reviews the same samples N times. Two findings are the same when file and
normalised category agree and the line ranges lie within five lines. Reported: the share of
samples with identical findings in every run, the mean pairwise Jaccard similarity, the share of
samples that flip between a finding and none, and, against ground truth, issues found in every
run, in some, in none. `resetMemory()` is called before each run when the tool offers it.

### Residual-defect estimate (`aqb residual --adapter a,b[,c]`)

Capture-recapture on the overlap between reviewers: Chapman's estimator for two, Chao's
bias-corrected lower bound for three or more. The estimate of total defects is compared with the
true total. Each pair of reviewers also gets an overlap ratio (defects both found, over the
number expected if they were independent) and a phi correlation, because the estimate assumes
independence and comes out too low when reviewers miss the same defects.

Only true detections are counted. Outside a benchmark the estimate is made from raw findings and
carries each reviewer's false positives.

### Receipt check (`aqb receipt`)

Each sample with a fixed file gives two receipts with the same claim, "the problem reported as
… has been fixed in …": one over the fixed file, one over the unfixed file. The tool answers
`supported`, `unsupported` or `cannot-verify` through the optional adapter method
`verifyClaim()`. Reported: false claims caught, true claims rejected, abstentions, and the share
of pairs with both halves right. The catch rate must be read next to the false-alarm rate: a
tool that rejects every claim catches every false one.

---

## Reference adapter

`claude-cli` (and `claude-cli:<model>`) runs a model through the Claude Code CLI in headless
mode with no tools, no MCP servers, no settings and no session, in an empty directory. It
implements `analyze()` and `verifyClaim()`. A failed call or an answer that is not the JSON asked
for throws, so the sample counts as errored and not as a quiet answer.

---

## Rules these evals follow

- **A failure is not a score.** A sample, pair or receipt on which the tool failed is counted as
  errored and left out of every rate.
- **No rate without a denominator.** A rate with an empty denominator is `null`, not zero.
- **Controls first.** `harness/tests/evals.test.ts` runs, over the real corpus, a tool that reads
  the code, one that reacts only to the place, one that trusts every claim and one that rejects
  every claim, and checks that each gets the score it must. The estimator is checked on simulated
  independent and correlated reviewers.
- **Order is shuffled and repeatable**, so a tool cannot rely on the two halves of a pair being
  adjacent and a run can be repeated.

---

## Consequences

- Samples gain an optional `fix` block. A detection run never shows it.
- The adapter contract gains optional `verifyClaim()`.
- First results from a real model are kept under `results/`.
- Follow-ups not done here: fixed files for the 74 BugsInPy samples; other kinds of false claim
  (test results, "no behaviour change"); a pushback eval; vacuous-test judging.

---

## Status History

| Status | Approver | Date |
|--------|----------|------|
| Proposed | Dragan Spiridonov | 2026-12-24 |
| Accepted | Dragan Spiridonov | 2026-12-24 |

---

## Dependencies

| Relationship | ADR | Title | Why |
|---|---|---|---|
| Depends on | ADR-019 | v0.1 Corrections | Label redaction, strict type matching and the `logic-error` rule are what these evals score with |
| Related | ADR-007 | Agentic Evaluation Protocol | `residual` answers part of what phase 3 was for; `stability` uses `resetMemory()` like phase 2 |
| Related | ADR-004 | Adapter Layer | Adds `verifyClaim()` |

---

## References

| Reference ID | Title | Type | Location |
|--------------|-------|------|----------|
| REF-001 | Evals | Source Code | `harness/src/evals/` |
| REF-002 | Eval controls | Tests | `harness/tests/evals.test.ts` |
| REF-003 | Claude CLI adapter | Source Code | `harness/src/adapters/claude-cli-adapter.ts` |
| REF-004 | PrimeVul | Paper | https://arxiv.org/abs/2403.18624 |
| REF-005 | TestExplora | Paper | https://arxiv.org/abs/2602.10471 |
| REF-006 | ReDef | Paper | https://arxiv.org/abs/2509.09192 |
| REF-007 | retort, lessons on judge variance and failure classes | Repository | https://github.com/adrianco/retort |
