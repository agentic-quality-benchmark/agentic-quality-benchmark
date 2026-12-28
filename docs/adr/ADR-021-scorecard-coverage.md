# ADR-021: Scorecard Coverage

| Field | Value |
|-------|-------|
| **Decision ID** | ADR-021 |
| **Initiative** | Every result states what it covered and whether that is complete |
| **Proposed By** | Mathew Beane (implemented in PR #8) |
| **Date** | 2026-12-24 |
| **Status** | Accepted |

---

## ADR (WH(Y) Statement format)

**In the context of** a corpus that holds 807 of a planned 1,680 samples, where a run can be limited to one domain or to the first N samples, and where samples that raise an error or time out are left out of the score,

**facing** results that looked the same whether they came from the whole corpus or from twelve samples of one domain, so that a score could be read as speaking for more than it measured,

**we decided for** a coverage block on every scorecard and every eval result: the samples evaluated, failed and not selected by id; the count per domain, category and language; and a verdict of `complete` or `INCOMPLETE` with one reason per gap, measured against the corpus manifest's targets,

**and neglected** (a) a single coverage percentage, because it hides which domain or language is thin; (b) refusing to score an incomplete run, because partial runs are how tools are developed and the label is enough; (c) measuring against the samples present and not the manifest, because that would call today's corpus complete,

**to achieve** results that cannot be quoted without their scope, and a standing, visible statement of how far the corpus is from its plan,

**accepting that** every v0.1 result is marked incomplete until the corpus meets its targets, and that the ids of all samples not selected make the JSON output long.

---

## What is recorded

| Field | Content |
|---|---|
| `complete`, `incomplete_reasons` | The verdict and one line per reason |
| `samples` | `in_corpus`, and the ids `evaluated`, `failed`, `not_selected` |
| `domains` | Samples evaluated per domain, with the manifest target |
| `categories`, `categories_not_covered` | Samples per `domain/category`; manifest categories with none |
| `languages` | Samples, share and manifest target share per language |

A run is incomplete when any of these holds: no sample was evaluated; a selected sample failed or
timed out; a corpus sample was not selected; the corpus or the manifest was not supplied; a
manifest domain is below its sample target; a manifest category has no sample; a language is
below its manifest share.

A sample that failed is listed as failed and is not counted as evaluated. Its issues are counted
as missed in precision, recall and every breakdown, so a tool cannot raise its score by failing on
hard samples. A leaderboard entry carries the verdict and the failed and not-selected counts.

## The manifest is the yardstick

`corpus/v0.1/manifest.json` carries the targets: samples per domain, the categories of each
domain, a total, and a share per language. When the manifest has an `other` share, a language it
does not name is counted there; without one, such a language is listed by name with no target.

This ADR also names Rust in the manifest. The 109 Rust bugs imported in December were counted as
`other`, which made `other` look over target and hid that Rust is a seventh of the corpus. The
shares are now TypeScript 35%, Python 25%, Java 15%, Go 15%, Rust 10%. Rust takes the ten points
that `other` held, and no other target moves. The 20 samples whose language is `other` (documents
and mixed files) are listed without a target. A test fails if a language holding a twentieth of
the corpus is not named.

## Evals

The four evals of ADR-020 record coverage in the same shape. Their selection is narrower than a
detection run's (paired and receipt use only samples with a fixed file), so their coverage states
that directly.

---

## Consequences

- `Scorecard` and `AQBResult` gain `coverage`. Terminal and Markdown output print it.
- Phase 1 of the agentic protocol reports its failed samples through it.
- On v0.1 a full run reported: 14 of 15 domains below target (807 of 1,680 samples),
  `visual-regression/screenshot-mismatch` not covered, and TypeScript, Python and Go below their
  shares. Since 2026-12-25 the corpus holds 1,104 samples and every category is covered.
- Not done: leaderboard entries do not carry the incomplete flag.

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
| Depends on | ADR-002 | Corpus Aggregate Design | The manifest and its targets |
| Depends on | ADR-016 | Error Handling | Failed samples are what coverage lists |
| Related | ADR-020 | Evals Beyond a Single Run | The evals record coverage too |
| Related | ADR-023 | Run Conditions | Conditions say what a run was given; coverage says what it reached |

---

## References

| Reference ID | Title | Type | Location |
|--------------|-------|------|----------|
| REF-001 | Coverage | Source Code | `harness/src/coverage.ts` |
| REF-002 | Coverage tests | Tests | `harness/tests/coverage.test.ts` |
| REF-003 | Eval run record | Source Code | `harness/src/evals/record.ts` |
| REF-004 | Corpus manifest | Data | `corpus/v0.1/manifest.json` |
