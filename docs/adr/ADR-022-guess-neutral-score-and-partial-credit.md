# ADR-022: Guess-Neutral Score and Partial Credit in Every Ratio

| Field | Value |
|-------|-------|
| **Decision ID** | ADR-022 |
| **Initiative** | A score that is zero for guessing, and one rule for partial matches |
| **Proposed By** | Mathew Beane (implemented in PR #7) |
| **Date** | 2026-12-24 |
| **Status** | Accepted |

---

## ADR (WH(Y) Statement format)

**In the context of** a matcher that accepts a finding within five lines of an issue, an umbrella rule that lets `logic-error` ground truth match any defect type (ADR-019), and samples that are mostly short single files,

**facing** two faults in the numbers: a tool that never reads the code still earns recall, so recall rewards volume; and a partial match counted as a whole detection in precision and recall while counting by its match score elsewhere,

**we decided for** (1) a guess-neutral score reported beside precision and recall, in which a correct finding earns 1 and a wrong one costs p / (1 − p), where p is the credit a blind guess earns on average in that domain, so that blind guessing has expected value zero; (2) a built-in `blind` adapter that makes those guesses, as the floor any tool must clear; and (3) partial matches counting by their match score in every precision and recall ratio, with denominators still counting one whole finding and one whole issue,

**and neglected** (a) tightening the matcher until guessing scores nothing, because line tolerance exists for honest reasons and no tolerance removes the effect on short files; (b) subtracting the blind baseline's recall from each tool's, because that ignores how many findings a tool spent to get there; (c) replacing precision and recall, because they stay the numbers other benchmarks report,

**to achieve** one number that cannot be raised by reporting more, a baseline that shows how much of a raw score is luck, and ratios that mean the same thing wherever they appear,

**accepting that** a guesser that knows the corpus still scores above zero, that p is measured on a public corpus, and that precision and recall are lower than before for any tool with partial matches and so are not comparable with results from before this change.

---

## The guess-neutral score

For each sample: `credit − (p / (1 − p)) × wrong`, where `credit` is the sum of match scores and
`wrong` is the number of findings minus that credit. A partial match is thereby split between
the two. The total is reported with the maximum (the number of issues in the samples attempted)
and their ratio.

**How p is measured.** Per domain, as the domain is shown to tools, over the whole corpus with
clean samples included, because a guesser cannot tell them apart. 200 seeded guesses per sample
for each of two strategies: a random single line, and the whole file. p is the better of the two.
The whole-file strategy matters because a range covering the file overlaps every multi-line issue
in it. The measurement is deterministic; the seed and trial count are recorded with the score.

A domain where every guess hits is left out of the score, since it cannot tell knowledge from
luck.

**What it shows on v0.1.** The `blind` adapter over all 807 samples:

| Measure | Value |
|---|---|
| Precision | 0.326 |
| Recall | 0.286 |
| Fabrication rate | 1.000 |
| Guess-neutral score | 6.2 of 922 (0.007) |

The blind hit rate in the defects domain is 0.46, mostly from the umbrella rule. That is the
price of the rule and it is now visible.

## Partial credit

`precision = credit / (matched + false positives)` and `recall = credit / (matched + missed)`,
in the aggregate, per domain, per difficulty, in the bootstrap and in the agentic phases. Before,
the numerator was the count of matches, so a finding with a match score of 0.4 counted as 1.

Each match now carries its `sample_id`, which the per-sample scoring needs.

---

## Consequences

- `Scorecard` and `AQBResult` gain `guess_neutral`. Terminal and Markdown output print one line.
- `aqb run --adapter blind` is the floor. A result at or below it carries no signal.
- Blind hit rates are measured once per corpus and process and cached, since a run would
  otherwise repeat the measurement (about 0.5 s on v0.1).
- Not done: a corpus-aware guesser scores above zero (reporting `logic-error` on Python defects
  scores 0.077); samples that errored are still left out of precision and recall.

---

## Status History

| Status | Approver | Date |
|--------|----------|------|
| Proposed | — | 2026-12-24 |
| Accepted | Dragan Spiridonov | 2026-12-26 |

---

## Dependencies

| Relationship | ADR | Title | Why |
|---|---|---|---|
| Amends | ADR-006 | Metrics & Scoring | Changes the numerator of precision and recall; adds a score |
| Depends on | ADR-005 | Matching Engine | Match scores are the credit |
| Depends on | ADR-019 | v0.1 Corrections | The umbrella rule and label redaction set the blind hit rate |
| Related | ADR-023 | Run Conditions | Salted sample ids stop a guesser looking samples up |

---

## References

| Reference ID | Title | Type | Location |
|--------------|-------|------|----------|
| REF-001 | Guess-neutral score | Source Code | `harness/src/guess-score.ts` |
| REF-002 | Blind adapter | Source Code | `harness/src/adapters/blind-adapter.ts` |
| REF-003 | Partial credit | Source Code | `harness/src/metrics.ts` (`creditOf`) |
| REF-004 | Tests | Tests | `harness/tests/guess-score.test.ts` |
