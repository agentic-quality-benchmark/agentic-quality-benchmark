# First run of Agentic QE: the security scan of `aqe` 3.16.1

Run on 2026-12-26 against the security domain of corpus v0.1 as it stands with 1,206 samples
(270 in the security domain), with the `aqe` adapter (`harness/src/adapters/aqe-adapter.ts`) in a
child process. `security.json` beside this file is the raw result.

```bash
npm run aqb -- run --adapter aqe --corpus ../corpus/v0.1 --domain security --concurrency 4 --timeout 60000
```

The adapter runs `aqe security --sast` on each sample. That is AQE's built-in pattern rules, with
no model: zero tokens, zero cost, 17 seconds for the domain. Semgrep was not installed, so only
the built-in rules ran. This measures one capability of AQE, not its model-backed agents.

| | |
|---|---|
| Samples the scan analysed | 40 of 270 |
| Samples it could not read | 230: the built-in rules read JavaScript and TypeScript only |
| Findings | 34: 3 matched a labelled issue, 31 did not |
| Precision | 0.088 |
| Recall | 0.013 (3 of 235 issues; the issues of unread samples count as missed) |
| Clean samples it read | 13, with findings on 3 |

Read with care:

- **Most of the domain is Java.** 162 of the 270 samples are Juliet Java, which this scan does
  not read. The recall figure is mostly a statement about language coverage.
- **A finding that matches no label is not always wrong.** On the files from published security
  fixes only the published weakness is labelled, so a true report of another one counts as a
  false positive here.
- **One run of a deterministic tool.** Running it again gives the same findings.
