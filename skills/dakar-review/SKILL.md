---
name: dakar-review
description:
  Run Dakar's budgeted, routed code review over the unreviewed commits on a
  branch using the dakar-review CLI. Use when asked to review a branch with
  Dakar, run or tune dakar-review, replay a pinned Dakar evaluation, choose a
  review budget, or interpret Dakar output (SARIF, findings, admission
  refusals, Luna downgrades, deferrals, or incomplete coverage).
---

# dakar-review

Dakar reviews the commits on a branch that have not already been reviewed,
using a deterministic, budgeted fan-out of model calls: bounded "finder" packs
on the Luna Flex lane produce candidate findings, and a single Terra Flex audit
call accepts or discards each candidate. The result is one JSON object on
stdout with a SARIF evidence document, a Markdown report, and a full cost
ledger. Dakar is not a linter: it spends budget on semantic correctness,
security, behavioural regressions, and missing context, not formatting.

Root `AGENTS.md` text is read from the trusted `--base` commit, and the pi
agents run with `--no-context-files`, so a branch cannot supply instructions
through the trusted text or the agent runtime. CodeGraph warm-up can still
retrieve changed Markdown, including `AGENTS.md`, until roadmap item 2.3.5.

## Prerequisites

- `node`, `npm`, `bun`, and `odw` on `PATH`, plus the `pi` coding agent
  (`bun add -g @earendil-works/pi-coding-agent`).
- `OPENAI_API_KEY` exported for live runs. The CLI warns on stderr but does
  not fail if it is unset; the finder calls then fail instead.
- Install from a Dakar checkout with `./install.sh --standalone`, or run
  `node bin/dakar-review.mjs` directly from the checkout.

## Quick start

From the root of the repository under review:

```bash
export OPENAI_API_KEY="$(<"$HOME/dakar-api-key.txt")"
dakar-review \
  --repo-root "$PWD" \
  --base origin/main \
  --telemetry > review.json
```

- `--repo-root` must be the real git checkout, as an absolute path.
- `--base` selects the trusted instruction commit on every run. When the
  branch has no review history it also sets the first review range; later runs
  review from the last recorded head.
- `--telemetry` streams ODW progress to stderr while keeping stdout
  machine-readable.
- `--format markdown` prints the human-readable report instead of JSON.
- `--dry-run` prints the workflow contract (models, lanes, limits, budget
  arithmetic) without any model call; use it to sanity-check a configuration.

## Set the budget deliberately

The admission controller reserves the audit call's worst case (about USD 0.106
at default token bounds under the 2026-08-13 pricing table) before admitting
any finder pack, and each finder pack's worst case is about USD 0.0043. The
default `--budget-gbp 0.15` (USD 0.1905) admits 16 initial shards and the
audit. Retries need additional headroom. Real charges can exceed estimates.

Dakar assigns five files per shard by default, rounding up separately for
source, tests, config and docs. Check `flexLimits.shardCap` in dry runs and
`metrics.requiredShards` against `metrics.shardCap` on live results. The cap is
the smaller of `--max-luna-calls` (16) and `--max-tasks` (64).

- On a planning failure inspect `metrics.truncatedFiles`. Raise the limiting
  cap up to 64, increase `--transaction-max-files` or split the range.
- On an admission failure allow for all shards and the audit. For example,
  `--max-luna-calls 24 --budget-gbp 0.3` allows 24 initial shards at default
  token bounds. Neither planning nor admission failures spend model budget.
- On a review failure inspect `lunaDowngrades` and retry. Incomplete coverage
  never records the head or produces a passing review.

## Choose the finder reasoning effort

Both lanes default to high reasoning since the 2026-08-13 Flex repricing made
Luna a fifth of its former price. In the pinned evaluations the high default
materially raised recall: a race-condition bug that low reasoning missed is
accepted at the exact line CodeRabbit had flagged as a Major, and every
finding-corpus fixture yielded more accepted findings at equal or lower cost
than the old low default. Findings remain conservative in style — clean packs
return substantive `noFindingsReason` entries, so a `pass` verdict stays
meaningful. Pass `--luna-reasoning low` (or `medium`) only when squeezing cost
on routine incremental reviews of trusted branches where a shallower pass is
acceptable.

## Context tools

When the operator's `mcp` CLI is on `PATH`, the CLI warms a CodeGraph index of
the checkout (code plus key markdown) before finders run, and finder prompts
direct agents at the CodeGraph query tools (context, callers, impact, symbol,
and documentation search) and at DeepWiki for repository-level questions.
DeepWiki carries an explicit staleness caveat: it helps with dependencies and
the overall purpose of the codebase but may lag the head by a week, so it is
never evidence about the change under review. Warmup is advisory (set
`DAKAR_SKIP_CONTEXT_WARMUP` to disable it), and finders fall back to git and
direct file inspection when `mcp` is unavailable.

## Read the result

- `verdict` is `changes-requested` or `pass`; accepted findings do not make
  the CLI exit non-zero. Non-zero exit means the review itself failed.
- `sarif` is the authoritative evidence document; `findings`, `discarded`,
  and `reportMarkdown` are derived projections.
- `metrics.ledger` itemizes every admitted call with its worst-case estimate;
  `metrics.spentUsd` and `metrics.budgetUsd` show the admission trail.
- Failure stages: `config`/`prepare` (host-side, before ODW), `admission`
  (budget refused the full plan), `audit` (invalid audit output, fail-closed),
  `deferred` (audit retries exhausted; space out the retry — finder spend is
  re-paid), `record` (history append failed; `recordInput` is preserved for
  manual recovery).
- `skipped: true` means the branch head was already reviewed; nothing ran.

## Review history and trial runs

Completed, fully covered reviews record the head commit under
`$XDG_STATE_HOME/dakar/<owner>/<repo>/<branch>/reviews.toml`; later runs review
only newer commits. For experiments, isolate history with
`--state-root /tmp/dakar-trial` so real branch history is untouched.

## Configuration

Without `--config`, Dakar resolves a CodeRabbit-compatible YAML from the
repository (`.coderabbit.yaml` and variants), then
`~/.config/dakar/config.yaml`, then a bundled example. Path instructions are
sliced per finder pack by changed path;
`reviews.pre_merge_checks.custom_checks` definitions (CodeRabbit's v2 location;
the top-level `pre_merge_checks` is a deprecated alias) are read from the
trusted base commit, but their commands run host-side in the reviewed checkout
before any model call. A root `AGENTS.md` is read from the trusted `--base`
commit and passed to the workflow as repository context; nested files are
specified in ADR 0004 but not yet applied to prompts.

## Replaying pinned evaluations

The repository pins evaluation fixtures (open estate pull requests, with base
and head SHAs) in `scripts/live-corpus.json`; the source-only fixture commits
are also tagged on each remote as `dakar-eval/pr-<n>-base` and
`dakar-eval/pr-<n>-head` so they survive branch rebases. Replay one with the
harness, which clones, verifies the pinned SHAs, isolates state, and injects
the key from `~/dakar-api-key.txt`:

```bash
node scripts/live-review-harness.mjs \
  --repo leynos/gauss --pr 124 \
  --work /tmp/dakar-eval/work --out /tmp/dakar-eval/out \
  --dakar-args "--budget-gbp 0.15"
```

Fixture provenance and the exact flags used for the recorded evaluation runs
are documented in `docs/review-skill-design.md`.
