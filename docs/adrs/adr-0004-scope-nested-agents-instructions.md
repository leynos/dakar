# Architectural decision record (ADR) 0004: Scope nested AGENTS.md instructions by directory ancestry

## Status

Accepted (2026-12-01): adopt directory-ancestry discovery of `AGENTS.md`
instruction files from the trusted instruction commit, a single precedence
order in which the nearest applicable file outranks each farther ancestor, and
stable structural diagnostic codes for every anomaly that prevents a file from
being applied verbatim.

## Date

2026-12-01.

## Context and problem statement

Dakar currently reads only the repository-root `AGENTS.md`, from the trusted
review base commit, truncates it to 24,000 UTF-16 code units, and passes it to
every finder and audit prompt. Large repositories, especially monorepos, place
further `AGENTS.md` files in subdirectories, for example
`packages/api/AGENTS.md`, and expect each file to govern only the files beneath
its directory. Ignoring those files gives agents the wrong conventions for most
changed paths; obeying every file regardless of location would apply rules to
code they were never written for.

This record reads "conflicts" in two senses, and both are in scope.

- **Semantic disagreement** between instruction texts. A fixed precedence order
  resolves it: the nearer file wins where two texts disagree, and
  non-conflicting guidance accumulates. Dakar does not detect disagreement
  deterministically; prompted models interpret the ordered text, as ADR 0002
  requires for residual judgement.
- **Structural anomalies** that prevent a file from being applied at all: a
  symbolic link named `AGENTS.md`, an oversized blob, an instruction file
  changed by the reviewed range, a path moved between instruction scopes, or a
  changed path that cannot be resolved. Each yields exactly one diagnostic with
  a stable code.

The roadmap item asks for a specification: "the design defines which
instruction files apply to each changed path and how conflicts are reported."
Roadmap item 2.3.2 will later feed the selected text into prompts and report
diagnostics in the review result. This record therefore fixes the contract that
2.3.2 consumes; it does not itself change prompt text or the workflow result
shape.

## Decision drivers

- Monorepos need deep instruction files; a global cap or a root-only rule
  silently drops the rules a reviewer most needs.
- Instruction text is a trust boundary. Only the trusted instruction commit may
  supply it, never the working tree or the reviewed head, and never through the
  agent runtime's own context-file discovery.
- The matching rule must be deterministic, cheap, and independent of repository
  size; review latency is dominated by model calls, but a full-tree walk in a
  large repository or a partial clone stalls every run.
- Diagnostics must be stable enough to become a schema in 2.3.2, with codes,
  severities, and SARIF rule identifiers agreed once.
- The behaviour must be provable and testable in isolation, because a wrong
  applicability rule silently gives every review the wrong instructions.

## Options considered

### Option A: Keep root-only discovery

Status quo. Simple, and already tested. Rejected: it fails the roadmap
requirement and misinforms agents in every monorepo.

### Option B: Apply only the nearest instruction file

Some agent runtimes load one file: the nearest ancestor of each changed path.
Rejected: it discards organization-wide conventions in the root file, and the
`agents.md` convention, Codex, Claude Code, and CodeRabbit all accumulate
ancestors.

### Option C: Root-to-nearest chain with nearest-wins precedence (chosen)

Every `AGENTS.md` whose directory is an ancestor of the changed path applies,
ordered root first and nearest last, with the nearest file taking precedence
where texts disagree. This is the shared rule of the prior art, it matches
developer intuition, and it keeps root conventions available everywhere.

### Option D: Glob-scoped instruction rules

Attach each instruction file to an explicit glob scope, as some rule systems do
with `paths` front matter. Rejected for now: it duplicates CodeRabbit's
`reviews.path_instructions`, which Dakar already matches deterministically, and
adds a second path-matching language whose interaction with directory ancestry
would need its own precedence rules. The policy module reserves a `scope` shape
that can admit glob scopes later without changing the chain contract.

### Option E: Desugar nested files into `reviews.path_instructions`

Convert each instruction file into a synthetic path-instruction rule, and let
the existing policy matcher deliver the text per finder pack. This was the
review panel's strongest alternative. Rejected for 2.3.1 because it merges this
item with 2.3.2: it makes precedence implicit in glob overlap rather than
explicit in a chain, it cannot express nearest-wins, and it would report
anomalies through a policy channel that has no diagnostic structure. Its
reporting channel, the review result JSON, is nevertheless adopted as the 2.3.2
target.

_Table 1: Comparison of the applicability options._

| Topic                    | A: root only | B: nearest only | C: chain, nearest wins | D: glob scopes | E: path_instructions |
| ------------------------ | ------------ | --------------- | ---------------------- | -------------- | -------------------- |
| Monorepo conventions     | lost         | partial         | kept                   | kept           | kept                 |
| Root conventions         | kept         | lost            | kept                   | explicit       | explicit             |
| Deterministic precedence | trivial      | trivial         | total order            | glob order     | implicit             |
| New matching language    | none         | none            | none                   | globs          | globs                |
| Structural diagnostics   | none         | none            | first class            | first class    | none                 |

## Decision outcome

### Instruction file identity

An instruction file is a regular Git blob (mode `100644` or `100755`) whose
final path segment is exactly `AGENTS.md`. The Git adapter translates each
listed entry into a domain kind (`regular-file`, `symlink`, `directory`, or
`other`); the pure policy classifies those kinds and owns this identity rule.
The name match is exact and case-sensitive: `agents.md` and `Agents.md` are
reported as `name-case-variant` and never loaded. `AGENTS.override.md`,
`CLAUDE.md`, and `.cursorrules` are out of scope. Exact case avoids
platform-dependent matching between case-sensitive and case-insensitive file
systems.

### Applicability

A file in directory `d` applies to path `p` exactly when `d` is the repository
root or a segment-wise prefix of `p`'s parent directory. Comparison is by whole
segments, so `packages/api` is not an ancestor of `packages/api-client`. The
chain for `p` is every applicable file ordered root first and nearest last. A
deleted path keeps the chain of its old location. A renamed path is governed by
its destination chain; when the source chain differs, the policy reports
`path-scope-changed` and 2.3.2 must show both chains for that path. Paths
inside a submodule resolve only to ancestors outside the submodule. An
`AGENTS.md` that is itself changed is reviewed under its own trusted-base chain.

For screen readers: the flowchart reads the changed paths, resolves each path's
ancestor directories, lists those directories at the trusted commit, keeps the
regular blobs named `AGENTS.md`, and emits one chain per distinct ancestry,
with diagnostics beside it.

```mermaid
flowchart TD
  A[Changed paths and rename sources] --> B[Resolve ancestor directories]
  B --> C[List each directory at the trusted commit]
  C --> D{Entry is a regular blob named AGENTS.md?}
  D -->|yes| E[Read blob and accept instruction file]
  D -->|case variant| F[Report name-case-variant]
  D -->|symlink or non-blob| G[Report entry-symlink or entry-not-blob]
  D -->|over 4 MiB| H[Report entry-too-large]
  E --> I[Compute chains by segment-wise ancestry]
  I --> J[Group paths by identical chain]
  J --> K[Report range-instruction-changed and path-scope-changed]
  K --> L[Instruction scope report]
  F --> L
  G --> L
  H --> L
```

Figure 1: Discovery reads only the trusted instruction commit; every rejected
entry becomes a diagnostic beside the accepted files and their chains.

### Precedence

Precedence, highest first:

1. Dakar workflow schema, output, and safety rules.
2. Review policy from an operator-chosen configuration (`source` `explicit` or
   `user` in `scripts/review-config.mjs`) or from the repository's own
   CodeRabbit file (`source` `repository`).
3. The nearest applicable `AGENTS.md`, then each farther ancestor, ending with
   the root.
4. Review policy from Dakar's bundled example configuration (`source`
   `example`).

Non-conflicting guidance from every level accumulates. Operator and repository
review policy outranks instruction files because it is chosen for reviewing;
the bundled df12 house example must not override a repository's own `AGENTS.md`.

### Bounds and selection

Discovery is by ancestry, not by full-tree listing: the adapter collects the
ancestor directories of the changed paths and rename sources, lists each
directory non-recursively with one batched
`git --literal-pathspecs ls-tree -z --full-tree` call, and reads accepted blobs
through size-bounded `git cat-file --batch` runs by object identifier. There is
no global file-count cap: every applicable file is loaded. Per-file bounds are
explicit: a blob over 4 MiB is not read (`entry-too-large`), and text is
truncated to 24,000 UTF-16 code units (`content-truncated`).

Applicability is separated from budgeting. The report carries files and
per-path chains only. Budget selection is a separate kernel function
`selectWithinBudget(lengths, ranking, budget)` that keeps the longest prefix of
a priority ranking that fits and stops at the first file that does not. For one
chain ranked nearest first, the kept set is a contiguous run of the nearest
files. Greedy skipping is forbidden: it could revive a rule that a nearer file
had overridden.

### Diagnostics

Every structural anomaly yields exactly one diagnostic, each mapped to the
SARIF rule identifier `dakar/instruction/<code>`.

| Code                        | Severity | Meaning                                                       | User action                                          |
| --------------------------- | -------- | ------------------------------------------------------------- | ---------------------------------------------------- |
| `name-case-variant`         | note     | A file whose name matches `AGENTS.md` only case-insensitively | Rename it exactly if it should apply                 |
| `entry-symlink`             | warning  | A symbolic link named `AGENTS.md` was skipped                 | Commit a regular file instead                        |
| `entry-not-blob`            | warning  | A directory or submodule named `AGENTS.md` was skipped        | Rename the entry                                     |
| `entry-too-large`           | warning  | The blob exceeds 4 MiB and was not read                       | Split the file                                       |
| `content-truncated`         | note     | The text exceeds 24,000 code units and was truncated          | Split the file                                       |
| `content-invalid-utf8`      | warning  | The blob decoded with replacement characters                  | Re-encode the file as UTF-8                          |
| `range-instruction-changed` | warning  | The reviewed range changed this instruction file              | Review the change; the trusted version applied       |
| `path-scope-changed`        | warning  | A rename moved a path between different instruction chains    | Confirm the destination rules are intended           |
| `path-unresolvable`         | warning  | A changed path could not be parsed; root chain only, counted  | Fix the path source, normally quoted non-ASCII paths |

_Table 2: Instruction diagnostics, their severities, and the action each asks
of a repository author._

Diagnostics are sorted by code and then path, compared by UTF-16 code units
rather than by locale. `path-unresolvable` is aggregated into one diagnostic
with a count.

### Trust

Instruction text comes only from the trusted instruction commit: the resolved
`--base` ref (default `origin/main`). It never comes from the working tree, the
reviewed head, or `prepared.reviewBase`, which, once review history exists, is
a commit the change author wrote. This rule must not be unified away with
review range preparation: the two commits usually coincide, and the exception
is the attack.

The agent runtime must not load instruction files of its own. The pi adapters
run with `--no-context-files`, so the runtime does not load the working copy's
`AGENTS.md` or `CLAUDE.md`. CodeGraph context warm-up can still index and
retrieve changed Markdown, including `AGENTS.md`, until roadmap item 2.3.5
excludes instruction files from warm-up; retrieval does not establish that an
agent follows the content.

Git failures (cannot resolve the base, cannot list, cannot read, timeout,
buffer overflow) fail the run closed with the existing error prefixes
`cannot resolve trusted review base <ref>`, `cannot inspect <sha>:AGENTS.md`,
and `cannot read <sha>:AGENTS.md`. Only per-entry content anomalies degrade to
diagnostics.

### Consequences for roadmap item 2.3.2

- The review result JSON carries the instruction scope report beside the
  existing `ignoredPolicyKeys`, following the precedent that configuration read
  but not applied is reported rather than silently dropped. SARIF
  `toolExecutionNotifications` carries the same diagnostics for machine
  consumers.
- Finder packs span several directories, so a pack's instruction text is the
  union of its paths' chains. 2.3.2 ranks files by nearest-first position
  across the pack's chains, and requires that the governing file of every path
  in the pack survives selection; otherwise it splits the pack or fails.
- The workflow argument transport is one JSON argv string, limited by Linux to
  128 KiB per argument. 2.3.2 must derive its instruction budget from that
  limit, or move the text to an arguments file.
- The workflow argument shape `{ source, content, truncated }`, the source
  label `<sha>:AGENTS.md`, the 24,000-code-unit truncation, and the error
  prefixes are preserved until 2.3.2 replaces the transport deliberately.

## Known risks and limitations

- `--base` is resolved twice, here and in `scripts/review-state.mjs`, and a
  local branch or tag literally named `origin/main` shadows the remote-tracking
  ref. Unchanged from today; a roadmap follow-up resolves the base once and
  shares it.
- Changed paths come from `git diff --name-only` without `-z`, so Git's default
  quoting delivers non-ASCII paths C-quoted. The policy reports them as
  `path-unresolvable` and gives them the root chain only; the adapter's own
  range queries use `-z`, and a roadmap follow-up fixes the shared helper.
- Context warm-up indexes the working-tree `AGENTS.md` and changed Markdown, so
  an added instruction file can still reach agents through CodeGraph retrieval.
  Excluding instruction files from warm-up is a prerequisite follow-up for
  2.3.2.
- Trusted gate configuration is read from `prepared.reviewBase`, which may be a
  previously reviewed head written by the change author. Out of scope here; it
  warrants a separate security follow-up.
- This record reverses the 2026-07-14 decision in
  `docs/execplans/compile-dakar-review-workflow.md` not to adopt the Dafny and
  LemmaScript proof stack. The reversal is deliberate and narrow: one pure
  kernel is proved because applicability is the contract this item exists to
  define, and a silent error would misdirect every review run.
- LemmaScript is a technology preview. The kernel is restricted to arrays,
  integers, and `while` loops, and the same shipped functions also carry
  `fast-check` properties with an independent oracle, so a tool defect cannot
  leave the contract untested.

## References

- [`AGENTS.md` specification](https://agents.md/)
- [OpenAI Codex `AGENTS.md` documentation](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- [Claude Code memory and instruction files](https://code.claude.com/docs/en/memory)
- [CodeRabbit code guidelines](https://docs.coderabbit.ai/knowledge-base/code-guidelines)
- [`docs/dakar-review-design.md`](../dakar-review-design.md)
- [`docs/roadmap.md`](../roadmap.md)
- [ADR 0002](adr-0002-deterministic-tiered-review-cost.md)
