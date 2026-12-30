# Dakar review design

Status: Living design Audience: Developers implementing and operating Dakar
review workflows Date: 2026-07-14 Companion documents:
[`docs/users-guide.md`](users-guide.md),
[`docs/developers-guide.md`](developers-guide.md),
[`docs/design/initial-workflow.md`](design/initial-workflow.md), and
[`docs/roadmap.md`](roadmap.md) Accepted decision records:
[`docs/adrs/adr-0001-compile-odw-workflow-from-typescript.md`](adrs/adr-0001-compile-odw-workflow-from-typescript.md),
[`docs/adrs/adr-0002-deterministic-tiered-review-cost.md`](adrs/adr-0002-deterministic-tiered-review-cost.md),
and
[`docs/adrs/adr-0004-scope-nested-agents-instructions.md`](adrs/adr-0004-scope-nested-agents-instructions.md)

## 1. Problem

Dakar runs an Open Dynamic Workflows (ODW) code review over the commits that
have not already been reviewed on a branch. It uses a CodeRabbit-compatible
YAML policy, repository-local agent instructions, and routed agents to produce
one actionable review report. The workflow must avoid re-reviewing the same
commits, make weak or discarded findings auditable, and expose enough telemetry
to decide whether the approach can beat CodeRabbit's user-supplied benchmark.

> **Superseded benchmark framing.** The original per-file benchmark below
> (USD 0.25 per reviewed file) predates
> [ADR 0002](adrs/adr-0002-deterministic-tiered-review-cost.md), which reframes
> cost as a **per-review admission budget** on estimated costs (`budgetGbp`,
> default £0.15, with mean and 95th-percentile targets of £0.05 and £0.08)
> rather than a per-file ratio. Provider-reported charges can exceed estimates
> when actual token use exceeds the configured bounds.
> The `api-key-support` ExecPlan's USD 0.25 acceptance and USD 0.11 stretch
> figures are independent per-review USD delivery goals chosen for that
> plan, not currency conversions of ADR 0002's GBP targets; see the ExecPlan's
> "Purpose / big picture" section for the reconciliation and the worst-case
> arithmetic (an estimated USD 0.1855625 for four finder packs and one audit,
> within the USD 0.1905 default admission budget). That admits the estimated
> initial calls, not a retry at their maximum caps. §8 below names the ledger
> fields that carry the
> implemented accounting.

Dakar is not a deterministic linter. The separate `odw-lint` project should own
formatting, spelling, line-count, schema, and other rules that can be checked
without judgement. Dakar should focus review budget on behavioural regressions,
orchestration failures, security boundaries, missing context, incorrect
assumptions, and gaps where no deterministic tool is configured yet.

## 2. Goals and non-goals

Goals:

- Review only the unreviewed commit range for the current branch.
- Use CodeRabbit YAML and every `AGENTS.md` that directory ancestry makes
  applicable to a changed path as review context.
- Route review work by task shape instead of sending every agent the full
  diff.
- Verify candidate findings before synthesis, and discard weak findings with
  recorded reasons.
- Record completed heads in XDG state so a later run advances from the last
  reviewed commit.
- Preserve a stable CLI contract: final JSON or Markdown on stdout, telemetry
  on stderr.
- Capture per-agent telemetry and cost data so routing choices can be
  evaluated against a per-file cost target.

Non-goals:

- Post pull request comments directly.
- Replace deterministic linting, formatting, or static analysis.
- Trust a light model to decide whether a proof is substantive.
- Treat `reportMarkdown` as a schema. Structured consumers must read
  `findings`, `discarded`, `verdicts`, `metrics`, and `recorded`.

## 3. Terminology

- Review range: the commit interval Dakar reviews, normally
  `last-reviewed-head..HEAD` or `merge-base(base, HEAD)..HEAD`.
- Candidate: a proposed finding from a finder task. Candidates are untrusted
  until verified.
- Verdict: a verifier decision about one candidate. Verdicts can accept,
  downgrade, reject, or mark a candidate as needing a human.
- Finding: a verified issue included in the final actionable output.
- Discard: a rejected candidate with a reason. Discards are audit data, not
  review instructions.
- Agent call: one ODW `agent()` invocation, including its model, adapter,
  phase, prompt, result, and telemetry.
- Review ledger: persistent per-run and per-agent telemetry used for
  evaluation and cost accounting.
- Instruction file: a regular Git blob named exactly `AGENTS.md`. Other
  spellings, symbolic links, directories, and submodules of that name are not
  instruction files.
- Instruction chain: the instruction files whose directories are segment-wise
  ancestors of a path's parent directory, ordered root first and nearest last.
- Governing instruction file: the nearest file in a path's instruction chain.
  It outranks each farther ancestor where their guidance disagrees.
- Trusted instruction commit: the resolved `--base` revision (default
  `origin/main`) from which all instruction text is read. It is not the
  reviewed head, the working tree, or a previously recorded review head.
- Instruction diagnostic: a structured report that one instruction file or
  changed path could not be applied verbatim, carrying a stable code, a
  severity, and the SARIF rule identifier `dakar/instruction/<code>`.

## 4. Architecture

> **Superseded pipeline shape.**
> [ADR 0002](adrs/adr-0002-deterministic-tiered-review-cost.md) moved
> configuration resolution and range preparation into deterministic CLI host
> code before `odw run`, and review-history recording into deterministic CLI
> host code after it. Separately, report rendering remains deterministic,
> model-free logic inside the compiled ODW workflow, implemented by
> `src/workflows/dakar-review/main.ts::workflowMain()` through
> `renderSarifMarkdown(sarif)`.
> The workflow's phases are now Plan, Review, and Audit (one
> issue-set audit call replaces per-candidate verification). Figure 1 and its
> prose below describe the pre-ADR-0002 shape for historical context; see
> [`docs/developers-guide.md`](developers-guide.md) §§2-4 for the current
> module and phase map.

Dakar uses a routed fan-out, verify, and synthesize pipeline. Deterministic
range and state logic live in Node helpers. ODW owns orchestration and agent
handoffs. The CLI owns installation, user-friendly invocation, telemetry
streaming, trusted instruction loading, and deterministic record recovery.

```mermaid
flowchart TD
  CLI[dakar-review CLI] --> CFG[Resolve CodeRabbit config]
  CLI --> AGENTS[Load trusted instructions]
  CFG --> ODW[ODW workflow]
  AGENTS --> ODW
  ODW --> PREP[Prepare review range]
  PREP --> PLAN[Plan routed tasks]
  PLAN --> FIND[Finder fan-out]
  FIND --> NORM[Normalize candidates]
  NORM --> VERIFY[High-reasoning verification]
  VERIFY --> SYN[Synthesize report]
  SYN --> REC[Record review history]
  REC --> RESULT[Workflow result]
  RESULT --> CLI
  CLI --> RECOVER[CLI record recovery]
  RECOVER --> OUT[stdout result]
  ODW --> TELEMETRY[ODW events and run artefacts]
  TELEMETRY --> CLI
  CLI --> STDERR[stderr telemetry]
```

Figure 1: Dakar separates deterministic CLI and helper work from ODW agent
orchestration. The CLI can repair review-history recording after a workflow
record-phase failure. **This figure predates ADR 0002**; under the current
`deterministic-flex-v1` route, Resolve CodeRabbit config, Prepare review range,
Synthesize report, and Record review history all run as CLI host code around a
workflow whose only phases are Plan, Review (Luna Flex finder fan-out), and
Audit (one Terra Flex issue-set audit); the CLI records every successful result
directly rather than only recovering after a failure.

The CLI also owns trusted instruction loading. It resolves the trusted
instruction commit once per run and reads the root `AGENTS.md` from it. The
instruction-scope adapter discovers `AGENTS.md` files by directory ancestry
from the changed paths and rename sources, reads accepted blobs through Git
without touching the working tree, and assembles one instruction chain per
distinct ancestry; the current CLI transport still passes only the root file to
the workflow, and roadmap item 2.3.2 applies the full scope to prompts.
Discovery never lists the whole tree, never reads the reviewed head, and fails
the run closed on Git errors while degrading each per-entry anomaly to a
diagnostic. [ADR 0004](adrs/adr-0004-scope-nested-agents-instructions.md)
defines the identity, applicability, precedence, bounds, and diagnostics; §6
summarizes them. Roadmap item 2.3.2 also reports the diagnostics in the review
result.

The CLI also owns the model-call timeout boundary. The packaged
`odw.config.json` remains unchanged on disk; for each CLI-started run,
`scripts/odw-config.mjs::deriveOdwConfig()` copies it and stamps the clamped
`--per-call-timeout` value onto every pi Flex adapter. The CLI passes that same
value into the workflow configuration, keeping ODW's adapter timeout aligned
with the deterministic retry and worst-case wall-clock calculation. Direct ODW
invocation bypasses this host derivation and must provide an equivalent adapter
timeout itself.

The CLI also owns optional MCP context preparation. After trusted range
preparation and deterministic gates, and before `odw run`, `warmContextIndex()`
probes the `mcp` CLI, indexes the reviewed checkout in CodeGraph, and indexes a
bounded set of existing Markdown context files. This warmup runs only when the
immutable reviewed head is currently checked out cleanly; otherwise it skips
with a warning on stderr. All warmup calls share a single 30-second deadline;
each MCP process receives only the remaining time. Warmup remains advisory:
`DAKAR_SKIP_CONTEXT_WARMUP`, an unavailable CLI, indexing failure, or deadline
exhaustion leaves the review running and reports the condition on stderr.
Structured stderr operation spans and the final summary include durations,
trace and parent identifiers, outcomes, and bounded failure categories. The CLI
passes W3C `TRACEPARENT` context to MCP calls and the ODW child process, so
downstream calls can correlate when they inherit that environment. It links the
ODW run ID to the trace on stderr. Finder prompts use the best-effort CodeGraph
context when available and fall back to git and direct inspection when the
index is incomplete or unavailable; direct ODW callers do not receive the CLI's
warmup automatically.

The CLI adapter derives an optional `owner/name` repository identity from the
reviewed checkout's GitHub `origin` remote and uses it to render optional
context guidance. MCP command construction, JSON payload serialization, shell
quoting, and file-URI formatting belong at this host boundary, not in the
workflow domain. The workflow receives only the translated, optional
`contextGuidance` string; it does not depend on GitHub identity or MCP
transport details. DeepWiki guidance is included only when a repository
identity is available. DeepWiki is supplementary and may be stale, so it is not
evidence about the current head.

ODW still receives one workflow file, but that runtime constraint does not
require one source file. ADR 0001 establishes typed source modules under
`src/workflows/dakar-review/` and a small compiler that produces the committed
`workflows/dakar-review.js` artefact. The build concatenates a verbatim literal
metadata banner, a flat esbuild bundle rooted at `main.ts`, and a generated
`return await workflowMain()` footer.

The following diagram shows the source-of-truth boundary. Screen readers should
read it from left to right: contributors edit the source modules, the compiler
checks and frames them, and ODW loads only the generated artefact.

```mermaid
flowchart LR
  META[meta.js verbatim banner] --> BUILD[ODW-specific compiler]
  TS[main.ts and typed modules] --> ESBUILD[flat esbuild ESM bundle]
  ESBUILD --> BUILD
  FOOTER[generated workflowMain return] --> BUILD
  BUILD --> CHECKS{loader checks pass?}
  CHECKS -->|yes| ART[workflows/dakar-review.js]
  CHECKS -->|no| FAIL[fail without writing]
  ART --> ODW[ODW loader]
```

Figure 2: TypeScript modules are development-time source; the checked,
committed JavaScript artefact is the runtime interface.

`main.ts` remains the only composition root and the only source module that
calls injected ODW primitives. Pure modules own schemas, argument defaults,
model routing, task planning, prompt construction, candidate normalization, and
verdict reduction. `main.ts` imports subsystem functions and passes run-scoped
configuration through explicit parameters; modules do not import `main.ts` or
reach into mutable globals. Candidate containment remains upstream of verifier
command construction, and shell quoting remains one shared authority.

The generated artefact is never hand-edited. It remains committed because the
installed CLI and direct ODW users need a ready workflow without TypeScript or
esbuild at runtime. `docs/design/initial-workflow.md` defines the component
contracts, while ADR 0001 records why compilation is the selected boundary.

## 5. Review pipeline

> **Superseded by ADR 0002.** Figure 3 and the per-kind model routing
> described below are the pre-ADR-0002 shape, kept for historical context and
> still visible as the illustrative `--dry-run` task graph
> (`defaultTaskGraph()`). The live `deterministic-flex-v1` route instead
> packs changed files into homogeneous Luna Flex finder evidence packs
> (`buildFlexFinderPlan()`, capped at
> `maxLunaFlexCalls x transactionMaxFiles`), deterministically compacts the
> resulting candidates (`compactForAudit()`: dedup, severity order,
> `maxAuditCandidates` cap), and sends the survivors to one Terra Flex
> issue-set audit rather than one verification call per candidate. See
> [`docs/developers-guide.md`](developers-guide.md) §4 for the current routing.

```mermaid
flowchart LR
  A[Resolve policy] --> B[Prepare range]
  B --> C[Classify changed files]
  C --> D[Build task graph]
  D --> E1[Source review]
  D --> E2[Test review]
  D --> E3[Config review]
  D --> E4[Docs review]
  D --> E5[Summary review]
  E1 --> F[Candidate normalization]
  E2 --> F
  E3 --> F
  E4 --> F
  E5 --> F
  F --> G[Candidate verification]
  G --> H[Discard audit]
  G --> I[Accepted findings]
  H --> J[Final synthesis]
  I --> J
  J --> K[Record head]
```

Figure 3: Finder tasks propose candidates. Only verifier-approved candidates
become findings. This diagram shows the pre-ADR-0002 per-candidate verification
and synthesis shape; see the superseded-content note above.

The task graph starts with deterministic file classification because it gives
repeatable fan-out and keeps prompt scope small. Source and dependency-impact
tasks route to `gpt-5.5` high. Test tasks route to `gpt-5.5` medium. Config and
documentation tasks route to smaller agents. A summary task scans the whole
change set for cross-cutting risks. The high-reasoning verifier remains the
gate before synthesis.

Optional language guidance comes from a trusted host catalogue. The CLI
resolves fixed router paths before launching the workflow. Assignment basenames
select router text without giving changed files control over which host paths
are read. The audit remains independent of this guidance.

A finder owns the changed paths in its pack. To check a contract, it can follow
a caller or consult a test, definition or example in another pack or an
unchanged file. It traces a concrete scenario across the reviewed revisions and
checks whether a guard or documented behaviour rules out the concern.
Supporting evidence leaves path ownership and coverage counts unchanged.

The finder prompt should ask for candidates that a deterministic tool is
unlikely to catch. A deterministic policy violation can still appear when no
configured gate covers it, but the audit should not let spelling, formatting,
or line-count issues dominate the report.

## 6. Repository policy and AGENTS.md

Configuration resolution uses this precedence:

1. Explicit CLI `--config`.
2. Repository-local CodeRabbit YAML names.
3. User-level `$XDG_CONFIG_HOME/dakar/config.yaml` or
   `~/.config/dakar/config.yaml`.
4. Dakar's bundled example config.

Explicit config paths must exist. Silent acceptance of a missing policy file is
a review integrity bug because agents then appear to follow a policy they never
loaded.

The CLI safely parses the selected YAML, rejects malformed documents and
invalid supported fields, and passes a normalized serializable policy to the
workflow. Deterministic workflow code matches `reviews.path_instructions`
against each finder pack's changed paths, so models receive only applicable
instructions and never parse the YAML themselves. Unsupported keys are reported
as ignored and have no execution effect. Executable repository-local custom
checks are reloaded from the trusted review base before they run.

### Instruction discovery and precedence

[ADR 0004](adrs/adr-0004-scope-nested-agents-instructions.md) fixes the
contract for repository instruction files. In summary:

- An instruction file is a regular Git blob named exactly `AGENTS.md`. A
  symbolic link, directory, submodule, or case variant of that name is reported
  and never read as instruction text.
- A file in directory `d` applies to path `p` exactly when `d` is the
  repository root or a segment-wise prefix of `p`'s parent directory. Because
  comparison is by whole segments, `packages/api` does not apply to
  `packages/api-client/index.ts`. The ordered applicable files form the path's
  instruction chain, root first and nearest last.
- Precedence, highest first: Dakar workflow schema, output, and safety rules;
  review policy from an operator configuration or the repository's CodeRabbit
  file; the nearest instruction file and then each farther ancestor; and
  finally review policy from Dakar's bundled example configuration.
  Non-conflicting guidance accumulates.
- Discovery reads only the trusted instruction commit: the resolved `--base`
  revision, default `origin/main`. It never reads the working tree, the
  reviewed head, or a previously recorded review head. The pi adapters run with
  `--no-context-files` so the agent runtime cannot read the working copy's
  `AGENTS.md` or `CLAUDE.md` either.
- Every applicable file is loaded; there is no global file-count cap. A blob
  over 4 MiB is skipped and text is truncated to 24,000 UTF-16 code units.
  Budgeting is a separate nearest-first selection that stops at the first file
  that does not fit, so a farther file is never kept while a nearer one is
  dropped.
- Structural anomalies yield one diagnostic each, with a stable code and the
  SARIF rule identifier `dakar/instruction/<code>`. Git failures, by contrast,
  fail the run closed with the existing error prefixes.

Until roadmap item 2.3.2 lands, the CLI still passes the root file to the
workflow as `agentInstructions` with the shape `{ source, content, truncated }`
and source label `<sha>:AGENTS.md`. Finder and audit prompts include that text
as context. Dakar workflow schema rules, output contracts, and safety rules
take precedence over repository instructions. 2.3.2 replaces this transport
with per-pack instruction scope and reports the diagnostics in the result JSON
beside `ignoredPolicyKeys` and in SARIF `toolExecutionNotifications`.

## 7. Review-history state

Review history is stored under:

```plaintext
$XDG_STATE_HOME/dakar/<repo-owner>/<repo-name>/<branch-slug>/reviews.toml
```

When `XDG_STATE_HOME` is unset, Dakar uses `~/.local/state`. Each completed
review appends a TOML `[[reviews]]` entry containing the reviewed head commit,
base commit, changed files, model set, findings count, summary, and metrics
JSON.

The invariant is simple: once Dakar reports a review as successfully recorded,
a later prepare step on the same branch must not include the recorded head's
ancestors again. Record failure must be visible.

> **Superseded recovery behaviour.** ADR 0002 moved recording out of the
> workflow entirely (see §4). The CLI now records every successful,
> non-skipped result directly, in-process, rather than only recovering
> after a workflow-side record-phase failure; a successful append stamps
> `recorded: { ok: true, stateFile, headCommit, recordedBy: "dakar-review" }`.
> `recorded.recoveredBy` and `metrics.recordRecoveredByCli` no longer exist. On
> append failure the CLI sets `ok: false`, `stage: "record"`, and preserves
> `recordInput` for manual retry.
>
> A successful result with incomplete planned finder coverage is deliberately
> exempt from that automatic append. Truncated files, admission-refused packs,
> or downgraded packs produce `recordWithheld` instead of `recordInput`; the CLI
> returns the result without writing review history, so the same head is
> reviewed again later.

## 8. Telemetry and cost accounting

ADR 0002 implements this section's original ledger aspiration (below) as
`metrics.ledger: LedgerEntry[]` in `types.ts`, priced by the versioned
`pricing.ts::DEFAULT_PRICING_TABLE` and enforced pre-dispatch by
`admission.ts::admit()`. Each `LedgerEntry` carries `callId`, `phase`, `lane`
(`luna-flex`, `terra-flex`, or `standard`), `model`, `serviceTier`,
`reasoningEffort`, `estimatedWorstCaseUsd`, `pricingTableVersion`, and
`attempts`; estimated and reported fields stay distinct, satisfying this
section's original requirement that estimates be marked as estimates. Reported
usage is not attached to individual ledger entries. Instead, the CLI reads the
`pi` extension's per-call usage log and attaches it to the top level of the
result: `metrics.reportedUsage` is an ordered array of
`{ model, usage: { input, output, cacheRead, cacheWrite } }` records, one per
model call, and `metrics.reportedTokens` is the summed totals across those
records using the same four keys. The live harness prices those records per lane
(`scripts/live-review-harness.mjs::priceReportedUsage`) and exposes a top-level
`reportedUsd` in its own summary output; that figure is not part of the
workflow result. `metrics` also carries `ledgerTotalEstimatedUsd` (the sum of
admitted worst-case estimates), `budgetUsd`, `reservedAuditUsd`, `spentUsd`,
`pricingTableVersion`, and `routingPolicy` (the sole live value is
`deterministic-flex-v1`). Audit-routing tallies (`auditCandidateCount`,
`overAuditCapCount`, `unknownAuditVerdictCount`, `duplicateAuditVerdictCount`,
`lunaDowngradeCount`, `truncatedFiles`) sit alongside the ledger to relate
spend to review coverage and outcome.

Cost recovery has three layers, now implemented as follows:

- Budget control: a per-review `budgetGbp` (default £0.15) applied to
  estimated worst-case costs by reserve-first admission — the audit estimate is
  reserved before any Luna finder dispatch, so an unaffordable review refuses
  (`stage: "admission"`) before spending on finders it could not afford to
  conclude. `maxLunaFlexCalls`, `transactionMaxFiles`, and `maxAuditCandidates`
  remain as complementary bounded caps. The default admits four initial finder
  packs and one audit; every retry still requires its own admission and may be
  refused when those initial calls reach their maximum caps.
- Attribution: `ledger` entries carry cost per call, phase, lane, and model;
  `admissionRefusals` and `lunaDowngrades` record what did not run, or ran only
  partially, and why.
- Evaluation: compare `metrics.ledgerTotalEstimatedUsd` and, once populated,
  the summed provider-reported `reportedUsd` against the configured `budgetGbp`
  converted through `pricingTableVersion`'s `usdPerGbp` snapshot, not against a
  per-file ratio (see the superseded-benchmark note in §1). Admission bounds
  estimates; provider-reported charges can exceed them when actual usage is
  higher than the estimator's assumptions.

The cost model stores the pricing table version used for each estimate in every
ledger entry. Provider prices change, so old runs remain auditable without
rewriting history.

## 9. Making reviews more useful to agents

A useful Dakar review should help an implementation agent decide what to fix
next. The report should prioritize:

- defects that can change runtime behaviour;
- command, shell, state, and trust-boundary errors;
- missing context that makes the workflow review the wrong range or wrong
  policy;
- false-positive patterns that should be routed to discard rules;
- tests that fail to isolate global state, persistent state, or external
  services;
- deterministic gaps only when no deterministic gate currently owns them.

The report should avoid:

- repeating formatting or spelling findings already covered by lint;
- treating file-size policy as a semantic blocker without an architectural
  migration path;
- listing every candidate when the verifier has already discarded it;
- hiding record or telemetry failures behind an otherwise useful report.

Each accepted finding should answer four questions: what is wrong, where it is,
why it matters, and what evidence proves it. Each discarded finding should
answer why it was rejected so prompt and routing changes can reduce similar
noise later.

## 10. Interfaces

The CLI contract remains:

```bash
dakar-review --repo-root "$PWD" --base origin/main
dakar-review --repo-root "$PWD" --base origin/main --telemetry
```

Stdout contains only the final result in JSON by default or `reportMarkdown`
when `--format markdown` is selected. Stderr contains progress, ODW run ids,
telemetry, and process-level errors.

In the inbound direction the CLI passes one JSON argument object to the
compiled workflow. `workflowArgsSchema` in `config.ts` validates that object,
including the review range, limits, routing, and policy hand-off, and
`preparedReviewSchema` validates its `prepared` member. Both are
`z.looseObject()` schemas: unknown keys at those two boundaries are retained
for forward-compatible hand-offs, omitted or invalid field values fall back to
the documented defaults through `optionalParsed()`, and a payload that fails to
parse altogether is treated as an empty object, so the workflow always receives
a usable configuration. Nested values follow their own schemas' unknown-key
rules instead of inheriting the boundary's, so a value such as
`modelSpecSchema` still rejects extra fields.

The workflow result contains (post-ADR 0002; see the superseded notes in §4,
§7, and §8 for what changed):

- `sarif`: the canonical SARIF 2.1.0 run containing normalized candidates,
  Terra decisions, deterministic gate evidence, provenance, dispositions,
  lane/tier metadata, cost ledger, reported usage, and pricing-table version;
- `findings`: compatibility projection of actionable SARIF results;
- `discarded`: compatibility projection of suppressed SARIF results;
- `verdicts`: audit decisions;
- `admissionRefusals`: finder packs refused by the budget controller before
  dispatch;
- `lunaDowngrades`: finder packs whose Flex retries were exhausted;
- `metrics`: run metrics, model assignment data, and the cost ledger (§8);
- `recordInput`: the deterministic review data the CLI records to review
  history; present until the CLI has appended it.
- `recordWithheld`: the reason and coverage counts for a successful review
  whose truncated, refused, or downgraded finder coverage makes it ineligible
  for recording; these results contain no `recordInput`.

The workflow no longer returns `resolvedConfig`, `recordAttempts`, or a
`recorded` field of its own; the CLI stamps `recorded` after a successful
in-process append, deriving the destination from its trusted repository and
state root rather than accepting a state-file path from workflow output.

`reportMarkdown` is a deterministic projection rendered from `sarif`; it is not
an independent evidence contract. Future GitHub annotations must project from
the same SARIF document. Existing raw candidates, verdicts, findings, and
discards remain only at the CLI compatibility/debug boundary.

## 11. Failure modes

- Missing explicit config, or range preparation failing: both run as CLI
  host code before ODW is invoked, and the CLI reports `stage: "config"` or
  `stage: "prepare"` without launching a model call.
- A configured blocking deterministic gate fails: the CLI returns
  `stage: "deterministic-gates"` with SARIF remediation evidence before ODW
  starts. The Flex ledger, spend, and audit reservation are all zero, and the
  head is not recorded. Passing and non-blocking outcomes continue normally.
- The audit's own admission reservation is unaffordable: the workflow
  returns `stage: "admission"` before any model call, including finder dispatch.
- A finder pack exhausts its Flex retries: it downgrades
  (`lunaDowngrades`), and the review continues with the surviving candidates
  rather than failing.
- The audit exhausts its Flex retries: the workflow returns a deferred
  result (`stage: "deferred"`, no `recordInput`), and the CLI records nothing
  so the head remains unreviewed.
- The audit references an unknown or duplicate candidate id: the workflow
  tallies it in `metrics.unknownAuditVerdictCount` or
  `duplicateAuditVerdictCount` instead of crashing.
- Trusted instruction loading cannot resolve the base, list a directory, read
  a blob, or complete within its timeout or buffer bound: the CLI fails the run
  closed with the existing prefixes (`cannot resolve trusted review base <ref>`,
  `cannot inspect <sha>:AGENTS.md`, `cannot read <sha>:AGENTS.md`) and records
  nothing.
- The root loader reports a symbolic link, a non-blob, an entry over 4 MiB,
  invalid UTF-8, a case variant, or a truncated root file as one stderr warning
  per diagnostic and continues with the trusted text or without that file. One
  entry can yield two warnings, for example an invalid UTF-8 file that is also
  truncated. The full instruction-scope diagnostic set
  (`range-instruction-changed`, `path-scope-changed`, `path-unresolvable`, and
  the nested-entry codes) is the 2.3.2 contract; until then the CLI emits only
  the root diagnostics.
- The audit does not return a valid verdict for every candidate: the
  workflow fails closed with `stage: "audit"` so nothing is recorded.
- The CLI's own append to review history fails: the result carries
  `stage: "record"` with `recordInput` preserved for manual retry.
- Telemetry follow times out: the CLI gives the possibly completed (and
  already billed) run a five-second result-recovery polling deadline. Each
  fetch is spawned without a process timeout, so the deadline bounds the
  retries rather than the duration of one fetch. A usable result is finalized
  and recorded as usual; otherwise the CLI reports `stage: "odw-logs"` with the
  same poll metrics, exits non-zero, and leaves the ODW run inspectable by run
  id.
- Result retrieval fails: `pollOdwResult()` in `scripts/odw-result-poll.mjs`
  is the read-only kernel that performs one immediate `odw result` fetch and
  retries at most once a second until the deadline, with the result fetcher,
  clock and sleeper injected so it never spawns, reads the wall clock, emits
  telemetry or builds an envelope. `waitForOdwResult()` in
  `bin/dakar-review.mjs` is the command unit: it reports one `odw_result_poll`
  event from a single metrics object and reuses that object in the failure
  envelope. A spawn error, a terminated fetch, a non-zero exit, or a zero exit
  whose payload is unparsable or lacks a boolean `ok` fails the retrieval with
  `stage: "odw-result"` and the matching `category` (`spawn_error`,
  `terminated`, `nonzero_exit` or `invalid_output`), and the head is not
  recorded.
- The final `odw result` fetch outlasts the polling deadline: the deadline
  bounds when the last attempt starts, not how long that attempt runs, because
  the CLI spawns the fetch without a process timeout.

## 12. Verification targets

The implementation must preserve these invariants:

- Review ranges do not include commits at or before the last recorded head that
  is an ancestor of `HEAD`.
- Missing value-bearing CLI flags fail instead of becoming boolean `true`.
- Shell commands generated for agents quote user-controlled refs and paths.
- Unknown or duplicate audit verdict ids do not abort the review; they are
  tallied in `metrics` instead.
- CLI-side configuration and preparation failures are returned with their
  owning `config` or `prepare` stage rather than escaping without phase
  context; workflow-side failures carry `admission`, `audit`, or `deferred`.
- Stdout contains one final result object or Markdown report, never progress
  text.
- Instruction applicability is sound and complete: every reported index
  refers to a directory that is a segment-wise ancestor of the path, every
  ancestor appears, and the chain's directory depths strictly increase, so the
  root file is first and the nearest file last. `packages/api` is not an
  ancestor of `packages/api-client`.
- Budget selection keeps a contiguous nearest-first run: the selected lengths
  fit the budget, the result is a prefix of the ranking, and when the result is
  shorter than the ranking the next ranked file would exceed the budget.
- Instruction text equals the blob at the trusted instruction commit. Working
  tree and reviewed-head edits never change it, and pi agents receive no
  context file from their working copy.
- Instruction failures fail closed: every Git failure during trusted
  instruction loading ends the run with exit status 1 and a `stage: "cli"`
  error carrying the documented prefix; no Git failure becomes a diagnostic.
- A completed review is recorded by the CLI in-process, or the CLI exits
  non-zero with `stage: "record"` and preserves `recordInput` for manual retry.
- Telemetry and cost fields mark estimated worst-case costs
  (`estimatedWorstCaseUsd`) differently from adapter-reported usage and cost
  (`reportedUsage`, `reportedUsd`).
- An admission refusal or a deferred audit never mutates the ledger beyond
  its own recorded refusal or deferral.
- The generated workflow contains exactly one literal `meta` export, no
  surviving module import or additional export, and exactly one `workflowMain`
  entry.
- The compiler rejects module-closure wrappers, dynamic imports, `import.meta`,
  a runtime module missing from the declared manifest, and output that fails
  the ODW-style asynchronous-function-body parse.
- A generated workflow rebuilt from unchanged source is byte-identical, and
  the content-freshness gate rejects a working-tree artefact that differs from
  its source without requiring a commit.
- TypeScript source uses erasable syntax, explicit `.ts` relative imports, and
  ambient rather than imported ODW primitives.

Pure source behaviour is verified through direct module tests. Compiler
negative probes and a loader-wrap parse verify the generated shape. Existing
ODW dry-run and CLI suites continue exercising the committed artefact, and one
isolated live smoke verifies review-history recording and the subsequent
already-reviewed skip. Future telemetry work still needs end-to-end fixtures
that exercise quiet mode, telemetry mode, failed record recovery, AGENTS-aware
prompting, and pricing-table changes in combination.

### Tested user-facing documentation examples

The published README, user's guide, and migration guide are executable parts of
the user contract, so their fenced examples are marked and checked against the
behaviour they describe. The shared example loader owns that document list;
maintainer documentation is intentionally outside the gate. Each published
fence must have a unique lower-case kebab-case marker immediately before it.
The gate rejects missing or malformed markers, unmarked or unterminated fences,
and duplicate identifiers, then exposes the extracted examples to CLI,
installer, and workflow tests.

The gate parses CommonMark with `markdown-it` 14.3.0, pinned as a development
dependency and installed by `npm ci`. Using a parser keeps fence recognition
aligned with Markdown semantics; keeping it in development dependencies adds no
runtime dependency to the shipped workflow or CLI. `npm run docs:check` runs
`npm run docs:examples:check` before TypeDoc.

## 13. References

- [CodeRabbit configuration reference](https://docs.coderabbit.ai/reference/configuration)
- [XDG Base Directory Specification](https://specifications.freedesktop.org/basedir/)
- [SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html)
- [SWR-Bench](https://www.semanticscholar.org/paper/2affab64adb964bef66df6e99be3db601b8256ff)
- [Agentic Code Review](https://www.semanticscholar.org/paper/b3c711a5b7583853784ced9a5ea4ad20ef2811b9)
- [Runtime-Structured Task Decomposition](https://www.semanticscholar.org/paper/a3e5974206faef2d75679a2a4ded4cd3d3c099a6)
- [df12-build ODW compilation](https://github.com/leynos/df12-build/blob/main/docs/odw-compilation-and-compile-time-testing.md)
- [esbuild API](https://esbuild.github.io/api/)
- [Node.js TypeScript support](https://nodejs.org/api/typescript.html)

## Optional graph distribution

Before interactive context warmup, the CLI may spend up to ten seconds of the
shared deadline preparing a graph from the pinned base and head. The
[related-change design](design/related-change-distribution.md) describes the
packet and planner. The host validates locations against Git blobs. The
workflow checks range identity and path coverage, then simulates admission
before dispatch. Graph mode reduces the sum of weights crossing shards using
same-kind exchanges. Context mode keeps ownership fixed. Invalid packets
restore the original plan. Additional context confers no reporting rights.

The result includes `metrics.distribution`. For an accepted packet, `before` and
`after` count weighted crossing edges, `swaps` counts exchanges and `pointers`
counts locations offered to reviewers. `partial` marks changed-only indexing.
`excluded`, `unresolved`, and `omitted` record excluded regular files,
unresolved observations, and discarded records. `native` counts native parser
uses across both trees. These diagnostics measure the available evidence and
assignment, independently of reviewer accuracy.
