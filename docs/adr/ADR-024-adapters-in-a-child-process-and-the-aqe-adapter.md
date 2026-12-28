# ADR-024: Adapters Run in a Child Process; the AQE Adapter

| Field | Value |
|-------|-------|
| **Decision ID** | ADR-024 |
| **Initiative** | A faulty adapter fails its sample, not the run |
| **Proposed By** | Dragan Spiridonov |
| **Date** | 2026-12-26 |
| **Status** | Accepted |
| **Amends** | ADR-004, ADR-010, ADR-019, ADR-023 |

---

## ADR (WH(Y) Statement format)

**In the context of** a harness that loaded every adapter into its own process (ADR-019 recorded this as "no isolation"), and an AQE adapter that existed only as a stub,

**facing** adapters that are other people's code: one that throws outside a promise, calls `process.exit()`, runs out of memory or never yields ended the whole run and lost every result so far, and the per-sample time limit could stop waiting for a call but could not stop the call,

**we decided for** running each adapter in a child process of its own by default, with the adapter's calls forwarded over the process channel, and for a real AQE adapter that runs the `aqe` command-line tool's security scan,

**and neglected** (a) the container runner of ADR-010, because it needs Docker on every machine and an image per tool, and nothing in v0.1 could have used it; (b) worker threads, because a thread that never yields can be terminated but `process.exit()` in a thread still ends the process on some paths and memory is shared; (c) driving AQE through its MCP server or its model-backed agents, because none of those tools reviews a file and reports defects at lines, and an agent run costs money per sample,

**to achieve** runs that finish whatever one adapter does, a time limit that ends the call it limits, and a first real measurement of AQE on the benchmark,

**accepting that** a child process is isolation from faults and not from cheating (it can read every file the harness can, the corpus with its ground truth included), that an adapter which keeps memory between samples keeps it per child and must be run with a concurrency of 1, and that the AQE adapter covers one capability of AQE.

---

## Child process

`aqb run` and the four evals start the adapter named by `--adapter` in a child process.
`--in-process` keeps the old behaviour. Adapters registered in code (tests, library use) run where
they were registered.

- One child serves one call at a time. With a concurrency of N, up to N children run.
- A child that ends (crash, `process.exit()`, signal) fails the call it was serving with
  `adapter process ended (...)`. That sample is scored as failed, as any error is. The next call
  starts a new child.
- A call over the run's time limit has its child killed. The limit is the run's `--timeout`.
- Before each sample the harness waits until a child is free (`ready()`), and only then starts
  the sample's clock. Without that, the time to restart a child after a crash was charged to the
  next sample, which could then time out through no fault of its own.
- The adapter's name, version, declared resources and usage cross the channel. Version and
  resources are refreshed after every call, because some adapters learn them in `setup()`. Usage
  is summed over children, those that have ended included.
- What the adapter prints to standard output goes to the harness's standard error, so
  `--format json` output stays clean.
- An error the adapter marked as transient or not keeps that mark, so retries behave as before.

The run conditions (ADR-023) record `isolation` as `child-process` or `in-process`, and
`aqb compare` treats the two as different conditions.

Measured on the `blind` adapter over one domain: the scores of a child-process run and an
in-process run are identical; a child adds about 8 ms per call.

## AQE adapter

`--adapter aqe` writes each sample's files to an empty directory and runs
`aqe security --sast --format json` on it. The scan is AQE's built-in pattern rules, plus Semgrep
when it is installed; the engines that ran are recorded in the run's resources. It uses no model:
zero tokens, zero cost, and the same answer every time.

Two cases are errors of the sample, not empty reviews:

- **A domain other than security.** The scan does not review it.
- **No file analysed.** The built-in rules read JavaScript and TypeScript only. The scan's own
  evidence says which files it analysed; a sample with none is not counted as reviewed.

"No findings" in either case would give an unread file the score of a clean review.

First run, AQE 3.16.1 on the security domain of the 1,206-sample corpus (2026-12-26): 40 of 270
samples analysed, 230 failed as unsupported language. 34 findings, 3 of them matching a labelled
issue: precision 0.088, recall 0.013 with the failed samples' issues counted as missed, findings
on 3 of the 13 clean samples it read. The raw result is in `results/2026-12-26-aqe/`.

---

## Consequences

- New: `harness/src/adapters/process-adapter.ts`, `process-host.ts`; `aqe-adapter.ts` rewritten.
- `AQBToolAdapter` gains an optional `isolation` field, set by the harness.
- README no longer says "no isolation"; it says what the child process does and does not do.
- ADR-010's container runner stays unbuilt. It is still the design if isolation from cheating is
  wanted.
- Not done: no memory limit on the child; no adapter for AQE's test generation, coverage or
  model-backed agents.

---

## Status History

| Status | Approver | Date |
|--------|----------|------|
| Proposed | Dragan Spiridonov | 2026-12-26 |
| Accepted | Dragan Spiridonov | 2026-12-28 |

---

## Dependencies

| Relationship | ADR | Title | Why |
|---|---|---|---|
| Amends | ADR-004 | Adapter Layer | Where an adapter runs |
| Amends | ADR-010 | Docker Isolation | Fault isolation without containers |
| Amends | ADR-019 | v0.1 Corrections | "No isolation" is no longer the whole story |
| Amends | ADR-023 | Run Conditions | `isolation` has a second value |

---

## References

| Reference ID | Title | Type | Location |
|--------------|-------|------|----------|
| REF-001 | Process adapter | Source Code | `harness/src/adapters/process-adapter.ts` |
| REF-002 | Child-process host | Source Code | `harness/src/adapters/process-host.ts` |
| REF-003 | AQE adapter | Source Code | `harness/src/adapters/aqe-adapter.ts` |
| REF-004 | Tests | Tests | `harness/tests/process-adapter.test.ts`, `harness/tests/aqe-adapter.test.ts` |
