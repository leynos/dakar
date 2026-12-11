# RFC 0001: Dispatch pre-merge custom checks

## Preamble

- **RFC number:** 0001
- **Status:** Proposed
- **Created:** 2026-12-08

## Summary

Dakar's policy file can declare custom pre-merge checks in the CodeRabbit
format. Since pull request #39, they are read from
`reviews.pre_merge_checks.custom_checks`. A check with a `command` already runs
as a deterministic gate before any model call. A check with only `instructions`
is model-mediated: Dakar currently places every such check, as prose, into
every finder pack and the audit. No instruction check receives its own verdict,
so its `mode: error` has no effect.

This Request for Comments (RFC) compares four ways to dispatch instruction
checks: inline (the current behaviour), one agent per check, relevance-gated
per-check agents, and grouped agents. It does not select one. It proposes a
benchmark against CodeRabbit on pinned pull requests, with each option selected
by a `--premerge-dispatch` workflow argument, and a decision recorded as an
Architecture Decision Record (ADR). If the results tie, the RFC recommends
grouped dispatch (Option D).

## Problem

The df12 example policy (`examples/df12-code-review.yaml`) defines 15 custom
checks, all instruction-only. As revised in PR #28, nine are `mode: error` and
six are `mode: warning`. Its current dispatch has three problems.

- **No verdict per check.** The finder schema returns candidates, and the audit
  returns one verdict per candidate identifier. A check that passes, or does
  not apply, leaves no record. Its `mode` cannot be enforced, and a reviewer
  cannot tell whether the check was considered at all.
- **Prompt cost grows with the policy.** Each finder pack carries the full
  instruction block, so prompt size grows with checks multiplied by packs. The
  block's size is not measured. Whether a long block dilutes the model's
  attention to the diff is a hypothesis for the benchmark to test, not a
  finding.
- **A shared envelope.** At the implemented pricing table of 2026-08-13
  (`src/workflows/dakar-review/pricing.ts`) and the default £0.15 budget (USD
  0.1905), admission reserves USD 0.10625 for the Terra audit. That leaves USD
  0.08425, which pays for 19 maximum-size Luna Flex calls at USD 0.004325 each.
  The four default finder packs use four of them, so the pack cap
  (`maxLunaFlexCalls`), not the budget, limits today's route. Any check
  dispatch that adds model calls competes for the remaining 15.

## Current state

This section describes `origin/main` at commit `8d5caf9`, which includes pull
requests #28 and #39. Line references are to that state.

The Open Dynamic Workflows (ODW) workflow receives a normalized policy from the
host CLI.

- **Parsing.** `scripts/review-config.mjs` delegates to `readReviewPolicy` in
  `scripts/review-policy.mjs`, which reads `reviews.pre_merge_checks` and
  applies the defaults. An omitted `mode` means `warning`, `mode: off` drops
  the check (line 113), and a check blocks only when its `mode` is `error`
  (line 129). The workflow schema in `src/workflows/dakar-review/config.ts`
  (lines 33 to 39) carries `blocking`, `command`, `gateId`, `instructions`, and
  `name`.
- **Command gates.** `scripts/deterministic-gates.mjs` executes only checks that
  have a `command`, in configuration order, before ODW starts. A blocking
  failure returns `stage: "deterministic-gates"`, as
  [the user's guide](../users-guide.md) (lines 217 to 237) and ADR 0002
  describe.
- **Instruction checks.** `policyGuidanceBlock` in
  `src/workflows/dakar-review/policy.ts` (lines 111 to 128) renders every check
  with `instructions` as `gateId (name): instructions`. Path instructions are
  filtered by changed path; custom checks are not. `taskPrompt` in
  `src/workflows/dakar-review/prompts.ts` (line 61) includes the block in every
  finder prompt, and `auditPrompt` (line 130) includes it in the audit prompt.
- **Result shapes.** A finder candidate carries an optional `policyRefs` array
  (`src/workflows/dakar-review/schemas.ts`, line 27). The audit returns one
  verdict per `candidateId`, with the statuses listed in `prompts.ts` (line
  123). Neither schema has a check identifier.
- **Deduplication and compaction.** `candidateKey` (`candidates.ts`, lines 27 to
  33) keys on path, line, and normalized title. Candidates have no category
  field (`types.ts`). `compactForAudit` (`candidates.ts`, line 161) first
  removes candidates with a repeated `candidateKey`, then orders by severity
  and caps the set at `maxAuditCandidates`, which defaults to 30 (`config.ts`,
  line 421). Candidates beyond the cap are returned as `over_audit_cap`
  discards, and `main.ts` (line 873) reports them in `evidenceDiscards`, so
  they are excluded from the audit but not dropped silently.
- **Finder packs.** `buildFlexFinderPlan` (`task-graph.ts`, line 209) groups
  changed files into packs of at most `transactionMaxFiles` (default 5), and
  caps the pack count at `min(maxTasks, maxLunaFlexCalls)`, where
  `maxLunaFlexCalls` defaults to 4. Files beyond that coverage window are
  reported as truncated.
- **Relevance task.** The
  [initial workflow design](../design/initial-workflow.md) (lines 336 to 342)
  describes a `premerge-relevance` task in which a `gpt-5.5` medium model
  drafts and a `gpt-5.5` high model approves. No source file implements it. The
  design predates the deterministic-first rule in ADR 0002.
- **Recently merged.** PR #28 refreshed the df12 policy. PR #39, for issue #37,
  reads checks from the v2 location, validates them against
  `schemas/dakar-review-policy.schema.json`, defaults `mode` to `warning`,
  drops checks with `mode: off`, and keeps inline injection of instruction
  checks. Both are merged, and this RFC builds on them.
- **Evidence.** [The review skill design](../review-skill-design.md), section
  4.4, compares Dakar with CodeRabbit on four pre-review fixtures. At low
  reasoning, Dakar missed a functional-correctness finding that CodeRabbit
  raised on `netsuke#545`. At medium reasoning, it accepted that defect at
  CodeRabbit's anchor. Section 4.4 records the comparison's confounds.

Instruction-only checks cannot block today. Only command checks reach a gate.

## Goals and non-goals

- Goals:
  - Choose the dispatch option by measurement against CodeRabbit's inline
    findings and pre-merge check statuses on the same pinned commits.
  - Give each relevant instruction check a verdict or an explicit citation, so
    that its `mode` has a defined meaning.
  - Keep dispatch inside the ADR 0002 admission envelope, with the audit
    reserved first.
  - Keep `inline` as the default route until an accepted ADR changes it.
- Non-goals:
  - Making instruction checks blocking. The benchmark measures whether a
    verdict could support blocking; it does not enable blocking.
  - Changing the command gate, the audit's statuses, or the finder's candidate
    contract, except for additive fields that a benchmark arm needs behind its
    flag.
  - Defining an applicability grammar for policy authors. That is an open
    question.
  - Posting results to GitHub or changing CodeRabbit configuration.

## Dispatch options

Each option changes how instruction checks reach the model. The command gates,
the audit reservation, and the Terra issue-set audit are unchanged across
options.

### Option A: Inline in every finder pack (current)

All instruction checks go into every finder pack and into the audit. Pack count
stays within `maxLunaFlexCalls`.

- **Recall.** Depends on the model noticing a check that applies to the code in
  a pack. Dilution by a long block is untested.
- **Verdict and blocking.** None. Silence cannot be distinguished from
  non-applicability, and `mode: error` has no effect.
- **Cost.** Call count is fixed by the pack cap. Prompt size grows with checks
  multiplied by packs.
- **Caching.** The check block follows the task-specific lines in `taskPrompt`,
  so it is not part of the stable prompt prefix. Moving the static block ahead
  of those lines would allow cache hits. The implemented pricing table prices
  cached Luna Flex input at USD 0.01 per million tokens, against USD 0.10
  uncached and USD 0.125 at the cache-write rate that admission assumes, so
  this change is cheap to measure.

### Option B: One agent per check, then dedupe

Each instruction check runs in its own agent with the diff, scoped to the
changed files and that check's text. A dedupe step merges the results into one
candidate set, keeping the source check for each candidate.

- **Recall.** Each check receives focused attention. This option has the highest
  expected per-check coverage.
- **Verdict and blocking.** Each agent returns `pass`, `fail`, or
  `not_applicable`, and a `fail` carries a citation. This needs a new
  host-validated output contract. `mode: error` could block on `fail`, but a
  model judgement becoming a merge gate needs its own precision evidence. ADR
  0002 keeps enforceable decisions in deterministic host code.
- **Cost.** Fifteen calls at the maximum pack cost are USD 0.065. With the audit
  reservation and the four file packs, the total is USD 0.188, which the
  default budget of USD 0.1905 admits with USD 0.002 to spare. A sixteenth
  call, or any rise in rates, would be refused.
- **Dedupe.** The exact key merges only candidates whose normalized titles
  match. Near-duplicates across checks need a model pass. The main correctness
  risk is a wrong merge: two checks flag the same line with titles that
  normalize to the same string, and one check's attribution is lost. This is a
  hypothesis for the benchmark to measure.
- **Compaction.** Fifteen agents may produce more candidates than the audit's
  cap of 30. Candidates beyond the cap are reported as `over_audit_cap`
  discards rather than dropped silently, but they are never audited, so a real
  finding past the cap is lost to the review.
- **Latency.** Fifteen concurrent calls, if the budget admits them.

### Option C: Relevance-gated per-check agents

A deterministic filter drops checks that cannot apply to the diff before any
dispatch. The surviving checks run as in Option B. An optional triage model
could decide ambiguous cases.

- **Examples.** A Rust compiler-lint check on a diff with no `.rs` changes. An
  observability check on a docs-only diff.
- **Predicate.** The filter needs an applicability predicate for each check.
  Neither the CodeRabbit schema nor the v2 Dakar schema defines one, and both
  close custom-check items to unknown keys, so a predicate would be a new Dakar
  extension alongside `command`. Until a predicate exists, the filter could use
  only the coarse path kinds from `classifyPath` in `task-graph.ts` (source,
  tests, config, and docs), or extension rules that policy authors would write
  themselves.
- **Cost.** Proportional to survivors. For a docs-only diff, the 12 checks
  outside the documentation group would plausibly drop, under the grouping in
  Table 1. The survivor distribution across real pull requests is unknown and
  is the first thing to measure.
- **Determinism.** The filter is deterministic. An LLM triage is not, and ADR
  0002 prefers deterministic decisions. The benchmark should run the filter
  alone first.
- **Risk.** A filter that drops a relevant check silently harms recall. Every
  drop must record the predicate that fired, as a `not_applicable` verdict.

### Option D: Grouped checks

Checks are grouped by theme, and each group runs in one agent. The group's
output carries one verdict per check identifier, so the per-check verdict
survives without a call per check. The 15 df12 checks fall into four themes,
with two checks that need a placement decision.

| Proposed group                                    | df12 checks                                                                                                | Count |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----- |
| Testing                                           | Testing (Overall); Testing (Unit and Behavioural); Testing (Property / Proof); Testing (Compile-time / UI) | 4     |
| Documentation                                     | User-facing documentation; Developer documentation; Module-level documentation                             | 3     |
| Architecture, maintainability, operability        | Unit Architecture; Domain Architecture; Architectural Complexity and Maintainability; Observability        | 4     |
| Security, performance, concurrency, and Rust lint | Security and Privacy; Performance and Resource Use; Concurrency and State; Rust Compiler Lint Integrity    | 4     |

_Table 1: Proposed grouping of the df12 instruction checks. Observability and
Rust Compiler Lint Integrity are placed by judgement; their placement is open.
Rust Compiler Lint Integrity could instead be a command check, which removes it
from model dispatch entirely._

- **Recall.** Fewer agents, each with more checks. Dilution within a group is
  smaller than the full block in Option A.
- **Verdict and blocking.** One verdict per check, from a group output keyed by
  `gateId`. `mode: error` applies to a check only when the host validates that
  verdict, as for Option B.
- **Cost.** Four calls are USD 0.017. With the audit reservation, four calls
  total USD 0.124 if the groups replace the file packs. If the groups run in
  addition to four file packs, eight calls total USD 0.141. Both fit the
  default budget.
- **Dedupe.** Fewer, larger outputs than Option B, so fewer cross-group merges.

### Comparison

| Topic                          | A: Inline                    | B: Per check                                   | C: Relevance-gated                  | D: Grouped                                            |
| ------------------------------ | ---------------------------- | ---------------------------------------------- | ----------------------------------- | ----------------------------------------------------- |
| Model calls                    | Up to 4 packs                | 15, one per check                              | Surviving checks, after a filter    | 4 groups                                              |
| Verdict per check              | No                           | Yes                                            | Yes, and each drop is recorded      | Yes, from a group output keyed by `gateId`            |
| `mode: error` can block        | No                           | Only after host validation and precision study | Only after the same                 | Only after the same                                   |
| Cost with audit (maximum size) | USD 0.124                    | USD 0.188 with four file packs; no headroom    | Depends on survivors                | USD 0.124 if replacing file packs; USD 0.141 if added |
| Dedupe burden                  | Lowest                       | Highest                                        | As Option B, for survivors          | Moderate                                              |
| Determinism                    | Model variance only          | Model variance per check                       | Filter deterministic; triage is not | Model variance per group                              |
| Main risk                      | Silent omission and dilution | Wrong merges and budget                        | Missing predicate; silent drops     | Dilution within a group                               |

_Table 2: Comparison of dispatch options. Costs use the implemented pricing
table of 2026-08-13 and the USD 0.1905 default budget, and assume every call is
at maximum size. The audit reservation is USD 0.10625 in every option._

## Proposed design

The RFC proposes a benchmark and a workflow argument, not a new default.

1. Add a
   `--premerge-dispatch inline|per-check|relevant|grouped|relevant-grouped`
   argument to the workflow, exposed through the CLI in the same way as the
   budget and coverage flags (roadmap item 7.6.1). The default is `inline`, and
   `inline` keeps its current prompt content.
2. Give instruction-check calls their own cap, for example
   `--premerge-max-calls`, so that file-pack coverage is the same in every arm.
   Each instruction call is recorded in the cost ledger with its stage and
   group.
3. For `per-check`, `relevant`, `grouped`, and `relevant-grouped`, require a
   host-validated verdict for each dispatched check: `gateId` must exist in the
   policy, `fail` must cite a location in the changed range, and
   `not_applicable` must carry a reason. The output field is additive.
4. Deduplicate in two steps. The existing exact key runs first. Candidates with
   the same path and lines within five of each other, but different normalized
   titles, go to a model pass, or to the existing audit, which already merges
   overlapping findings. Every merged candidate keeps the set of source
   `gateId`s, so attribution is never lost.
5. Record per-call prompt size, `policyBlockBytes`, so that the cost of Option A
   is measured rather than assumed.

For screen readers: the flowchart runs the command gates, reserves the audit
budget, and then runs the instruction-check arm and the file packs in parallel.
Both feed deduplication, compaction, the audit, and reporting.

```mermaid
flowchart TD
  A["Resolve config and range"] --> B["Run command gates"]
  B -->|blocking failure| C["Stop at deterministic-gates"]
  B -->|pass or non-blocking| D["Reserve Terra audit budget"]
  D --> E["Instruction-check arm (proposed)"]
  D --> F["Luna Flex file packs"]
  E --> G["Deduplicate and compact"]
  F --> G
  G --> H["Terra issue-set audit"]
  H --> I["SARIF and report"]
```

_Figure 1: Proposed insertion point for instruction-check dispatch. The arm
runs beside the file packs and shares the admission envelope with them._

## Requirements

### Functional requirements

- `inline` produces the same prompt content and results as the current route.
  The prompt reordering for caching is a separate change and is measured
  separately.
- Each dispatched instruction check yields one verdict (`pass`, `fail`, or
  `not_applicable`) with a reason, or the run records why it did not.
- `relevant` records every check it drops, with the predicate that dropped it.
- No arm makes instruction checks blocking.
- Every candidate keeps the set of source `gateId`s through deduplication.

### Technical requirements

- The host selects the arm. No model chooses it.
- The audit reservation precedes instruction calls and file packs, as ADR 0002
  requires.
- Instruction calls are admitted through the existing admission controller and
  count against their own cap.
- Verdicts are validated by host code. Model output is never trusted for
  `gateId`, paths, or line ranges.
- Each benchmark run uses isolated review state, as
  `scripts/live-review-harness.mjs` already does through `--state-root`.
- Generated artefacts are rebuilt with `make workflow-build`, and
  `make workflow-freshness` must pass.
- The host-side dispatch, validation, and deduplication code carries fast-check
  property tests, the repository's property-testing tool for TypeScript, for
  these invariants:
  1. Every dispatched instruction check yields exactly one validated verdict,
     or the run records why it did not.
  2. The `relevant` filter records every check it drops, with the predicate
     that dropped it.
  3. Every merged candidate carries the union of its sources' `gateId`s.
  4. The exact-key step merges only candidates with equal `candidateKey`s; any
     other merge comes from the recorded model pass.
  5. The audit cap never loses a candidate: every candidate is either audited
     or reported as an `over_audit_cap` discard.
  6. Host validation rejects any verdict whose `gateId` is not in the policy, or
     whose path or line range falls outside the changed range.

  These invariants range over arbitrary check sets, candidate sets, and merge
  orders, so a table of hand-picked cases cannot show that they hold. The
  benchmark measures model quality; it does not replace these tests.

## Compatibility and migration

- The default stays `inline`, so no existing review changes when this RFC is
  accepted.
- The benchmark policy sets an explicit `mode` on every check, so the default
  change in PR #39 does not affect it. The default change matters for command
  checks that omit `mode`, which currently block and would become non-blocking.
  This RFC does not alter that.
- No arm gives instruction checks blocking power. Any later change needs its own
  ADR.
- Review history is unaffected: benchmark runs write to isolated state.
- When the flag lands, `docs/users-guide.md`, `docs/developers-guide.md`, and
  `docs/dakar-review-design.md` must be updated, as `AGENTS.md` requires for
  contract changes.

## Alternatives considered

### Variant of Option A: Verdict-bearing inline output

Keep one inline call per pack, but require the finder to return one verdict per
instruction check it saw. This adds no calls and yields a verdict per check
that the pack actually saw. Its risk is that the model fills in verdicts
without evidence, so the host must validate every verdict. The RFC does not
treat it as a separate arm, but the benchmark may run it as a sub-arm of
`inline` if the variant is cheap to implement.

### Model triage for relevance

The `premerge-relevance` task in the initial workflow design adds a
non-deterministic call before dispatch. It is deferred until the deterministic
filter in Option C has been measured. ADR 0002 prefers deterministic decisions
where the same inputs must produce the same result.

### Standard processing or the Batch API for per-check agents

Rejected by ADR 0002. Standard processing has no fallback control, and Batch
changes the operating contract.

### Converting checks to commands

Not a dispatch option, but complementary. Where a check can be expressed as a
command, policy authors can make it a command gate, which ADR 0002 prefers and
which removes it from model dispatch.

## Benchmark plan against CodeRabbit

### Corpus

The corpus is the set of CodeRabbit review rounds in
[`evals/coderabbit-rounds/`](../../evals/coderabbit-rounds/README.md): 58 first
CodeRabbit reviews of merged pull requests from 43 public `leynos/*`
repositories. Each round is pinned by merge base and head commit, both tagged
on the remote as `refs/tags/dakar-eval/pr-<n>-base` and `-head`, and listed in
`scripts/live-corpus.json` under a `cr-round-<tier>` tier, so the live harness
can replay it. `scripts/coderabbit-rounds-cli.mjs` recorded the rounds and can
add more.

| Diff tier         | Changed files | Arms run        | Rounds |
| ----------------- | ------------- | --------------- | ------ |
| `cr-round-tiny`   | 1             | A, B, C, C+D, D | 8      |
| `cr-round-small`  | 2 to 5        | A, B, C, C+D, D | 13     |
| `cr-round-medium` | 6 to 20       | A, C, C+D, D    | 19     |
| `cr-round-large`  | More than 20  | A, C, C+D, D    | 18     |

_Table 3: Corpus tiers and the arms each runs._

- By most-changed file kind, the rounds are 18 Rust, 16 Python, 6 TypeScript, 2
  JavaScript, 13 documentation and 3 configuration rounds. Results are reported
  by toolchain as well as by tier, but the cells are uneven, so a per-toolchain
  result is indicative only.
- 47 rounds carry 173 inline findings between them. The 11 rounds without
  findings test precision.
- Every round records CodeRabbit's pre-merge check results, recovered from the
  edit history of its summary comment. Fifty-five rounds carry both the 4
  built-in checks and the 10 df12 organization checks. `netsuke-pr-1274`
  carries only the 10 df12 checks, and the two `leynos/concordat` rounds
  (`concordat-pr-433` and `concordat-pr-440`) carry only the 4 built-in checks.
  Of the 15 checks in `examples/df12-code-review.yaml`, 10 appear in the
  records with a CodeRabbit status. Five appear in no record: Security and
  Privacy; Performance and Resource Use; Concurrency and State; Architectural
  Complexity and Maintainability; and Rust Compiler Lint Integrity. Dakar's
  verdicts on those five have no CodeRabbit status to agree with, and the
  adjudication protocol has no item for them, because its pre-merge items come
  from the records. Record names differ from policy names in case (for example,
  `User-Facing Documentation` for `User-facing documentation`), so matching
  must ignore case.
- Each round is CodeRabbit's first review, which covers the whole change. This
  removes the incremental-round confound recorded in section 4.4 of the review
  skill design.
- The nine `skill-*` fixtures in `scripts/live-corpus.json` stay as directional
  context. They are not part of the benchmark.

Why 58: the tiers hold 8 to 19 rounds each, so one unusual pull request cannot
decide a tier. At this size the benchmark can still show large differences
only. Recall differences of a few percentage points are not resolvable, and the
decision criteria respect that.

### Reference

- CodeRabbit's inline findings in each round are the recall reference, and its
  pre-merge check statuses (passed, warning, failed, or inconclusive) are the
  per-check reference. Both are already recorded, with the review URL, commit,
  and submission time.
- Adjudication follows the corpus's
  [adjudication protocol](../../evals/coderabbit-rounds/adjudication-protocol.md):
  a single judge or a heterogeneous panel, blind to the tool and the arm,
  calibrated against a human-labelled gold subset, with agreement recorded. It
  classifies each CodeRabbit inline finding and each accepted Dakar finding in
  every arm, including Dakar findings that CodeRabbit did not report, because
  precision counts them. A finding is real if a maintainer would accept it as a
  valid concern on the pinned commit; partially valid findings count towards
  recall. Each round is judged against the current review configuration. The
  outcome is written to each round record's `adjudication` field.
- Attribute an inline finding to a check only where the CodeRabbit check
  status named it, or where a check's text clearly covers the finding. Record
  such attributions as adjudicator judgements.
- Confounds: CodeRabbit used repository scripts and configuration that Dakar
  does not see, and may hold repository learnings that are not visible here.
  Some check results are `inconclusive`, which is CodeRabbit's own outcome.
  Recall is reported as recall against CodeRabbit, not against ground truth.
- The primary condition holds the df12 policy fixed for every Dakar arm, which
  isolates dispatch. CodeRabbit ran the df12 organization checks on 56 of the
  58 rounds, so its statuses are a like-for-like reference for the 10 policy
  checks it reports, in those rounds. The other five policy checks have no
  reference (see Corpus). A secondary condition runs arm `relevant` with each
  repository's own policy, where one exists and differs from the df12 policy,
  against CodeRabbit's check statuses.

### Arms and fixed inputs

- Arm `inline`: the baseline, which is the route after PR #39.
- Arm `per-check`: tiny- and small-tier rounds only, as the upper bound.
  Fifteen calls per review.
- Arm `relevant`: the deterministic filter alone. A triage model is a second
  sub-arm, run only if the filter drops too few checks to change cost.
- Arm `grouped`: four groups from Table 1.
- Arm `relevant-grouped`: the deterministic filter applied to `grouped`. It
  drops filtered checks from their groups and skips any group left empty, so
  the combined route that Table 4 may select is measured directly.

Held fixed across arms: commits; the Luna and Terra models and reasoning effort
from the ADR 0002 amendment of 2026-10-11; the Terra audit; the df12 policy;
the file-pack cap (`maxLunaFlexCalls` at its default of 4); and the budget. The
budget is raised to £0.20 (USD 0.254 at the table's rate) for every arm. The
worst case in any arm is fifteen instruction calls, four file packs, and the
audit, which together cost USD 0.188. The default budget admits that with USD
0.002 to spare, so the raise keeps a margin against estimate drift. The first
attempt of every call is then admitted in every arm.

Retries are not covered. The Flex retry path admits and charges each retry
against the same budget before it runs (`callWithFlexRetry` in
`src/workflows/dakar-review/main.ts`), and the default of three attempts allows
two retries per call. In the worst case, the 19 maximum-size Luna calls of
`per-check` would need about USD 0.353 with every retry and the audit, before
any audit retry, so a run with many retries can have one refused. The benchmark
does not raise the budget to cover that case, because a refused retry is what
the arm would do in use. Instead:

- each refused retry is recorded as a deferral, with its arm, stage, and check
  group;
- a run with a refused retry stays in the comparison, and any check left
  without a verdict counts as uncovered, so the refusal costs the arm coverage
  and recall rather than disappearing; and
- the analysis is repeated with those runs excluded, and a decision that
  changes under the exclusion is reported as unsettled.

The ADR's budget ceiling applies to estimated worst-case cost, and reported
charges can exceed it (ADR 0002, amendment of 2026-11-15), so each run records
both figures.

### Metrics

- **Strict recall:** adjudicated-real CodeRabbit inline findings matched by an
  accepted Dakar finding. A match needs the same file, an anchor within five
  lines, and an adjudicated `same_issue` label: both findings describe the same
  defect. Two unrelated defects near each other do not match. The five-line
  window is a proposed starting point. The protocol's semantic and lenient
  recall (adjudication protocol, §7.2) are reported under those names.
- **Precision:** accepted Dakar findings adjudicated `valid` or
  `partially_valid`, divided by accepted Dakar findings with a non-abstained
  label, including those CodeRabbit did not report. Abstentions are reported
  beside it (adjudication protocol, §7.2).
- **Per-check coverage:** relevant checks with a verdict or citation, divided by
  relevant checks. Relevance is adjudicated blind to the arm.
- **Per-check status agreement:** Dakar verdicts that match CodeRabbit's status
  for the same check, where CodeRabbit reports a conclusive status for it.
  CodeRabbit colours a failed check by its `mode` (`warning` or `error`), so
  agreement compares outcomes, not severity: Dakar `fail` agrees with CodeRabbit
  `warning` or `error`, and Dakar `pass` agrees with CodeRabbit `pass`.
  CodeRabbit reports a check that does not apply as `pass`, so Dakar
  `not_applicable` agrees with `pass` and is also counted separately. Every
  other pair disagrees. A check with `mode: off` is not dispatched, and an
  inconclusive or missing CodeRabbit status is excluded and counted. Per-check
  reference agreement, against the adjudicated `referenceVerdict`, is reported
  beside this metric. It also covers the stale inconclusive results that the
  protocol scores for Dakar (adjudication protocol, §7.2).
- **Duplicate rate** before and after deduplication, and **wrongly merged
  findings**, meaning merged pairs that adjudicate as distinct.
- **Cost:** reported USD per review, from `reportedUsd` in the harness summary
  (see `docs/review-skill-design.md` section 4.5), and USD per accepted real
  finding. Cost is also split by stage and check group, as ADR 0002 requires.
- **Wall-clock time** per review.
- **Variance:** the spread across three repeats per arm and round. Report the
  median and the range, and treat a difference as real only when it exceeds the
  range.
- **Deferrals:** Flex deferrals, refused calls, and refused retries per arm,
  with the number of runs that had any, reported so that arms with more calls
  are not compared unfairly.

### Resource estimate

In the primary condition, arms `inline`, `relevant`, `relevant-grouped`, and
`grouped` run 58 rounds three times each, which is 174 runs per arm.
`per-check` runs the 21 tiny and small rounds three times each, which is 63
runs. Using the worst-case costs above, the primary condition costs at most
about USD 115 over 759 runs: 174 runs for `inline` at up to USD 0.124, 174 runs
each for `grouped` and `relevant-grouped` at up to USD 0.141, and 174 runs for
`relevant` and 63 for `per-check` at up to USD 0.188.

No round in the current corpus needs the secondary condition. 56 rounds ran the
10 df12 organization checks, and the two `leynos/concordat` rounds ran
CodeRabbit's built-in checks only, so no repository has a policy of its own
that differs from the df12 policy. The secondary condition runs arm `relevant`
only, because it needs a verdict per check and no grouping of another
repository's checks exists. A round added later from a repository with its own
checks runs it three times, with the instruction-call cap at fifteen, so it
adds three runs and up to USD 0.564. The plan's worst case is therefore 759
runs and about USD 115.

These are admission bounds for first attempts, not provider bills. Retries are
bounded by the same per-run budget of USD 0.254, so no run can exceed it in
estimated worst-case cost, and typical spend will be lower.

### Phases and milestones

1. **Accept the RFC for benchmarking.** Agree the adjudication protocol and the
   selection criteria.
2. **Build the corpus.** Done: `evals/coderabbit-rounds/` holds 58 tagged
   rounds, each with its CodeRabbit review URL, inline findings, and pre-merge
   check results.
3. **Implement the arms behind the flag.** Land the argument, the verdict
   output, and the separate call cap, with `inline` default. Exit: the current
   route's tests pass unchanged, and each arm has contract tests.
4. **Collect and adjudicate the reference.** Exit: every CodeRabbit inline
   finding and check status is adjudicated, and agreement is recorded.
5. **Run the arms.** Exit: every run has a cost ledger and an isolated state
   root.
6. **Analyse and decide.** Exit: an ADR is accepted, or the RFC records why no
   decision was reached.

Phase 3 depends on the v2 policy from PR #39, which is merged. Phase 4 can
proceed in parallel with phases 1 and 3.

### Dependencies

- Roadmap item 3.3.1 (an evaluation fixture from a real run) and item 3.3.2
  (scoring future changes against it) are open. Automated scoring needs them.
- Roadmap item 7.5.3 (comparing routes on adjudicated fixtures) is open. This
  benchmark can satisfy its adjudicated-corpus requirement for the dispatch
  question only.
- Phase 3 depends on PR #28 and PR #39, which are merged.

## Decision criteria

The thresholds below are proposals, to be confirmed before any run.

| Observed result                                                                                                                                                                                     | Decision                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `per-check` beats both `inline` and `grouped` on recall beyond the spread, with equal precision, at no more than 1.5 times the cost per accepted real finding                                       | Adopt `per-check` for the small tier only, under an ADR-approved budget. Choose the route for the other tiers by the rows below.                       |
| `grouped` ties or beats `inline` on recall, and costs no more per accepted real finding, within the spread; `relevant-grouped` matches `grouped` on recall and costs less, with every drop recorded | Adopt `relevant-grouped` (Option C as a filter on Option D).                                                                                           |
| `grouped` ties or beats `inline` on recall, and costs no more per accepted real finding, within the spread                                                                                          | Adopt `grouped` (Option D).                                                                                                                            |
| `grouped` loses to `inline` on recall or on cost per accepted real finding beyond the spread                                                                                                        | Keep `inline`. Add the verdict variant only if coverage needs it for `mode`.                                                                           |
| Any result                                                                                                                                                                                          | Blocking stays disabled. A separate study of `fail` verdicts is required first. Proposed: at least 20 `fail` verdicts, with precision of at least 0.8. |

_Table 4: Decision criteria. The route rows are applied in order, and the first
match decides; the last row applies whatever the route. A materially better
`per-check` result is tested first, so that a tie between `grouped` and
`inline` cannot hide it, but it decides only the small tier. A `grouped` win or
tie over `inline` selects `grouped`, as the recommendation states, unless
`relevant-grouped` matches its recall at lower cost; a `relevant-grouped`
result with lower recall therefore cannot leave the choice undecided._

The decision is recorded as a new ADR. Its number is allocated at acceptance;
0005 is the next free number at the time of writing.

## Risks

- **Corpus bias.** The df12 policy's conventions on testing, documentation, and
  architecture may not match other repositories. Every round comes from a
  `leynos/*` repository that ran the df12 organization checks or none, so an
  arm may look better or worse for reasons that do not transfer. Reporting by
  toolchain partly mitigates this now, and the secondary condition will once
  the corpus includes a repository with checks of its own.
- **CodeRabbit non-determinism and cost.** CodeRabbit's output varies across
  runs and rounds, and its spend is not visible to this benchmark. Recall is
  reported against CodeRabbit's findings, not against ground truth.
- **Adjudicator bias.** Adjudicators may favour one tool's findings. Blind
  adjudication and agreement measurement limit this, but do not remove it.
- **Small sample.** Effects smaller than the repeat spread will not be resolved.
- **Wrong merges.** Deduplication can hide recall losses if it merges distinct
  findings.
- **Provider deferral.** Flex deferrals can fail runs unevenly across arms.
  Deferrals are counted per arm and are not silently dropped.
- **Scope creep into blocking.** A good verdict result could tempt a
  blocking change. This RFC excludes that, and the decision criteria require a
  separate study.

## Open questions

- What applicability grammar, if any, should policy authors use for Option C?
  The v2 schema closes custom-check items, as CodeRabbit's does, so any
  predicate is a Dakar extension that makes the file invalid for CodeRabbit,
  like `command`. Is that acceptable while configurations are shared?
- Should a model `fail` ever block, and at what precision? Who owns that
  threshold?
- Is the optional `policyRefs` field reliable enough for attribution, or should
  check identifiers be assigned by the host?
- Is the separate dedupe pass needed, given that the Terra audit already merges
  overlapping findings? The benchmark should test both.
- Would 15 instruction candidates push the audit past its cap of 30, and would
  that cap need to count per check?
- How much does CodeRabbit's output vary between reruns on the same commit? The
  benchmark records what is observed, but has no independent measure.

## Recommendation

Run the benchmark before choosing. If the results tie, adopt Option D (grouped
dispatch) as the instruction-check route, unless the `relevant-grouped` filter
matches it at lower cost (Table 4), for four reasons.

1. It yields a verdict per check from a host-validated, group-keyed output,
   without one call per check. Verdicts give `mode` a defined meaning.
2. Its call count is fixed by the grouping, so admission can be decided before
   dispatch. Option C depends on a relevance predicate that neither schema
   defines. Option B needs USD 0.188 with the audit and four file packs, which
   leaves no headroom in the default budget.
3. Its groups follow the structure of the df12 policy, so a policy author can
   read the output against a theme.
4. Option C remains available as a layer. A deterministic filter can drop empty
   groups later without changing the group contract, and the `relevant-grouped`
   arm measures that combination.

Option D fits the default budget whether its groups replace the file packs (USD
0.124) or run beside four of them (USD 0.141). The recommendation does not
enable blocking for instruction checks.
