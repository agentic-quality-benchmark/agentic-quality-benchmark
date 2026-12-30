# ADR-023: Run Conditions and Comparison

| Field | Value |
|-------|-------|
| **Decision ID** | ADR-023 |
| **Initiative** | Record what each run was given; compare only runs given the same |
| **Proposed By** | Mathew Beane (implemented in PR #9); extended to the evals by Dragan Spiridonov |
| **Date** | 2026-12-24 |
| **Status** | Accepted |

---

## ADR (WH(Y) Statement format)

**In the context of** tools that differ in what they are granted (a shell, a test runner, network access, a token budget) and runs that differ in samples, time limit and harness version,

**facing** scores set side by side when the runs behind them were not given the same things, and sample ids that could be looked up because they were an unsalted hash of a public corpus,

**we decided for** recording the conditions of every run with its result, a `compare` command that refuses to print two results side by side when their conditions differ and flags what it could not check, sample ids salted per process, and the same record on the four evals of ADR-020,

**and neglected** (a) enforcing resource grants, because adapters run in the harness process and nothing can be enforced there (ADR-019); (b) comparing the model name, because the model is usually the thing being compared; (c) a warning without a refusal, because a table that prints is a table that gets quoted,

**to achieve** comparisons that state their footing, and a record from which a run can be repeated,

**accepting that** resources are self-declared and unverified, that a tool which declares nothing can only ever compare as "not verified", and that isolation is recorded as `in-process` for every run until a container runner exists.

---

## What a run records

| Field | Content |
|---|---|
| `information` | The fields of a sample a tool is shown, and a hash of the issue-type vocabulary and shown content |
| `samples` | Counts and hashes of the samples selected and of those scored |
| `resources` | What the adapter declares through `declareResources()`: tools, network, token budget, model, and its own time limit on one call (`call_timeout_ms`, added 2026-12-30). Null when it declares nothing |
| `budget` | Time limit per sample, concurrency, and retries after a transient error (absent on older records, where it was 0) |
| `grader` | Harness version, and a hash of the matcher settings and of its results on fixed probes |
| `isolation` | `in-process`: adapter code can read the corpus |

The grader hash covers what the grader does, not only its settings: it scores a fixed set of near
misses, so a change to the matching or metric rules changes the hash.

## Comparison

`aqb compare --input a.json --against b.json` reports one of three states:

| State | Meaning | Outcome |
|---|---|---|
| equal | Everything recorded matches and both tools declared their resources | Table printed |
| not verified | Nothing differs, but something was not declared or not recorded | Table printed under a warning |
| unequal | Something differs; each difference is named | Refused, exit code 5. `--allow-unequal` prints under a warning |

The model name is recorded and not compared. The adapter's own call limit is compared when both runs declare it; when one does not, the comparison is "not verified". The limit applies inside the per-sample time limit, so the shorter of the two is the real one.

## Sample ids

A tool sees an opaque id. It is now an HMAC of the corpus id under a salt drawn new in each
process, so it is stable within a run and cannot be tabulated in advance.

## The evals

`paired`, `stability`, `residual` and `receipt` write the same `conditions` and `coverage`
(ADR-021) with their JSON result, and add:

| Field | Content |
|---|---|
| `eval`, `parameters` | Which eval, and the settings that change what it measures (runs, order seed) |
| `tools` | Each tool with its version and declared resources |
| `inputs_digest` | Hash of what the eval shows beyond a sample's ordinary view: the fixed files and the problem statement |
| `selected_ids`, `errored_ids` | The samples the eval ran on, and those left out because a call failed |

`compare` reads these files. It refuses two different evals, different settings, or different
fixed files, on top of the checks above, and it will not compare an eval result with a detection
run. A panel has no single grant, so a `residual` result records each reviewer's resources under
`tools` and compares as "not verified".

## The model that was served

An adapter is asked for a model by name or alias; what the provider serves can differ and can
change under the same alias. `getUsage()` may now return `served_models`, and results record it.
The `claude-cli` adapter fills it from the model ids the CLI reports usage for. Other adapters
leave it out, and the result says "not reported".

---

## Consequences

- `AQBResult`, `Scorecard` and leaderboard entries gain `conditions`.
- The adapter contract gains optional `declareResources()`. The built-in adapters declare.
- Results written before this change have no conditions and compare as "not verified".
- Opaque ids differ between processes, so findings saved from one run cannot be matched to
  samples by id in another.
- Not done: enforcement of any grant; a container runner; `llm-raw` still turns API errors into
  empty findings.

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
| Depends on | ADR-019 | v0.1 Corrections | No isolation is why grants are declared and not enforced |
| Amends | ADR-011 | Leaderboard | Entries carry conditions; ranks across unequal conditions are flagged |
| Amends | ADR-004 | Adapter Layer | Adds `declareResources()` and `served_models` |
| Related | ADR-020 | Evals Beyond a Single Run | The evals record conditions |
| Related | ADR-021 | Scorecard Coverage | Recorded beside conditions |
| Related | ADR-010 | Docker Isolation | The runner that would let grants be enforced |

---

## References

| Reference ID | Title | Type | Location |
|--------------|-------|------|----------|
| REF-001 | Conditions | Source Code | `harness/src/conditions.ts` |
| REF-002 | Compare command | Source Code | `harness/src/cli/compare.ts` |
| REF-003 | Eval run record | Source Code | `harness/src/evals/record.ts` |
| REF-004 | Salted ids | Source Code | `harness/src/redact.ts` |
| REF-005 | Tests | Tests | `harness/tests/conditions.test.ts`, `harness/tests/evals.test.ts` |
