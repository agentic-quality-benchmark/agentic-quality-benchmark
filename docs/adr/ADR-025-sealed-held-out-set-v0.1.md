# ADR-025: A Sealed Held-Out Set for v0.1

| Field | Value |
|-------|-------|
| **Decision ID** | ADR-025 |
| **Initiative** | A way to tell a tool that learned the job from one that learned the public samples |
| **Proposed By** | Dragan Spiridonov |
| **Date** | 2026-12-26 |
| **Status** | Accepted |
| **Amends** | ADR-015, ADR-019 |

---

## ADR (WH(Y) Statement format)

**In the context of** a corpus that is entirely public, an empty `corpus/held-out/` folder, and ADR-015, which designs the held-out set as an archive encrypted with `age`, split among maintainers with Shamir's scheme and opened under a two-person rule,

**facing** one maintainer, no held-out samples at all, and results that could not be checked against anything a tool had not been able to see,

**we decided for** the part of ADR-015 that one maintainer can run: the held-out samples are sealed into one encrypted file that lives in the public repository beside a public commitment, built by the corpus's own importers from material the public corpus does not use, with a command that runs a tool on the set and prints totals only,

**and neglected** (a) waiting for the full ADR-015 scheme, because key shares and a two-person rule need people who are not there yet, and in the meantime there was nothing; (b) a private repository, which ADR-015 already rejected; (c) `age` as the cipher, because it would be the harness's only external binary and Node's own AES-256-GCM does the same job for one key holder,

**to achieve** a first held-out measurement, a public record that fixes the set before any result is seen, and a set whose mix matches the public corpus so that a difference in score means something,

**accepting that** one key holder is a single point of loss and of trust, that the set is drawn from the same public datasets as the corpus, that it covers two domains, and that every run shows the samples to the tool under test.

---

## What is in the repository

| File | Content |
|---|---|
| `corpus/held-out/v0.1.sealed` | 415 samples, gzip then AES-256-GCM, with a random nonce |
| `corpus/held-out/v0.1.sealed.commitment.json` | Sample counts by domain and language, SHA-256 of the plain samples in a fixed order, SHA-256 of the sealed file, the date |

Plain held-out samples are never committed: `.gitignore` admits only those two kinds of file in
that folder. The key is 32 random bytes in a file the maintainer keeps outside any repository.

Opening the set checks it against the commitment and refuses a file that was changed or re-sealed.
Because the commitment is public and dated, the key holder can later show that the set was fixed
before a given result existed.

## How the set was built

1. **Candidates.** The importers were run with wider limits into an empty folder: more tasks per
   project from SWE-rebench V2, more bugs per project from BugsInPy, twice as many Juliet cases
   per weakness, every listed long-unchanged file, and more published security fixes. That gave
   1,467 candidates.
2. **Nothing public.** A candidate is dropped if a public sample has the same upstream source or
   any file with the same content. 642 were left.
3. **The public mix.** Of each kind of sample (domain, origin, clean or flawed) the set takes at
   most 0.55 times what the public corpus holds, and none of a kind the public corpus lacks.
4. **A choice nobody can guess.** Within a kind, candidates are taken in an order derived from
   the key (HMAC-SHA-256), so the key holder can repeat the choice and nobody else can predict it.

| Kind | Public | Held-out |
|---|---|---|
| Defects: SWE-rebench V2 bugs | 296 | 162 |
| Defects: BugsInPy bugs | 74 | 40 |
| Defects: Juliet, flawed / clean | 64 / 30 | 35 / 13 |
| Defects: long-unchanged files | 113 | 62 |
| Security: Juliet, flawed / clean | 143 / 19 | 78 / 10 |
| Security: published security fixes | 53 | 13 |
| Security: long-unchanged files | 21 | 2 |
| Written for AQB (all domains) | 380 | 0 |
| SWE-bench-Live bugs | 13 | 0 |

312 defects and 103 security samples, 87 of them clean. Languages: TypeScript 179, Java 138,
Python 48, Rust 44, Go 6.

## Comparing a public run with a held-out run

`aqb held-out-run --against <public results>` reports recall and fabrication rate on both sets,
the difference, and a two-proportion test. It flags a public score that is better than chance
explains (p < 0.05). The test treats issues as independent, which they are not quite, so it is a
guide and not a proof.

The two sets do not have exactly the same mix, and the mix alone moves a score. The `blind`
adapter, which never reads the code, shows by how much. On v0.1:

| Blind control | Public | Held-out | p |
|---|---|---|---|
| Defects, recall (any credit) | 49.4% | 43.0% | 0.10 |
| Security, recall (any credit) | 5.5% | 2.1% | 0.18 |

A tool's gap is read against these. An earlier draft of the set that ignored the mix gave the
blind control a gap with p = 0.006, which is why step 3 exists.

## What this does not do

- **It is not unseen code.** The held-out samples come from the same public datasets and public
  repositories. The set detects tuning to the AQB corpus; it says nothing about whether a model
  saw the underlying projects in training.
- **Two domains only.** No sample written for AQB is held out, so the twelve thin domains and the
  fabrication stress test have no held-out counterpart.
- **Thin where the public corpus is thin.** 13 published security fixes and 2 clean security
  files.
- **A run spends secrecy.** The tool under test is shown the files, and a hosted model's provider
  receives them. `held-out-run` keeps samples out of its own output and deletes its working copy,
  but it cannot control what the tool does.
- **One key, one person.** No key shares, no two-person rule, no audit log, no canary samples.
  Those parts of ADR-015 stand as the design for when there is more than one maintainer.
- **No leaderboard.** Nothing publishes held-out scores.

---

## Consequences

- New: `harness/src/heldout.ts`, `harness/src/cli/heldout-command.ts`, and the commands
  `held-out-keygen`, `held-out-select`, `held-out-seal`, `held-out-open`, `held-out-run`.
- README no longer says there is no held-out set; it says what the set covers.
- If the key is lost the set cannot be opened. It can be rebuilt from the same sources, but not
  as the same set, and the commitment would no longer be met.
- When the public corpus changes, the overlap check must be run again before the set is reused:
  a public import could take a sample that is held out.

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
| Amends | ADR-015 | Held-Out Corpus Security Model | Builds its single-maintainer subset; cipher differs |
| Amends | ADR-019 | v0.1 Corrections | The held-out folder is no longer empty |
| Depends on | ADR-009 | Corpus Data Sourcing | The importers that build both sets |
| Related | ADR-024 | Adapters in a Child Process | The held-out run uses the same isolation |

---

## References

| Reference ID | Title | Type | Location |
|--------------|-------|------|----------|
| REF-001 | Sealing, commitment, selection, comparison | Source Code | `harness/src/heldout.ts` |
| REF-002 | Commands | Source Code | `harness/src/cli/heldout-command.ts` |
| REF-003 | Tests | Tests | `harness/tests/heldout.test.ts` |
| REF-004 | Sealed set and commitment | Data | `corpus/held-out/` |
