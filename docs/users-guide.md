# User's guide

This guide is for people who want to run Dakar's Open Dynamic Workflow (ODW)
code-review workflow on a branch. It explains the supported command, what the
workflow reviews, where review history is stored, and how to interpret the
result.

## Installing the CLI

For a checkout-independent release, see
[Standalone installation](#standalone-installation). The following instructions
describe linked development installs.

Install Dakar's review command from a checkout with the canonical installer:

<!-- tested-example: users-guide-install-cli -->
```bash
./install.sh
```

The installer requires Node, npm, Bun, and ODW on `PATH`. It restores the exact
pinned dependencies beside the checkout, then calls Bun with the absolute
checkout path and exposes `dakar-review`. Installing through Bun directly is
unsupported because Bun links a local package's executable back into its
checkout, while Node resolves runtime dependencies from that checkout. The
package remains private; the command is meant for local or git-based
installation. For a linked development install use `--linked` or no arguments
and run `./install.sh --help` for its short usage text. On each repeated
installer run, `install.sh` first executes `bun remove -g dakar` before
reinstalling, preventing an interrupted installation from leaving duplicate
`dakar` entries while keeping the shared Bun lockfile and other global packages
intact. Installer runs are serialized by an installer-owned
`.dakar-install.lock` directory under Bun's configured global installation
root. The lock is acquired before dependency restoration and held through both
global mutations, from `bun remove -g dakar` through
`bun install -g "$script_dir"`. While waiting, the installer reports the stable
operation, lock state, and elapsed time on stderr, with an immediate diagnostic
and periodic updates while another installer holds the lock; acquisition
failures are reported there as well. The default lock wait is 300 seconds. Set
`DAKAR_INSTALL_LOCK_WAIT_SECONDS` to a positive base-10 integer without a
leading zero to override that limit for automation or tests. An invalid value
is rejected before lock acquisition. On timeout, `install.sh` exits non-zero
and reports `operation=global-install`, a `lock=timeout` state, the elapsed
time, and the exact lock path, together with manual-recovery guidance. Exit
cleanup removes the lock on successful, failed, and handled HUP, INT, or TERM
exits.

An existing lock is not automatically reclaimed. If the wait diagnostics show
no progress, first confirm that no installer process is still running and use
the reported lock path to inspect the situation. A timeout does not prove that
the lock is stale. Only after confirming that no installer process is active
and that the owning installation has stopped should you remove the exact lock
directory reported by the diagnostic and retry; never remove it while another
installation may still be mutating the checkout or Bun's global state.

See the [0.1 installation migration guide](migration-0.1.md) for the
installation contract, lock recovery procedure, and prerequisite changes.

## Running a branch review

Dakar reviews only commits that have not already been recorded for the current
branch. From the repository root, the preferred command is:

<!-- tested-example: users-guide-review-branch -->
```bash
dakar-review --repo-root "$PWD" --base origin/main
```

The CLI runs the installed Dakar workflow and passes the reviewed checkout as
`repoRoot`, which is required because ODW normally gives agents copied
workspaces without `.git`.

Before invoking ODW, the CLI resolves configuration and prepares the review
range itself, host-side, with no model calls: it calls
`scripts/review-state.mjs prepare` in-process and passes the result as the
workflow's `prepared` argument. If nothing is unreviewed, the CLI prints the
skip result and exits without invoking ODW at all. A direct ODW dry run checks
the workflow contract without preparing a review or invoking model agents:

<!-- tested-example: users-guide-direct-workflow -->
```bash
odw run workflows/dakar-review.js --source . --wait --timeout 20 \
  --args '{"dryRun":true}'
```

`workflows/dakar-review.js` is a pre-generated runtime artefact included with
Dakar. Running the CLI or invoking that file directly does not require
TypeScript, esbuild, or a contributor build step.

Set `OPENAI_API_KEY` before running a live review. The default
`deterministic-flex-v1` route dispatches finder and audit calls through the
`pi` coding agent (`@earendil-works/pi-coding-agent`) with Dakar's own
`adapters/pi/` extension and provider catalogue; `pi` must be installed and on
`PATH`. The CLI sets `PI_CODING_AGENT_DIR` to point `pi` at that catalogue and
warns on stderr, without failing, if `OPENAI_API_KEY` is unset. ADR 0002's
staged-cutover guideline for this default was superseded by a recorded operator
decision (see roadmap task 7.5.3).

The `config` argument points at the CodeRabbit YAML file whose review tone,
path instructions, and pre-merge checks should guide the review. The `base`
argument is the branch or ref used to compute the merge base when there is no
previous review history. The `repoRoot` argument points at the real git
checkout being reviewed.

## Command-line options

`dakar-review` accepts the following options:

- `--repo-root <path>` selects the Git checkout to review. The default is the
  current working directory.
- `--config <path>` selects a CodeRabbit YAML file relative to the repository
  root.
- `--base <ref>` selects the base ref for the first review. The default is
  `origin/main`.
- `--head <ref>` selects the head ref to review. The default is `HEAD`.
- `--state-root <path>` overrides the review-history root.
- `--max-tasks <number>` sets a second shard cap (default and maximum 64).
  The lower of this and `--max-luna-calls` applies.
- `--max-candidates <number>` and `--max-findings <number>` override the
  workflow limits described below.
- `--synthesis-model <model>` and `--synthesis-reasoning <level>` are
  accepted for backward compatibility and still appear in the dry-run contract's
  `synthesisModel`/`synthesisAdapter` fields, but under the
  `deterministic-flex-v1` route the audit call always runs on the fixed Terra
  Flex lane (`gpt-5.6-terra`, high reasoning); these flags no longer change
  which model or adapter performs the audit.
- `--timeout <seconds>` sets the ODW wait timeout. The default is `3600`.
  Operators overriding this should keep it above the review's
  `worstCaseReviewSeconds` (2,020 s at default limits; see the dry-run example
  below), the worst-case wall clock the retry schedule can take.
- `--runs-root <path>` selects the ODW runs directory used for the run, logs,
  and result.
- `--format <json|markdown>` selects the output format. The default is `json`.
- `--odw-bin <path>` selects the ODW executable. The default is `odw`.
- `--telemetry` streams ODW logs to standard error while preserving the final
  result on standard output.
- `--dry-run` returns the workflow contract without launching review agents.
- `--help` prints command usage, and `--version` prints the Dakar version.

The following review-tuning flags forward directly to the workflow arguments.
The CLI only parses and forwards them; the workflow enforces every bound, so
values above a documented maximum clamp to that maximum, while invalid values
or values below a minimum use the option's default rather than fail. For
`budgetGbp`, invalid values or values below `0.01` fall back to `0.15`, a valid
`0.05` remains `0.05`, and values above `10` clamp to `10`. See "Cost, budget,
and the ledger" and "Retries, downgrades, and deferral" below for what each
knob controls.

- `--budget-gbp <number>` sets the per-review admission budget for estimated
  costs in GBP. The default is `0.15`; ADR 0002 raised it from the historical
  `0.1` setting because, at pricing table 2026-07-18, the reserve-first audit
  left less than one finder pack's worst case inside that old benchmark (see
  the ADR's 2026-08-13 amendment).
- `--change-distribution path|context|graph` selects how related files
  reach reviewers. The default `path` keeps the existing assignments. `context`
  adds up to two read-only locations per shard. `graph` can also exchange files
  between shards of the same kind, keeping every shard's size and the review's
  call count. See [related changes](#related-changes).
- `--max-luna-calls <number>` caps automatic Luna shard allocation at 16 by
  default. Raise it to at most 64 for larger reviews.
- `--transaction-max-files <number>` sets the maximum files per finder pack. The
  default is `5`.
- `--transaction-max-input-tokens <number>` and
  `--transaction-max-output-tokens <number>` set the per-finder token estimates
  used for admission. The defaults are `12000` and `2000`.
- `--terra-max-input-tokens <number>` and `--terra-max-output-tokens <number>`
  set the audit-call token estimates. The defaults are `48000` and `5000`. The
  output defaults allow for reasoning tokens, which bill as output under the
  high-reasoning default lanes.
- `--adapter-overhead-tokens <number>` sets the per-call adapter overhead added
  to every admission estimate. The default is `13000`; raising it towards
  `28000` better models the cache pi's agentic loop writes on first, uncached
  calls.
- `--max-audit-candidates <number>` caps the candidates forwarded to the audit.
  The default is `30`.
- `--luna-reasoning <low|medium|high>` selects the Luna finder reasoning
  effort. The default is `high` (since the 2026-08-13 Flex repricing); `medium`
  and `low` de-escalate to the cheaper adapters.
- `--routing-policy <policy>` selects the routing policy. The default and sole
  live value is `deterministic-flex-v1`.
- `--flex-attempts <number>` sets the Flex retry attempts per call. The default
  is `3`.
- `--per-call-timeout <seconds>` sets the per-model-call timeout. The default is
  `300`.

When `--config` is omitted, Dakar resolves review configuration in this order:

1. Repository-local `.coderabbit.yaml`.
2. Repository-local `.coderabbit.yml`.
3. Repository-local `coderabbit.yaml`.
4. Repository-local `coderabbit.yml`.
5. User-level `$XDG_CONFIG_HOME/dakar/config.yaml`, or
   `~/.config/dakar/config.yaml` when `XDG_CONFIG_HOME` is unset.
6. Dakar's bundled example config.

The user-level config is treated as the current repository's CodeRabbit config
only when no repository-local CodeRabbit YAML exists. It is useful for agents
that should apply one house review policy across repositories without copying a
`.coderabbit.yaml` into every checkout.

### How much of the CodeRabbit format is honoured

Dakar reads CodeRabbit's v2 configuration format, so a `.coderabbit.yaml`
maintained for CodeRabbit works with Dakar unchanged. The accepted format is
specified in the [review policy schema](review-policy-schema.md) and published
as `schemas/dakar-review-policy.schema.json`. That schema is a superset of
CodeRabbit's: every file CodeRabbit accepts is accepted, and Dakar adds two
extensions, described below.

Dakar uses the resolved file at two boundaries. Host code deterministically
discovers the path, safely parses the YAML without constructing custom tags,
and validates the document against the schema before preparation or any ODW,
Luna, or Terra dispatch. The normalized serializable policy is then passed to
the workflow. Models never parse the YAML file.

The host rejects a missing explicit `--config` path, malformed YAML, and any
schema violation in a supported field, such as an unknown `language` code, a
`mode` other than `off`, `warning`, or `error`, or a misspelt key inside a path
instruction or custom check. Diagnostics identify both the resolved
configuration path and the invalid field, and never repeat the rejected value.
Other CodeRabbit keys are valid but unsupported: they are reported in the
result's `ignoredPolicyKeys` list and have no routing, gating, budget, retry,
or recording effect.

| Support level  | What it covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host-enforced  | Path discovery and precedence; safe YAML parsing; schema validation; fail-closed handling of missing explicit paths and malformed policy; deterministic changed-path matching for `reviews.path_instructions`; per-finder-pack instruction slicing; and execution of the `command` extension on custom checks. `mode: error` blocks on failure, `mode: warning` (the default) does not, and `mode: off` disables a check. Review limits, budget, and ranges remain Dakar CLI and workflow arguments rather than CodeRabbit keys.                                                                  |
| Model-mediated | `language` (default `en-US`), `tone_instructions`, `reviews.profile` (default `chill`), path-instruction prose selected by the host for the current evidence pack, and custom-check `instructions`. These fields guide judgement and phrasing; their semantic interpretation remains model-mediated.                                                                                                                                                                                                                                                                                              |
| Ignored        | Unsupported keys including `early_access`; `chat.integrations`; `knowledge_base`; `issue_enrichment`; `code_generation`; pull-request surface options such as `auto_title_instructions`, `high_level_summary_*`, walkthrough and labelling options, `request_changes_workflow`, `abort_on_close`, `auto_review`, and `estimate_code_review_effort`; the built-in `reviews.pre_merge_checks` checks such as `title` and `description`; and `tools` integrations such as github-checks, languagetool, clippy, and presidio. They are reported as ignored and do not affect deterministic execution. |

_Table: CodeRabbit configuration support levels in the current route._

Custom checks live under `reviews.pre_merge_checks.custom_checks`, as in
CodeRabbit. A check with only `instructions` guides the review models; a check
whose `mode` is `off`, or that has neither `instructions` nor `command`, has no
effect. Dakar's first extension, `command`, turns a check into a deterministic
gate:

<!-- tested-example: users-guide-custom-checks -->
```yaml
reviews:
  pre_merge_checks:
    custom_checks:
      - name: Test
        mode: error
        command: make test
      - name: Advisory analysis
        mode: warning
        command: make advisory
```

CodeRabbit's schema does not define `command`, so a file that uses it no longer
validates for CodeRabbit. While a configuration is still shared with
CodeRabbit, keep `command` gates out of it, for example in a Dakar-only file
passed with `--config`.

Commands run in configuration order from the reviewed repository after range
preparation and before ODW starts. A failed `mode: error` check returns
`stage: "deterministic-gates"` with redacted evidence and launches no Luna or
Terra calls; a failed non-error check is retained in SARIF and semantic review
continues. Commands must not embed credentials. Output is bounded, common
credential forms and sensitive environment values are redacted, and full
streams are represented by SHA-256 digests.

For repository-local configuration, executable commands are loaded from the
prepared trusted base commit, not the head under review. A pull request cannot
grant itself host command execution by adding or changing a custom check.
User-level and bundled configurations are outside the reviewed repository and
are read from their resolved operator-controlled paths.

The second extension is the deprecated top-level `pre_merge_checks` location,
which earlier Dakar releases read instead of `reviews.pre_merge_checks`. It is
still accepted, with the same check shape, and `dakar-review` prints a
deprecation warning on standard error when it is used. A file must not define
`custom_checks` in both locations.

Each `reviews.path_instructions` entry requires string `path` and
`instructions` fields; an entry with blank instructions is skipped. Dakar
matches the glob against normalized changed paths and includes an instruction
only in finder packs containing a matching path. General language, tone,
profile, and natural-language custom-check guidance is included without
exposing executable commands or ignored keys. A root `AGENTS.md` is loaded
through its own dedicated path (described below), independently of unsupported
`knowledge_base.code_guidelines` patterns.

ODW normally runs agents in copied workspaces. Those copies may not contain the
repository's `.git` directory, so live review runs should pass `repoRoot` as an
absolute path. Finder and verifier prompts use `git -C <repoRoot>` for diff
evidence, and the prepare step passes the same path to the state helper.

If the reviewed repository has a root `AGENTS.md`, `dakar-review` reads it from
the trusted review base commit (the resolved `--base` revision, `origin/main`
by default) and passes it to the workflow as repository-local review context.
The working tree and the reviewed head never supply the `agentInstructions`
value, so a change cannot rewrite the instructions used to review it through
that channel. Workflow schema rules, machine-readable output requirements, and
Dakar safety rules still take precedence over repository instructions.

A root `AGENTS.md` that is a symbolic link, a directory, a submodule, or a blob
over 4 MiB is skipped with a one-line warning on stderr and the review
continues; text over 24,000 UTF-16 code units is truncated with a warning. The
pi agents run with `--no-context-files`, so they no longer load `AGENTS.md` or
`CLAUDE.md` from their own working copy. CodeGraph context warm-up can still
retrieve changed Markdown, including `AGENTS.md`, until roadmap item 2.3.5
lands.

Nested instruction files are specified by
[ADR 0004](adrs/adr-0004-scope-nested-agents-instructions.md): a file applies
to a changed path when its directory is a segment-wise ancestor, the nearest
file wins a disagreement, and structural anomalies get stable diagnostic codes.
Applying that scope to finder and audit prompts, and reporting its diagnostics
in the review result, is roadmap item 2.3.2; until then only the root file is
passed to the workflow.

### Language skills for finders

Dakar automatically uses trusted language skills installed under
`$XDG_DATA_HOME/dakar/language-skills` (by default
`~/.local/share/dakar/language-skills`). Without this directory, reviews
continue without routers. To override it, set `DAKAR_LANGUAGE_SKILLS_DIR` to an
absolute directory containing `rust-router/SKILL.md`, `python-router/SKILL.md`
and `typescript-router/SKILL.md` files. Use the complete `skills/` trees from
[leynos/rust-skill](https://github.com/leynos/rust-skill), [leynos/python-skill](https://github.com/leynos/python-skill)
and [leynos/typescript-skill](https://github.com/leynos/typescript-skill) in
one directory so sibling skills and references remain available. Keep that
directory outside the reviewed repository. Pin and inspect the revisions you
install. Dakar sends the selected router text and its path to the finder
provider and records the configuration in the local workflow arguments. It
downloads nothing during review. To disable routing for one review, run
`DAKAR_LANGUAGE_SKILLS_DIR= dakar-review --base main`.

A finder receives the Rust router for `.rs` files or `Cargo.toml`, the Python
router for `.py`, `.pyi` or `pyproject.toml`, and the TypeScript router for
JavaScript or TypeScript sources, `package.json` or `tsconfig*.json`. A mixed
assignment can receive more than one router. Supporting reads leave the
selection unchanged. Auditors receive no router. An incomplete installation, a
router outside the configured tree or an empty router fails before dispatch.
Each entry point is limited to 16,384 UTF-16 code units.

### Context tools: CodeGraph and DeepWiki

A finder reviews every file in its assignment and reports findings only on
those paths. It can read related files at the base and head revisions to check
a specific question. For example, a reviewer checking a changed usage example
can compare it with the parser's required arguments. This works without
optional context tools.

When the operator's `mcp` CLI is on `PATH`, finder prompts describe two
optional context tools. The CLI attempts CodeGraph warmup before dispatch only
when the reviewed head is checked out and the worktree is clean; otherwise it
skips warmup with a warning on standard error. Warmup calls share an overall
30-second deadline. When eligible, the CLI calls `codegraph_index_directory` on
the reviewed checkout, then `codegraph_index_markdown` on the root `AGENTS.md`,
`README.md`, and any markdown files in the review's changed set (bounded).
Instruction files are excluded from warm-up once roadmap item 2.3.5 lands;
until then an added or changed `AGENTS.md` may still be indexed. Warmup is
advisory — a missing `mcp` command or a failed call warns on standard error and
never blocks the review — and can be disabled by setting
`DAKAR_SKIP_CONTEXT_WARMUP` in the environment. Finders are directed at the
CodeGraph query tools (context, callers, impact, symbol, and documentation
search) in preference to broad file reads.

The CLI resolves the repository's GitHub identity from its `origin` remote and
constructs optional context guidance at the host-side adapter boundary. Only
this translated guidance crosses into the workflow; the repository identity and
MCP command details do not. If no usable GitHub origin is available, the
guidance says that DeepWiki is unavailable. Otherwise it describes the DeepWiki
lookups (`ask_question`, `read_wiki_structure`, `read_wiki_contents`) with an
explicit caveat: DeepWiki is not realtime. It helps a finder understand
dependencies and the overall purpose of the codebase, but it may not
incorporate changes made over the past week, so it must never be cited as
evidence about the head under review.

For a syntax and contract check that does not call review agents, run either:

<!-- tested-example: users-guide-dry-run -->
```bash
dakar-review --dry-run --repo-root "$PWD"
npm run odw:dry-run
```

Dry-run output includes the workflow version, default finder model set,
synthesis model and adapter, task kinds, limits, default task graph, and JSON
Schemas used for candidate, verifier, and audit handoffs.

By default, `dakar-review` stays quiet until the workflow finishes so standard
output is easy to parse. To watch ODW progress while keeping the final result
machine-readable, pass `--telemetry`:

<!-- tested-example: users-guide-telemetry -->
```bash
dakar-review --dry-run --repo-root "$PWD" --telemetry
```

Telemetry follows `odw logs <run-id> --follow` and writes the live ODW event
stream to standard error. The final JSON or Markdown result still goes to
standard output, so callers can redirect the channels independently:

<!-- tested-example: users-guide-telemetry-redirect -->
```bash
dakar-review --dry-run --repo-root "$PWD" --telemetry > review.json
```

## Review history

Review history is stored outside the repository under the XDG state directory:

The file is
`$XDG_STATE_HOME/dakar/<repo-owner>/<repo-name>/<branch-slug>/reviews.toml`.

When `XDG_STATE_HOME` is unset, Dakar uses
`~/.local/state/dakar/<repo-owner>/<repo-name>/<branch-slug>/reviews.toml`.

The CLI records the reviewed head commit in-process, after the workflow returns
a completed result, stamping `recorded.recordedBy: "dakar-review"`. A later run
on the same branch reviews only commits after the last recorded head. If the
current `HEAD` has already been recorded, the CLI's host-side prepare step
detects this before invoking ODW at all: it prints the skip result
(`skipped: true`) directly and never launches a model call.

If the workflow returns metrics that cannot accept reported usage, the CLI
emits a bounded validation diagnostic on standard error, returns
`stage: "reported_usage"`, and leaves the head unrecorded. Malformed optional
SARIF usage metadata also produces a diagnostic; valid reported usage remains
available in the result and review history.

To isolate a trial run from normal review history, pass `stateRoot`:

<!-- tested-example: users-guide-state-root -->
```bash
dakar-review \
  --dry-run \
  --repo-root "$PWD" \
  --base origin/main \
  --state-root /tmp/dakar-review-state
```

The equivalent direct ODW dry run accepts the same state root without writing
review history:

<!-- tested-example: users-guide-state-root-direct-workflow -->
```bash
odw run workflows/dakar-review.js --source . --wait --timeout 20 \
  --args '{"dryRun":true,"stateRoot":"/tmp/dakar-review-state"}'
```

## What the workflow returns

In the default JSON output mode, a successful live run prints one JSON object
on standard output (the `--format markdown` case is described below). Important
fields are:

- `ok`: whether the workflow itself completed.
- `workflowVersion`: the machine-readable workflow contract version.
- `verdict`: `changes-requested` when at least one finding was accepted,
  otherwise `pass`.
- `config`: the CodeRabbit-compatible config file used for the run.
- `reviewBase`, `headCommit`, and `commitCount`: the reviewed commit range.
- `changedFiles`: files covered by the review.
- `sarif`: the canonical SARIF 2.1.0 evidence document. Semantic candidates,
  Terra dispositions, deterministic gates, provenance, lane/tier data, and
  estimated/reported usage metadata live under namespaced `properties.dakar`.
- `reportMarkdown`: the human-readable review report.
- `findings`: compatibility projection of accepted SARIF results.
- `discarded`: compatibility projection of suppressed/rejected SARIF results.
- `taskGraph`, `taskResults`, `candidates`, and `verdicts`: audit data from
  the finder fan-out and the audit call.
- `admissionRefusals`: finder packs the budget controller refused before
  dispatch, each with a reason and its estimated worst-case cost.
- `lunaDowngrades` identifies failed shards after retries. Any failure stops
  the review before audit.
- `metrics`: counts for tasks, candidates, accepted and discarded findings,
  model assignments, the cost ledger, and audit-routing tallies (see "Cost,
  budget, and the ledger" below).
- `recordInput`: the deterministic data the CLI records to review history;
  present only until the CLI has appended it.
- `recorded`: stamped by the CLI, not the workflow, after a successful
  append: `{ ok, stateFile, headCommit, recordedBy: "dakar-review" }`.

`sarif` is the authoritative automation contract. The `findings`, `discarded`,
and `reportMarkdown` fields remain for existing CLI consumers, but are derived
from that document and must not evolve independently. Raw `candidates`,
`verdicts`, and task data remain compatibility/debug evidence.

If the branch has already been reviewed, the CLI's host-side prepare step
prints the skip result without invoking ODW:

<!-- tested-example: users-guide-skipped-result -->
```json
{
  "ok": true,
  "skipped": true,
  "reason": "No unreviewed commits remain for this branch.",
  "config": ".../df12-code-review.yaml",
  "stateFile": ".../reviews.toml",
  "headCommit": "..."
}
```

Dry-run output is also JSON, but it describes the contract instead of a review:

<!-- tested-example: users-guide-dry-run-result -->
```json
{
  "ok": true,
  "dryRun": true,
  "workflowVersion": "divide-and-conquer-v1",
  "routingPolicy": "deterministic-flex-v1",
  "taskKinds": ["docs", "config", "tests", "source", "review-summary"],
  "budgetGbp": 0.15,
  "pricingTableVersion": "2026-08-13"
}
```

The full dry-run also reports the resolved models, lanes, limits, admission
estimates, retry settings, task graph, and schemas. It includes
`synthesisModel` and `synthesisAdapter` for the corresponding CLI flags; the
report itself is rendered by deterministic host code, not a model call.

`dakar-review --format markdown` prints `reportMarkdown` when a live result has
one. Machine users should prefer the default `--format json`.

On CLI or ODW process failures, `dakar-review` exits non-zero and prints a JSON
error object to standard error:

<!-- tested-example: users-guide-cli-error -->
```json
{
  "ok": false,
  "stage": "...",
  "error": "..."
}
```

If the workflow returns `ok: false`, the CLI prints that workflow JSON and
exits non-zero. Accepted findings do not make the CLI exit non-zero; they mean
the review succeeded and found actionable issues.

Recording is now CLI-owned, not workflow-owned: after ODW returns a successful,
non-skipped result, the CLI calls Dakar's state helper directly and stamps
`recorded: { ok, stateFile, headCommit, recordedBy: "dakar-review" }` onto the
result before printing it. If that append fails, the CLI sets `ok: false` and
`stage: "record"` on the result, exits non-zero, and preserves `recordInput` so
the review can be recorded manually later; the same commit range will be
reviewed again on the next run because the history file was not updated. The
destination is always derived from the CLI's trusted `repo-root`/`state-root`,
never from workflow-supplied data.

A shard reporting fewer inspected files than assigned fails the review.
Incomplete coverage leaves history unchanged. Retry the same head after
addressing the reported limit or failed shard.

## Routing and limits

The workflow groups changed files into bounded finder evidence packs
(`buildFlexFinderPlan`) of at most `transactionMaxFiles` files each, up to
`maxLunaFlexCalls` packs. Each admitted pack is reviewed by the Luna Flex lane
(`gpt-5.6-luna`, high reasoning by default since the 2026-08-13 Flex repricing,
de-escalating to the pre-registered `pi-luna-flex-medium` or `pi-luna-flex`
adapters when `lunaReasoning` is set to `medium` or `low`). Dakar rounds up the
shard count separately for source, tests, configuration and documentation. For
example, 21 source files and one test need six shards at five files per shard.
`metrics.requiredShards` and `metrics.shardCap` report demand and the effective
cap. A dry run exposes `flexLimits.shardCap`. If demand exceeds the cap,
`stage: "plan"` lists overflow paths in `metrics.truncatedFiles`. If the budget
cannot admit every shard and the audit, `stage: "admission"` explains the
shortfall. Neither failure starts a model call. Raise the limiting flag,
increase the files per shard or split the range.

Deterministic host code then deduplicates and severity-orders the resulting
candidates and caps them at `maxAuditCandidates`; the surviving set goes to a
single Terra Flex audit call (`gpt-5.6-terra`, high reasoning) that returns one
verdict per candidate. Findings that survive the audit are accepted; the rest
are discarded with a reason.

The following optional limits are supported:

- `maxTasks`: maximum planned finder tasks, default `64`.
- `maxCandidates`: maximum candidates kept after normalization, default `30`.
- `maxFindings`: maximum accepted findings in the final result, default `20`.
- `maxAuditCandidates`: maximum candidates sent to the single audit call,
  default `30`; candidates beyond the cap are discarded with reason
  `over_audit_cap`.
- `maxLunaFlexCalls`: maximum finder evidence packs, default `16`.
- `transactionMaxFiles`: maximum files per finder pack, default `5`.
- `budgetGbp`: per-review admission budget applied to estimated costs, default
  `0.15`, converted to USD through the pricing table's `usdPerGbp` snapshot.
  Provider-reported charges can exceed the estimates when actual usage is
  higher than the configured token bounds.
- `routingPolicy`: recorded in metrics and the dry run; the only supported
  value is `deterministic-flex-v1`.
- `lunaReasoning`: `high` (default), `medium`, or `low`; `medium` and `low`
  select the pre-registered Luna de-escalation adapters.
- `flexAttempts`, `flexInitialBackoffSeconds`, `flexMaxBackoffSeconds`,
  `flexJitterSeconds`, and `perCallTimeoutSeconds`: the Flex retry schedule
  (see "Retries, downgrades, and deferral" below).
- `transactionMaxInputTokens`, `transactionMaxOutputTokens`,
  `terraMaxInputTokens`, `terraMaxOutputTokens`, and `adapterOverheadTokens`:
  token bounds feeding the cost estimator.

Example:

<!-- tested-example: users-guide-tuning-workflow -->
```bash
odw run workflows/dakar-review.js --source . --wait --timeout 20 \
  --args '{"dryRun":true,"maxTasks":4,"maxFindings":5}'
```

## Cost, budget, and the ledger

Every finder and audit call passes admission based on estimated worst-case
token cost against `budgetGbp` before a model call is dispatched. This budget
constrains Dakar's admission estimates; provider-reported charges can be higher
when actual usage exceeds the estimator's assumptions. The audit estimate is
reserved first, before any Luna finder call, so a review that cannot afford its
audit refuses (`stage: "admission"`) before spending on finders it cannot
afford to conclude. Refused finder packs are listed in `admissionRefusals` and
do not consume the estimated budget.

Retries are not free: each retry attempt is admitted against the remaining
estimated budget before it runs, and every admitted attempt is charged to the
ledger. The reserve-first audit reservation stays one attempt's worst-case
estimate, so the ordinary defaults keep working. Admission estimates bound the
attempts Dakar accepts; provider-reported charges can exceed those estimates
when actual token use is higher (see "Retries, downgrades, and deferral" below).

Because admission refuses any finder pack beyond the ordinary budget, a gate
reviewing a large task branch may need to raise `--budget-gbp` to admit more
finder packs and so cover the full diff. The default budget covers the default
caps (16 initial finder packs plus the audit reserve); it does not guarantee
retry headroom when those calls reach their maximum caps. Reviews that raise
`--max-luna-calls` or the token bounds must raise the budget in step, and
should lift it only for the runs that warrant the extra coverage.

`metrics` carries the cost accounting:

- `ledger`: one entry per admitted call, with `lane`, `model`,
  `serviceTier`, `reasoningEffort`, `estimatedWorstCaseUsd`,
  `pricingTableVersion`, and `attempts`. `estimatedWorstCaseUsd` is the total
  admitted for the call across its attempts, so a call that retried carries the
  summed worst case of each admitted attempt while `attempts` records the
  observed count.
- `ledgerTotalEstimatedUsd`: the sum of admitted worst-case estimates.
- `budgetUsd`, `reservedAuditUsd`, and `spentUsd`: the admission trail for
  this run.
- `routingPolicy` and `pricingTableVersion`: which routing policy and
  pricing snapshot produced this ledger.
- `auditCandidateCount`, `overAuditCapCount`, `unknownAuditVerdictCount`,
  and `duplicateAuditVerdictCount`: audit compaction and verdict-pairing
  tallies.
- `lunaDowngradeCount` and `truncatedFiles`: partial-coverage indicators.

## Retries, downgrades, and deferral

Flex calls retry under bounded exponential backoff (`flexAttempts`, default
`3`; backoff from `flexInitialBackoffSeconds` (`30`) up to
`flexMaxBackoffSeconds` (`120`), with up to `flexJitterSeconds` (`10`) of
deterministic jitter). Each retry attempt is admitted against the remaining
budget before it runs and charged when admitted, so retries can stop for either
of two reasons: exhausting the attempt count, or the remaining budget refusing
the next attempt.

If a shard exhausts its retries or the budget refuses a retry, Dakar reports
`lunaDowngrades` and `metrics.lunaDowngradeCount`, fails at `stage: "review"`
and skips the audit. An audit call that exhausts its retries, or whose next
retry the budget refuses, defers the whole review instead: the result is
`ok: false`, `stage: "deferred"`, no `recordInput` is present, and the CLI
exits non-zero without recording anything, so the head remains unreviewed. A
budget-refused retry keeps estimated admitted spend within the configured
budget; provider- reported charges can still exceed that estimate when actual
token use is higher. The deferral or downgrade reason names the budget so
operators can distinguish it from a capacity exhaustion.

The dry run reports `reservedAuditChainUsd` alongside `reservedAuditUsd`: the
former is the audit's chain-level worst case (one attempt's reserve times
`flexAttempts`), shown so operators can see the full retry cost, while
admission only ever reserves the single-attempt `reservedAuditUsd`.

A deferred review retried later re-pays its Luna finder calls: Luna output is
not cached across separate `dakar-review` invocations, so a retry after a
deferral repeats the finder phase's admitted spend. Operators should space
retries after a deferral rather than tight-looping them.

`worstCaseReviewSeconds` (2,020 s at default limits, shown in the dry run) is
the worst-case wall clock for one review's finder and audit retry chains.
Operators overriding `--timeout` should keep it above this figure.

## Error and skip behaviour

Configuration resolution and range preparation are deterministic host code run
by the CLI before ODW is invoked; a failure there is reported by the CLI with
stage `config` or `prepare` and never launches ODW. Within the workflow, an
admission refusal for the audit's own reservation returns `stage: "admission"`
before any model call; an incomplete audit (a missing or invalid verdict) fails
closed with `stage: "audit"` so nothing is recorded; an exhausted audit retry
defers with `stage: "deferred"` (see above). If the CLI's own append to review
history fails after a completed review, the result carries `stage: "record"`
with `recordInput` preserved for manual retry, and the same commit range will
be reviewed again on the next run.

Result retrieval has its own stages. After launching ODW with `--telemetry`,
the CLI follows the log stream and then polls `odw result`, retrying at most
once per second until `--timeout` expires and performing a final fetch at the
deadline. It reports one bounded `odw_result_poll` event on standard error with
the run id, attempt and failure counts, elapsed time, terminal state, and a
fixed failure category (`spawn_error`, `terminated`, `nonzero_exit`, or
`invalid_output`; `none` on success). A `result` invocation that exits zero but
returns malformed or unusable JSON is a failed retrieval, reported with the
`invalid_output` category rather than a completed poll. If no result is
available, the CLI exits non-zero with a JSON error carrying
`stage: "odw-result"`, the same poll metrics, and the underlying process or
parsing error, such as `ENOENT` when the ODW executable is missing. A log
stream that hangs until the timeout receives a five-second result-recovery
polling deadline instead; that deadline bounds the retries only, because each
`odw result` fetch is spawned without a process timeout and can outlast it. If
recovery also fails, the stage is `odw-logs`. The
[0.1.0 behaviour migration guide](v0-1-0-migration-guide.md) summarizes this
change at release level.

If `origin/main` is not available, pass a different `base`. If prepare reports
that the workspace is not a git repository, pass `repoRoot` as an absolute path
to the real checkout.

## Recover an interrupted review

Start with `dakar-review --base main --checkpoint topic --flex-attempts 1`.
After an incomplete run, repeat the range and policy options with
`--resume topic --per-call-timeout 900` in place of `--checkpoint topic`. The
host validates saved replies and retries missing transient or uncertain work,
including a failed audit. Permanent failures need investigation and a fresh
name. Changing the range, policy, models, evidence, packing or workflow
requires a fresh review. Splitting a pack invalidates the plan.

Inspect JSON `checkpoint.slots`, `reused` and `entries`. Each dispatch, even a
timeout or an unknown outcome, commits an admission estimate before launch.
Refusals cost zero. The cumulative `committedUsd` includes retries and
preserves capacity for the audit. Increase the limit explicitly with
`--budget-gbp`. Estimates cannot guarantee an invoice limit. An incomplete run
exits unsuccessfully and cannot advance review history.

Keep the private state root outside the reviewed tree. Under
`$XDG_STATE_HOME/dakar/checkpoints` (default
`~/.local/state/dakar/checkpoints`), the named JSON retains findings and paths
until removed. Treat this as sensitive local evidence. After a crash verify the
PID in the adjacent `.json.lock` and confirm all workers have stopped before
removing a stale lock. Remove obsolete journals only when no process uses them.
Never import a journal from an untrusted source.

## Standalone installation

From a trusted checkout run
`./install.sh --standalone --profile luna6 --codex --claude`. Only committed
HEAD files enter the release. Both skill switches are optional. Use Linux with
Python 3, Git, tar, npm, Node, coreutils, ODW and pi on PATH. Export
`OPENAI_API_KEY` when running a live review. No key is copied. Put
`~/.local/bin` first on PATH or set absolute `DAKAR_BIN_HOME`. From any
repository run `dakar-review --inspect` and `dakar-review --base main`. Corpus
evaluation scripts require a source checkout.

The default profile follows the pinned source. The luna6 profile selects GPT-6
Luna high and GPT-6.1 Terra high on Flex. The installer rebuilds the catalogue,
planner and admission table with matching identities. The existing conservative
rate assumptions remain estimates. Upgrades via `./install.sh --standalone`
retain the active profile. Select `--profile default` to reset it. Use
`dakar-review --rollback` to swap versions or `dakar-review --uninstall` to
remove managed links. Configuration, history and release directories survive
removal.

Absolute XDG overrides replace the defaults. User policy remains under
`~/.config/dakar`. Versioned releases, adapters and skills live under
`~/.local/share/dakar`. Codex and Claude discover them through their user skill
directories. Each invocation gets private workers, pi configuration and a Cargo
target under `~/.local/state/dakar/worktrees`. Run records and history share
the state root. Disposable npm downloads use `~/.cache/dakar/npm` unless npm
has an explicit cache override. An advisory lock beside the release pointer
releases on exit. After interruption rerun the installer. Reclaim abandoned
staging directories, old releases and review directories only after checking
for active processes and preserving the current and rollback versions.

## Related changes

For the optional local index, run
`npm ci --prefix adapters/codegraph --ignore-scripts` in the trusted Dakar
checkout. Use Linux with Node 22.16 or newer, Bubblewrap, and util-linux
`prlimit`. The host needs permission to start an isolated user namespace. Run
`dakar-review --change-distribution graph` with your usual range options. The
CLI reads committed Git blobs for both revisions. Larger repositories supply
changed files only. A missing relationship cannot establish that a caller or
test is absent.

Inspect `metrics.distribution` in the JSON result. `requested` and `effective`
show the selected modes. `fallback` explains a change, for example
`uninstalled` for a missing helper or `pointers-removed` when admission drops
the locations. Missing isolation, a timeout, invalid data, or
`DAKAR_SKIP_CONTEXT_WARMUP=1` restores path planning. The existing review
budget and shard cap still apply. A reviewer can consult a related file as
evidence. Only its assigned reviewer can report a finding against it. Reviewers
using the index must report each assigned file index exactly once.

## Contract review experiments

Enable `--contract-finder` to trace production boundaries and look for tests
that can pass with an incorrect implementation. The prompt limits supporting
reads to four directly related files per question. This is guidance to the
finder. Assignment, admission and verdict checks remain host responsibilities.
Use `--contract-audit` independently to adjudicate by observable failure. Both
flags default off. Neither creates another model lane, changes compaction or
expands ownership.

## Offline tooling preparation

Use `--prepare-tools required` to stop before dispatch if any applicable
project fails, or `--prepare-tools optional` to report degraded readiness and
continue with ordinary Git evidence. The default skips this experiment.
Blocking deterministic checks still run first. A dry run does no builds.

On Linux install Python 3.11 or newer, Git, Bubblewrap, prlimit and du, plus
rustup with a selected toolchain, uv with system Python, or Node and npm as
appropriate. The host selects fixed offline recipes for Cargo.lock, uv.lock and
package-lock.json. Nested projects use the nearest locked workspace. Vendored
and local dependencies work offline. Downloads, personal dependency caches and
credentials are unavailable. Unsupported or unavailable dependencies need a
compatible lock and offline sources.

The JSON `preparation` report gives worker probes, versions, cache status,
paths, timing, CPU and peak child memory. Treat the snapshot as read-only
inspection material. Its absolute path survives copied workspaces. Always
verify the original range with Git. Build products are untrusted. Language
servers and graph indexing have separate readiness states.

Under the review state root, `dakar/worktrees/prepared` holds one directory per
repository, range, platform, toolchain and recipe fingerprint. Stop users
before removing obsolete entries or interrupted trees without a ready marker. A
repeat verifies the tree and probes again. Locks release on process exit.
Preparation has a 120-second deadline, a 55-second command ceiling, 45 CPU
seconds per process, an 8 GiB address-space limit, 256 MiB per output file and
two Cargo jobs. Use a quota-limited state volume for an aggregate disk limit.
