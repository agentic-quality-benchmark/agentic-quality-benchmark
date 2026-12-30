# AQB: Agentic Quality Benchmark

Instructions for coding agents (Codex and others) working in this repository.
Claude Code reads `CLAUDE.md`; keep the two consistent when a shared rule changes.

## What this project is

A benchmark for AI quality-engineering agents: do they find the defects that are there, and do
they keep quiet when nothing is wrong? It has two parts:

- **Harness**: `harness/`, the TypeScript ESM package `@aqb/harness` with the `aqb` CLI (Node >= 20)
- **Corpus**: `corpus/v0.1/`, labelled samples in 14 QE domains plus `fabrication-stress-test`

The README section "What is and is not here" is the record of what exists: sample counts, limits
and unimplemented features. Check it before stating a number. `docs/proposal.md` and the earlier
ADRs describe targets, some of them unmet.

## Commands

There is no root `package.json`. Run everything from `harness/`:

```bash
cd harness
npm ci
npm run build             # tsc, writes dist/
npm run lint              # eslint src/
npm test                  # vitest run (single pass)
npx vitest run tests/matcher.test.ts   # one file
npm run validate-corpus   # checks ../corpus/v0.1/
npm run aqb -- run --adapter blind --corpus ../corpus/v0.1 --domain defects --limit 20
npm run aqb -- --help     # all commands
```

Do not use `npm run test:watch` in automation; it does not exit.

Before calling harness work done, run build, lint and tests. After any change under `corpus/`,
also run `validate-corpus`. CI runs the same checks and compares the sample count with
`corpus/v0.1/manifest.json`.

Adapters backed by a hosted model (`claude-cli`, for example) spend money and send samples to a
provider. Do not run them unless asked, and use `--limit` when you do.

## Layout

| Path | Contents |
|------|----------|
| `harness/src/types.ts`, `schemas.ts` | Public types and validation |
| `harness/src/runner.ts` | Runs an adapter over samples |
| `harness/src/matcher.ts`, `metrics.ts`, `scorecard.ts` | Scoring |
| `harness/src/redact.ts` | Removes labels before an adapter sees a sample |
| `harness/src/adapters/` | Tool adapters; `builtin.ts` resolves names |
| `harness/src/evals/` | `paired`, `stability`, `residual`, `receipt` |
| `harness/src/agentic/` | Multi-phase agentic protocol |
| `harness/src/importers/` | Build samples from external datasets |
| `harness/src/corpus/` | Corpus loading and validation |
| `harness/tests/` | Vitest tests |
| `corpus/v0.1/SOURCES.md` | Origin, licence and rebuild steps for samples |
| `corpus/held-out/` | Sealed held-out set and its public commitment |
| `docs/adr/` | Architecture decisions |
| `results/` | Published evaluation results |

## Rules that protect the benchmark

- **Never invent data.** No made-up samples, labels, scores, reviews or test results. Report a
  check you did not run as not run.
- **Do not claim human review.** `human_verified: true` needs two named people who checked the
  labels. An agent's review does not count.
- **Labels never reach an adapter.** `analyze()` gets an `AdapterSample`: an opaque id, domain,
  language and files. Do not pass it ground truth, category, difficulty or metadata.
- **Failures are not empty results.** An adapter must throw when its tool fails. Returning `[]`
  is scored as "found nothing".
- **Unknown cost is not zero.** Leave usage unreported if the tool does not provide it.
- **Keep the held-out set sealed.** Do not open it, run tools on it, or write its key or contents
  anywhere without explicit instruction. Only `*.sealed` and `*.sealed.commitment.json` files
  may be committed.
- **Scoring changes affect every published number.** Changes to the matcher, metrics or issue
  types need tests and an explanation. `harness/tests/controls.test.ts` pins what scores mean;
  do not loosen it to make a change pass.
- **Respect licences.** Imported code needs its SPDX licence in `metadata.license`.
- Do not delete or bulk-rewrite `corpus/` or `*.db` files without confirmation and a backup.

## Code conventions

- Strict bounded contexts (ADR-001), typed public interfaces, input validation at boundaries
- Files under 500 lines; several are close, so check before adding to one
- Relative imports use the `.js` extension (ESM)
- Prefer test-first with mocked collaborators; put tests in `harness/tests/`
- Sanitize file paths; never commit secrets, `.env` files or real credentials in samples
- Edit existing files where possible; no working files in the repository root and no new
  documentation unless asked

**Adding an adapter:** implement `AQBToolAdapter` in `harness/src/adapters/`, register it in
`builtin.ts` and add tests. `claude-cli-adapter.ts` is a complete example. A finding's `category`
must name the ground-truth issue type, an alias or the same CWE; see `DOMAIN_ISSUE_TYPES`.

**ADRs:** use the WH(Y) format of ADR-001. ADR-019 records where v0.1 differs from ADR-002 to
ADR-010, so read it alongside them.

## Git

Do not commit, push, merge or publish unless asked. Keep one logical change per PR. Do not add a
`Co-Authored-By` trailer unless the user or repository configuration authorizes it.

## Agent tooling

Both tools are optional development aids. Neither replaces running the checks above.

- **Agentic QE** (`aqe`, MCP server `agentic-qe`): test generation, coverage and quality analysis.
  Call `fleet_init` before other fleet tools. Data is in `.agentic-qe/`; do not delete it.
  AQE is also a tool this benchmark evaluates (`aqe` adapter), so its opinion of its own results
  is not evidence.
- **Ruflo** (`npx ruflo@latest`): memory, routing and multi-agent coordination. A coordination
  call only records work, so carry on with the implementation after it.

```bash
npx ruflo@latest memory search --query "matcher scoring" --namespace patterns
npx ruflo@latest memory store --key "name" --value "what was learned" --namespace patterns
```

Work alone on small or single-module changes. Use several agents only for independent pieces,
with one writer per worktree and one owner for shared files such as `types.ts`,
`package-lock.json` and `manifest.json`.

### Codex skills (`.agents/skills/`)

| Skill | Use for |
|-------|---------|
| `$aqe-plan-quality` | Risk-based test plan for a change |
| `$aqe-plan-work` | Phased plan for complex, multi-part work |
| `$aqe-research` | Evidence-first technical research |
| `$aqe-review-quality` | Code review with a PASS / CONDITIONAL / FAIL verdict |
| `$aqe-test-change` | Write and run tests for a change |
| `$swarm-orchestration`, `$memory-management`, `$sparc-methodology`, `$security-audit` | Ruflo workflows |

### Antigravity

The Agentic QE workspace plugin is in `.agents/plugins/agentic-qe/` (MCP server, hooks, agents,
skills and its own `rules/AGENTS.md`).

### Precedence

The skills, the plugin and the AQE block below are generated, and parts of them are written for
other repositories. Where they differ from the sections above, this file's commands, rules and
conventions win. In particular, the gate for finished work is build, lint, tests and
`validate-corpus`, not a `quality_assess` score.

<!-- BEGIN AGENTIC-QE CODEX -->
# Agentic QE

Preserve project data, especially .agentic-qe/memory.db. Read affected code and tests before editing, validate inputs at system boundaries, and run focused checks before broader gates. Discover AQE tools and skills from their live schemas.
<!-- END AGENTIC-QE CODEX -->
