# Distributing related changes across review shards

**Proposal, 29 December 2026.** Base revision
[`cb2e748`](https://github.com/leynos/dakar/tree/cb2e74898e9166ad2a6ff3041028357ac12d9c49).
This document specifies a candidate implementation for
[roadmap item 6.1.2](../roadmap.md#61-static-analysis-and-codegraph-ingestion).
It leaves that item's prerequisite, 6.1.1, and the shipped defaults in place.

## Decision

Keep exactly one owner for each changed path. Use an optional local code graph
to put related changes of the same kind in the same shard and to give each
shard a short list of relevant locations outside its assignment. Each location
answers a specific question, such as which caller still relies on the old
argument order. Several shards can consult the same location. Only its owner
can report a finding against a changed path.

For example, a change to a parser may make four flags mandatory. A production
caller could still omit them, a test could encode the old invocation, and a
guide could give a broken command. Keep the parser and caller together when
capacity permits. Point the test and guide reviewers to the parser definition.
Each reviewer checks the actual contract at the reviewed commits. A missing
graph edge leaves the reviewer free to find the definition with Git.

### Why this approach

- Alibaba's [local planner][al-plan] validates ownership and prompt fit before
  adding [bounded related context][al-context]. Its [grouping prompt][al-group]
  permits overlapping suggestions. Dakar can retain the separation of evidence
  from ownership and avoid an extra model call by using local relationships.
- [Kodus's investigation procedure][kodus] follows changed methods into callers
  and concrete implementations and asks which question each read will settle. A
  location and relation give a reviewer a starting point. A link alone cannot
  establish a defect.
- [Dias and colleagues][untangle] grouped fine-grained edits into tasks using
  developer-labelled changes. This motivates looking at changed symbols before
  combining information at file level. Dakar lacks editor event history and
  must still account for every file.
- [Çatalyürek and colleagues][balanced] survey balanced graph partitioning.
  The relevant objective here is the weight of links crossing shard boundaries
  under fixed capacities. Unconstrained community discovery can leave one
  oversized group and many isolated files.
- In a [controlled experiment with 28 developers][experiment], decomposition
  increased context seeking and reduced incorrect reports without increasing
  the number of defects found. The result concerns human reviewers. Measure
  missed issues and incorrect reports separately for Dakar.

## Baseline and boundaries

At the base revision, [the CLI](../../bin/dakar-review.mjs) prepares the
unreviewed range, runs trusted deterministic gates, and calls
[`warmReviewedContextIndex`](../../scripts/context-warmup.mjs). The optional
[CodeGraph tool guidance](../../scripts/context-tools.mjs) describes
interactive queries. A warm index gives no guarantee that its contents match
two immutable revisions. It cannot determine ownership.

[`buildFlexFinderPlan`](../../src/workflows/dakar-review/task-graph.ts) groups
paths by kind and chunks each group in prepared order. With a file limit of
five, a source change and the caller immediately after the fifth path can land
in different shards. The [workflow](../../src/workflows/dakar-review/main.ts)
checks the shard cap and estimates all calls before dispatch. Preserve those
checks and the audit reservation in [ADR 0002][cost].

Expose three planning modes on the host, selected by `--change-distribution`.
The default `path` runs the existing route. `context` supplies related
locations with unchanged ownership. `graph` also refines ownership. Reject
unknown mode names at argument parsing. Neither a reviewed file nor a graph
provider can select the mode, model, budget, or commands. The representative
dry run reports the selected mode and effective cap without launching a
provider or claiming actual coverage.

## Build a bounded graph on the host

### Bind paths to the range

The CLI owns range selection. Before enabling graph modes, change
[`changedFiles`](../../scripts/review-state.mjs) to use raw NUL-delimited Git
output. The current line split can turn a quoted filename into a different
path. Use one path table for preparation, candidate validation, and planning.
Read the same base and head with explicit rename detection and NUL-delimited
name and status records. Match the prepared new name for a rename, retaining
its old name as a base alias. A deletion uses its base name. A copy, if
reported, owns only its destination. A delete and add without a detected rename
remain distinct. Never fold case or normalize Unicode.

Reject an ambiguous, duplicate, unsafe, or undecodable ownership table during
preparation. A discrepancy confined to the optional alias map disables graph
planning. Compare the table against an independent NUL-delimited Git name list
using identical diff options. Keep binary paths, submodules, unsupported files,
and changes to instructions in the ownership table even when indexing excludes
them. Follow [ADR 0004][instructions] for trusted instruction discovery. The
graph cannot confer authority on a neighbouring file.

### Select a provider

Add a host adapter after successful gates in `prepareLiveReview`. In graph
modes, allow up to ten seconds for extraction and give advisory warm-up the
remainder of one shared 30-second context deadline. Honour
`DAKAR_SKIP_CONTEXT_WARMUP` for both. A missing helper or unavailable isolation
falls back to path planning. Keep existing interactive Model Context Protocol
(MCP) commands advisory. They have a different interface from the npm library.

Use a separately installed, version-locked Node helper outside Open Dynamic
Workflows (ODW). Resolve its absolute path from trusted host configuration,
never from a project install. Do not download code at review time. Keep the
workflow's import restrictions in [ADR 0001][compile]. The proposed helper runs
without credentials or network access and can read only its runtime and two
private snapshot directories. Require an enforced filesystem boundary,
including for configuration resolution. An explicit file list alone does not
confine a resolver. Run no repository hooks, scripts, external diff drivers, or
package installation.

Materialize regular Git blobs from each tree, skipping symlinks, submodules,
binary content, instruction files, and paths outside repository policy. Never
follow a symlink to fill a gap. Start with a ceiling of 5,000 eligible files,
64 MiB total per tree, and 1 MiB per file. Visit changed paths first, then
remaining paths in byte order. Exclude individual oversized files with a count.
If a tree exceeds the total limits, use only changed paths in both trees and
mark coverage partial. If even that exceeds a limit, abandon the graph. Kill
the helper and its children on timeout, memory limit (initially 1 GiB), or
output overflow. Remove private snapshots on exit. Disable disk caching in the
first version.

For each snapshot, call [`buildProjectIndexFromFiles`][core-index] with the
manifest and `cache: "off"`. Read internal file dependencies from
`index.graph.edges`. Build the [detailed symbol graph][core-symbol] with a
50,000-edge limit. Use [`findCallHierarchy`][core-call] at depth one in both
directions for definitions intersecting changed hunks. Include calls whose call
site changed even if their target stayed constant. Cap each query at 16 symbols
and four sites per symbol. Record truncation, unresolved targets, and backend
selection. Discard ambiguous targets and external package names. A partial
graph is useful only as positive evidence. Never infer that a symbol has no
callers from an empty result.

### Convert observations to relationships

The host checks every endpoint against the snapshot manifest and each line
against its blob. Convert source coordinates to one-based lines. Keep separate
base and head observations so removing a call does not erase its evidence. Use
old and new hunk intervals from a zero-context diff. A zero-length interval on
one side contributes no changed lines there. Use the other side for a deletion
or addition.

Give each unordered file pair its strongest applicable score. Retain the
direction, revision, and location for the reviewer. These starting weights are
hypotheses.

| Score | Required evidence                                                                                                               |
| ----: | ------------------------------------------------------------------------------------------------------------------------------- |
| 8     | A resolved call with a changed call site or changed target definition.                                                          |
| 5     | A resolved reference to a changed definition, or a direct, precise file import touched by a hunk.                               |
| 3     | A changed test, example, or configuration line names an exact repository path or references a uniquely resolved changed symbol. |
| 1     | A direct internal import with no changed binding and both files changed.                                                        |

For precise imports lacking a site, require a unique matching specifier on a
changed line before assigning five. Resolve documentation links against the
containing directory and literal repository paths against the root. Discard
ambiguous names. Never use directory proximity, a shared dependency, or a
common identifier alone. Count a pair once across tools and revisions so a
large number of repeated calls cannot dominate the plan. Drop a score-one link
if either endpoint has more than eight distinct neighbours in the deduplicated
graph. Keep up to eight strongest neighbours per changed endpoint, taking the
union of selections. Resolve ties by head before base, relation order in the
table, path bytes, then line. Preserve isolated files.

## Deliver validated data to the workflow

Add a versioned optional `changeGraph` field to the prepared review types and
[boundary schema](../../src/workflows/dakar-review/config.ts). The host builds
the packet and the workflow independently checks its structure and references.
Use a strict, bounded sub-schema with the following fields.

| Field                      | Meaning and check                                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version`, `mode`          | Literal version 1 and the requested host mode.                                                                                                         |
| `reviewBase`, `headCommit` | Exact prepared commit identifiers.                                                                                                                     |
| `paths`                    | Indexed records of base and head names, each nullable on one side. Changed entries come first in prepared order. Additional entries are context only.  |
| `edges`                    | Directed records with source and target indices, side, relation enum, and one-based location for each endpoint. At least one endpoint must be changed. |
| `provenance`               | Provider name, locked version, backend, and counts of omitted and unresolved records.                                                                  |

Carry only locations, never prose, raw source, commands, or provider scores.
Use the relation values `changed-call`, `changed-reference`, `literal-link`, and
`import`, in descending score order. Classify a precise import on a changed
line as `changed-reference`. Calculate scores from the relation enum in the
workflow. Require the changed prefix to match the complete prepared list.
Reject loops, duplicate pairs, out-of-range indices, absent side paths,
malformed paths, and unexpected fields. Limit the packet to 256 KiB of UTF-8
JSON, 2,048 edges, and 512 context-only paths. Select edges in descending score
and stable tie order, dropping whole records and unused context paths when
necessary. Count omissions. If the mandatory prefix cannot fit, use the path
plan. Bound provider stdout at 4 MiB before parsing and reject partial JSON.
Parse optional graph data separately so an invalid graph can never invalidate a
valid base review.

The CLI currently passes the entire serialized input as one argument. For graph
modes, send the complete input through ODW's `--args @file` form in both quiet
and telemetry launches. Write a mode-0600 file in a private run directory
outside the reviewed tree, remove it once ODW has read it, and clean it up on
launch failure. Never place provider credentials in that file. Exercise both
launch paths with a maximum-size packet. If the file cannot be prepared,
discard the graph before launching the baseline. A lost run identifier after
launch must use existing recovery, never a second dispatch.

## Refine ownership without adding calls

Retain the current pack order, task identifiers, model lane, per-kind finding
limits, and file counts. For kind `k` containing `n[k]` files and a positive
file limit `F`, the required count remains `sum(ceil(n[k] / F))`. Compare that
number to `min(maxTasks, maxLunaFlexCalls)` before refinement. Defaults are
five files, 64 tasks, and 16 finder calls. If coverage exceeds the cap, return
the existing planning failure with the required count, cap, and uncovered
paths. Dispatch nothing.

Use [the existing task graph](../../src/workflows/dakar-review/task-graph.ts)
as the starting partition. In graph mode, minimize the sum of scores of
changed-file pairs with different owners. Only pairs within one kind are
movable. Cross-kind links still guide evidence gathering. This restriction
keeps source and documentation finding allowances and policy selection
comparable with the baseline.

1. Build a lookup from file index to shard and a symmetric pair-weight map.
   Sort movable edges by descending score, then ascending ordered endpoint
   indices. Ignore unchanged context vertices for ownership.
2. Visit each crossing edge in that order. For each endpoint, consider
   exchanging it with each member of the opposite shard except the other
   endpoint. Reject exchanges that violate an instruction-scope or policy
   isolation constraint. Recompute the cut reduction using only edges from the
   two exchanged files to the other members of those two shards. Their mutual
   edge stays cut. Links to other shards cannot change the score.
3. Apply the largest strictly positive reduction. Break ties by the moving
   index and then the displaced index, both ascending. Update both owner
   entries together. Make at most two passes, stopping after an unchanged pass.
   Restore prepared order inside each shard.
4. Verify exact multiset equality against the prepared paths, one owner per
   index, unchanged kind and sizes, and unchanged call count. Invalid
   refinement triggers a fresh baseline plan. Invalid baseline coverage is a
   terminal planning error.

Each exchange preserves capacity and strictly reduces a non-negative integer
objective. Two passes bound work after sorting to `O(E × F²)` for `E` retained
edges with constant-time pair lookups. This heuristic can miss an improvement
that requires a three-way move. It does not claim a global optimum. A future
mixed-kind experiment would need a separate decision on finding caps and
per-file policy selection.

For example, start with two source shards `[0, 1]` and `[2, 3]`. Calls `0 → 2`
and `1 → 3` each weigh eight. Swapping 0 and 3 gives `[1, 3]` and `[0, 2]`,
reducing the cut from 16 to zero. A test in another shard calling 2 remains
owned by its test shard and receives a pointer to 2.

## Render, admit, and collect

For each shard, select links worth at least three to files outside the shard,
including unchanged context paths. Prefer one per owned path in prepared order
before a second for the same path. Rank within each path by score and the
stable tie order above. Keep at most two distinct external targets. Render the
owned path, relationship, revision, related path, and line as escaped JSON
under an untrusted, read-only heading. Limit the entire block to the smaller of
800 estimated tokens and one tenth of the transaction input allowance. Drop
whole links if needed. Never copy patches or interpret a path as shell syntax.

Recompute policy and trusted instructions for the final owned paths only. Point
reviewers to the relevant contract and ask them to verify it against the pinned
blobs. Context locations count towards neither ownership nor inspection. Keep
[candidate containment](../../src/workflows/dakar-review/candidates.ts) against
both the assigned set and the complete changed set. A finder must return the
zero-based indices it inspected from the prompt's ordered assignment. Require
exact equality with its assignment, rejecting duplicates and unknown indices.
An aggregate count alone can hide a missed owner when additional context was
read. Change the finder schema, adapter fixtures, and collector together. This
check establishes reported coverage, never proof that every line received
adequate attention.

Use a fresh ledger for each simulated plan. Render the exact prompt once per
shard for admission and dispatch. Today `admitFinderPacks` clamps the
character-based input estimate. For an enriched plan first check the unclamped
estimate, rounded up at four characters per token, against
`transactionMaxInputTokens`. Apply the existing adapter overhead, output
allowance, pricing, retry policy, and audit reserve. If any shard exceeds the
estimate or the complete plan cannot be admitted, retry without pointers, then
with original ownership and no pointers. Skip duplicate simulations. Only the
selected ledger can authorize calls. Preserve the baseline refusal if it also
fails. These estimates do not bound later tool traffic or invoices.

After dispatch, a failed or under-inspected shard still blocks audit and
history recording. Never combine results from different assignments. Surface
requested and effective mode, fallback reason, extraction time, graph coverage,
cut before and after, pointer count, omitted links, estimated cost, and the
existing required shard count and cap in result metrics. Keep progress on
stderr. Avoid raw source, file names, and secrets in aggregate telemetry.

## Library selection

The following published npm packages all declare the MIT licence. Versions and
behaviours were checked against registry tarballs on 29 December 2026. A
release decision still needs a transitive licence and platform check.

- [`@lzehrung/codegraph-core` 3.16.0][core] supplies the index and call queries.
  Its Node minimum is 22.16 and it depends on a native package. Pin it in the
  optional helper with a lockfile. A platform without the helper keeps the
  current CLI installation and path-based review.
- [`@cdxoo/dbscan` 1.1.1][cdx] accepts a custom distance and returns index
  clusters and noise. Use it as an offline comparison for density-based spatial
  clustering of applications with noise (DBSCAN). On canonical input, use
  distance zero for self, otherwise `9 - score` with absent score zero, strict
  distance below five, and two minimum points including self. Treat clusters as
  proposals. Reconcile unassigned indices against the full set. A dense chain
  can exceed a shard's capacity.
- [`density-clustering` 1.3.0][density] also accepts custom distances through
  `DBSCAN.run`. It adds no capacity constraint. Both implementations can list a
  point as noise before absorbing it as a border point. Appending noise as
  extra shards risks duplication.
- [`@turf/clusters-dbscan` 7.5.1][turf] takes GeoJSON points and geographic
  distances. A repository graph has no justified geographic projection.
- [`@focus-mcp/brick-graphcluster` 1.1.0][focus] uses randomized label
  propagation and slices the largest groups to `maxClusters`. A response may
  omit small groups. It cannot serve as a deterministic coverage plan.

## Verification and rollout

A design-time Python probe enumerated all 32,768 simple undirected unit-weight
graphs on six labelled vertices with initial groups `[0, 1]`, `[2, 3]`, and
`[4, 5]`. Reversing edge input order gave the same result. Every partition
preserved membership and capacity. The cut improved in 24,540 cases and was
unchanged in 8,228. This checks the simplified exchange rule only. It says
nothing about extraction quality, policy constraints, or model recall.

1. **Shadow the planner.** Reproduce the enumeration in tests and use the
   pinned `fast-check` dependency for weighted graphs, uneven groups, hubs,
   cycles, isolates, and input permutations. Assert non-increasing cut, exact
   ownership, and identity with the baseline on missing evidence. Exercise
   renames, deletions, unusual paths, dirty checkouts, stale packets,
   unsupported languages, and helper failure. Verify zero dispatch for cap and
   admission failures. Compare each proposed plan with its baseline without
   changing a live prompt.
2. **Separate context from assignment.** Replay the same pinned cases in path,
   context, and graph modes. Hold finder instructions, effort, validator, caps,
   and pricing constant. Compare graph with context to isolate the effect of
   reassignment. Keep a DBSCAN comparison offline by scoring its proposed
   same-kind groups as extra links in the same capacity-constrained exchange
   procedure. For this comparison add one point per co-clustered pair, capped
   at eight, and report cut weights against the original graph. Never dispatch
   unvalidated clusters.
3. **Decide on adoption.** Record per-case diff size, extraction latency,
   shard skew in changed lines, cross-shard weight, token usage, provider
   charges, failed attempts, and reference matches before and after filtering,
   audit, and output limits. Blindly judge additional findings. Report paired
   results with and without the largest case and repeat on fresh changes.
   Retain the default unless the evidence shows a repeatable improvement worth
   its measured cost and latency with no loss of coverage. Roll back by
   selecting `path`. No graph state enters review history.

[compile]: ../adrs/adr-0001-compile-odw-workflow-from-typescript.md
[cost]: ../adrs/adr-0002-deterministic-tiered-review-cost.md
[instructions]: ../adrs/adr-0004-scope-nested-agents-instructions.md
[al-plan]: https://github.com/alibaba/open-code-review/blob/6b811e1eb01efb9dc5512e2c879af69ae5db1af3/internal/agent/grouping_plan.go#L185-L224
[al-context]: https://github.com/alibaba/open-code-review/blob/6b811e1eb01efb9dc5512e2c879af69ae5db1af3/internal/agent/grouping_context.go#L15-L64
[al-group]: https://github.com/alibaba/open-code-review/blob/6b811e1eb01efb9dc5512e2c879af69ae5db1af3/internal/config/template/prompts/grouping_task_system.md#L1-L8
[kodus]: https://github.com/kodustech/kodus-ai/blob/c27d8e78032b41da71df76d88ff837ab4094c99d/libs/code-review/infrastructure/agents/prompts/prompt-builder.ts#L216-L255
[untangle]: https://arxiv.org/abs/1502.06757
[balanced]: https://arxiv.org/abs/2205.13202
[experiment]: https://arxiv.org/abs/1805.10978
[core]: https://registry.npmjs.org/@lzehrung/codegraph-core/3.16.0
[core-index]: https://unpkg.com/@lzehrung/codegraph-core@3.16.0/dist/indexer/build-index.d.ts
[core-symbol]: https://unpkg.com/@lzehrung/codegraph-core@3.16.0/dist/graphs/symbol-graph-detailed.d.ts
[core-call]: https://unpkg.com/@lzehrung/codegraph-core@3.16.0/dist/indexer/call-hierarchy.d.ts
[cdx]: https://unpkg.com/@cdxoo/dbscan@1.1.1/src/index.js
[density]: https://unpkg.com/density-clustering@1.3.0/lib/DBSCAN.js
[turf]: https://unpkg.com/@turf/clusters-dbscan@7.5.1/dist/esm/index.d.ts
[focus]: https://unpkg.com/@focus-mcp/brick-graphcluster@1.1.0/dist/operations.js
