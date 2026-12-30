# ADR-026: Other Accepted Places for an Issue, and Link Following as a Related Type

| Field | Value |
|-------|-------|
| **Decision ID** | ADR-026 |
| **Initiative** | Score a correct report as correct when one weakness can honestly be pointed at in more than one place |
| **Proposed By** | Dragan Spiridonov |
| **Date** | 2026-12-30 |
| **Status** | Proposed |
| **Amends** | ADR-005, ADR-022 |

---

## ADR (WH(Y) Statement format)

**In the context of** a matcher (ADR-005) that credits a finding by how near it is to the one location of a labelled issue, and labels that had grown to ranges of three or more lines to cover every place a reviewer might point at,

**facing** two faults that pulled in opposite directions: a wide label gave no credit to a finding on the one line at fault, and a narrow label scored a correct report at the other end of the same flow (the call that finally opens the file, the use of an unchecked value) as a false positive,

**we decided for** one-line labels with an optional list of other accepted places on each issue (`also_at`), where a finding near any listed place matches the issue and the issue is still credited once, and for treating link following (CWE-59) as related to path traversal, not the same,

**and neglected** (a) wide range labels, which is what was there and what failed; (b) listing each place as its own issue, which counts one weakness several times and punishes a tool that reports it once; (c) a larger line tolerance for every issue, which gives credit for reports that are simply near; (d) mapping CWE-59 to CWE-22 as the importers do for CWE-23 and CWE-36, because following a link and escaping a directory by `../` are different weaknesses with different fixes,

**to achieve** credit for the exact line, no penalty for an honest report at another end of the same weakness, and no extra credit for reporting both,

**accepting that** the listed places are a judgement made by a language model, not by a person; that a place in a file the sample does not show cannot be listed; and that a tool reporting two places of one issue gets one match and one false positive.

---

## Other accepted places (`also_at`)

**The field.** An issue in `ground_truth.issues` may carry `also_at`, a list of locations in the
same shape as `location` (`file`, `line_start`, `line_end`). The issue's own `location` stays the
one line a careful reviewer would point at.

**What goes in it.** A place where reporting the same issue is honest:

- the other end of a mismatch (the check and the call it should guard);
- the call that uses an unchecked value;
- the declaration and the use;
- the enclosing block, where a tool reports the whole function or test.

A place where a *different* weakness sits does not go in it: that is another issue, or none.

**How the matcher uses it** (`harness/src/matcher.ts`, `placeScore`). The location score of a
finding against an issue is the best score over the issue's own location and every place in
`also_at`. A place in another file than the finding's is skipped. Everything after that is
unchanged: the type score, the full and partial thresholds, and the rule that each issue is
matched to at most one finding.

**One credit per issue.** A tool that reports both the check and the call gets one match and one
false positive. The alternative, absorbing the second report, would let a tool raise its precision
by repeating itself; ADR-022 already takes the view that a score must not rise with the number of
reports.

**What the validator enforces** (`harness/src/corpus/rules.ts`):

- `also_at`, when present, is a non-empty list;
- each place has a file, and a line range that starts at 1 or later;
- no place repeats the issue's own location.

**Where it is used now.** In the public corpus, 480 of the 1,191 issues list other places, 1,129
places in all, in 292 samples. The security domain, the twelve model-written domains and the
security-fix samples were each read for such places by a language model; the record of each
pass, and of which were checked by a second model, is in `corpus/v0.1/SOURCES.md`. The held-out set had the same readings, so a
gap between the two sets is not an effect of the labels (ADR-025).

**What it does not fix.**

- A sample shows some files of a project. A place in a file that is not shown cannot be listed,
  and a report there cannot be made.
- The file may hold a weakness the label does not cover. A correct report of it still counts
  against the tool.
- No person has reviewed any list.

## Link following (CWE-59)

One imported advisory (path traversal 425) lists both path traversal (CWE-22) and link following
(CWE-59). A tool that names the weakness "symlink following" at the labelled line is not wrong.

**The decision.** CWE-59 is in the matcher's `file` group beside CWE-22
(`harness/src/category-normalizer.ts`), with the names `link-following` and `symlink-following`
(`harness/src/cwe-taxonomy.ts`). Two types in one group score 0.4 for type, against 1.0 for the
same type and 0.8 for two names of one CWE. So a link-following finding at a path traversal label
is a partial match, never a full one.

**Why not the same type.** The importers fold CWE-23 and CWE-36 into CWE-22 because they are kinds
of path traversal. CWE-59 is not: the path is inside the allowed directory and the link leads out
of it. A fix for one does not fix the other. Scoring them as equal would give full credit for
naming a different weakness.

**The cost.** Sample 425 is the weakest fit among the security-fix samples, and
`corpus/v0.1/SOURCES.md` says so. A tool that describes it only as link following earns partial
credit there.

## Effect on results

- Results made before a sample gained its places are not comparable with later ones. The run
  conditions (ADR-023) hold a hash of the selected samples with their ground truth, so adding a
  place changes it and `aqb compare` reports the two runs as unequal.

## Open

- Human review of the lists, with the rest of the corpus review.
- Whether a second report at a listed place should be neutral (neither match nor false positive).
  It is a false positive today; changing that needs its own decision, because it changes every
  precision number.
