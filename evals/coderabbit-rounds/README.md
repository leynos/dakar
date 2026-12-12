# CodeRabbit review rounds

This directory holds reference data for 58 CodeRabbit review rounds on merged
pull requests from 43 public `leynos/*` repositories. Each round pins the
commits CodeRabbit reviewed and records what it reported about them: its inline
findings and the result of every pre-merge check. The rounds are the recall and
per-check reference for comparing Dakar with CodeRabbit, including the
pre-merge check dispatch benchmark proposed in
[RFC 0001](../../docs/rfcs/rfc-0001-pre-merge-check-dispatch.md).

The same rounds appear in `scripts/live-corpus.json` under the `cr-round-*`
tiers, so `scripts/live-review-harness.mjs` can replay any of them. Both
commits of each round are tagged on the source repository as
`refs/tags/dakar-eval/pr-<number>-base` and
`refs/tags/dakar-eval/pr-<number>-head`, so they stay reachable after branches
are rebased or deleted.

## What a round is

A round is the first CodeRabbit review on a pull request, which covers the
whole change rather than an incremental push. Its head is the commit the review
was submitted against. Its base is the merge base of that head with the commit
CodeRabbit recorded as the start of the reviewed range. For 4 rounds the target
branch had moved, so CodeRabbit recorded the branch tip at review time; the
merge base is the commit a three-dot diff actually reviews, and the recorded
commit is kept as `coderabbitRecordedBase`.

## How the pre-merge checks were recovered

CodeRabbit keeps one summary comment per pull request and edits it in place, so
the comment's current text shows only the latest round. Its edit history, read
through GitHub's GraphQL `userContentEdits` connection, holds every earlier
revision.

When a review starts, CodeRabbit rewrites the comment to say it is reviewing
the files that changed "between" two commits. That revision still carries the
previous round's pre-merge table. The table is replaced once the checks finish.
A round's checks are therefore taken from the last revision that is edited
after the round's start marker and is not itself a start marker.

The window closes at the next round's start marker, or earlier, at the first
revision that names a commit pushed after the round's head. When CodeRabbit
pauses or rate-limits a review, it notes the "latest commit, not reviewed" and
reassesses the pre-merge checks on the new push without writing a start marker,
so a later table can describe code the round's head does not contain. 41 rounds
were cut short this way. A commit counts as pushed later when it is reachable
from one of the pull request's commits, or from either end of a force push made
after the review (the replaced tip may hold commits the rewritten branch no
longer contains), and is not an ancestor of the round's head. Each record keeps
the revision's edit time and the round's start, superseded and next-start
times, so the choice can be checked against the edit history.

The table cells truncate their text, so each explanation and resolution is
taken from the check's "Full details" section in the same revision. Some
revisions have no such section for a check; the table cell is then used, and
the check's `explanationSource` is `table` rather than `details`.

## Harvesting rounds

`scripts/coderabbit-rounds-cli.mjs` records rounds. The rules it applies live in
`scripts/coderabbit-comments.mjs` (parsing CodeRabbit's pre-merge table and
finding headers), `scripts/coderabbit-round-record.mjs` (which review, summary
revision and commits make up a round), `scripts/coderabbit-candidates.mjs`
(which search results are candidates), `scripts/coderabbit-record-builder.mjs`
(the record built from a round), `scripts/coderabbit-corpus.mjs` (corpus
eligibility, diff classification and pinning), `scripts/tag-policy.mjs` (tag
names and workflow triggers) and `scripts/rounds-table.mjs` (the table below).
Its adapters are `scripts/coderabbit-github.mjs` (with
`scripts/github-graphql.mjs` underneath), `scripts/coderabbit-clone.mjs` and
`scripts/coderabbit-record-store.mjs`; the GitHub adapter only translates
responses and follows every connection to its last page. It talks to GitHub
through `gh api graphql` with the caller's normal `gh` login, and verifies
commits in blobless bare clones kept under the system temporary directory unless
`--work` names another. The `gh` executable is not injected: tests put a fake
`gh` first on `PATH`, so the real command line is exercised. Fetching a round's
blobs is a named step; the questions asked of a clone afterwards run with lazy
fetching disabled and every Git transport refused, so none can reach the
network by surprise, even on a Git release whose diff prefetch ignores the
lazy-fetch switch. Every Git process runs without the caller's `GIT_DIR`,
`GIT_WORK_TREE` and similar variables. `--records-dir` and `--corpus` write
somewhere other than this directory and `scripts/live-corpus.json`, which is
useful for a trial harvest. A failed `gh` or `git` command stops the run with
the command's error.

```sh
# List merged pull requests whose first CodeRabbit review recorded a commit.
node scripts/coderabbit-rounds-cli.mjs candidates \
  --search 'org:leynos is:pr is:merged merged:2026-11-15..2026-12-09' \
  --out candidates.json

# Record chosen rounds: write each record and its live-corpus.json entry.
node scripts/coderabbit-rounds-cli.mjs record \
  --round leynos/velocetty#252 --round leynos/digitalpuddle#101

# Check that no workflow runs on a dakar-eval tag, then create the tags.
node scripts/coderabbit-rounds-cli.mjs tag --dry-run --round leynos/velocetty#252
node scripts/coderabbit-rounds-cli.mjs tag --round leynos/velocetty#252

# Regenerate the table below from the records.
node scripts/coderabbit-rounds-cli.mjs table
```

Recording is repeatable: a rerun rewrites the record and replaces the corpus
entry, and refuses to overwrite an entry pinned under another tier. Each file
is replaced atomically (a temporary file, then a rename), the record first and
the corpus second. The two cannot change as one, so if the second replacement
fails (or the process dies between them) the new record is on disk but not
pinned: the corpus lacks its entry, or still holds the previous one. Rerun
`record` for that round to repair it; the corpus test fails while the two
disagree. `record` accepts only merged pull requests, and refuses a record file
that already belongs to a different repository with the same name and number.
`tag` refuses when a tag exists at a different commit, or when a workflow would
run for either `dakar-eval/` tag, through a `create` trigger or a `push`
trigger whose filters select the tag. It reads the workflows on the remote's
current default branch, fetched afresh on every run, and those at each tag's
target commit, and it checks both tags before creating either. If the default
branch cannot be fetched, it refuses rather than trusting the cached clone.
`--help` prints usage, including this `--dry-run` caveat. `--dry-run` skips
only the tag creation. It still contacts GitHub (one read-only query for the
round's existing tags) and the repository's remote, and it updates the clone
cache: the default branch lands in `refs/dakar-eval/default-branch`, and any
tagged commit or workflow file the clone lacks is fetched. It sends no mutation
and changes no record or corpus file. Selection is a judgement the script
leaves to its caller.

## Selection

Candidates were the 1,068 pull requests merged into a default branch between
2026-10-15 and 2026-12-09 whose CodeRabbit review recorded a commit. The
selection:

- excluded `leynos/dakar`, private repositories, and pull requests already in
  the corpus;
- required a pre-merge table for the round, and both commits to be fetchable
  from the repository;
- took at most two rounds from a repository, three in one case, to keep the
  corpus broad;
- stratified by the number of changed files: 8 single-file rounds, 13 small (2
  to 5 files), 19 medium (6 to 20) and 18 large (more than 20);
- kept rounds without findings in the single-file, small and medium tiers to
  measure precision. Eleven rounds have no inline findings.

The second harvest window, 2026-10-15 to 2026-11-14, was limited to Rust,
TypeScript, and JavaScript repositories with at least 6 changed files, because
the first window was dominated by small Python and documentation changes.

A third harvest added 8 rounds from the TypeScript repositories
`leynos/simulacat-core`, `leynos/digitalpuddle` and `leynos/velocetty`, merged
between 2026-09-01 and 2026-12-09 with the current 14 or 15 check table. Those
repositories carry most of the estate's TypeScript, which the first two
harvests missed.

Toolchain is the most-changed code kind in the round's diff, or `docs` or
`config` when no code changed: 18 Rust, 16 Python, 6 TypeScript, 2 JavaScript,
13 docs and 3 config rounds. The two JavaScript rounds come from the TypeScript
repositories and change their build and test scripts.

## Record format

Each `<repository>-pr-<number>.json` file holds one round:

- `round`: the pinned `base` and `head`, `coderabbitRecordedBase`, the
  number of changed files, `git diff --shortstat`, the count of changed files
  by kind, the size tier, the toolchain, and the two tag names.
- `coderabbit.review`: the review's identifier, URL, state, submission time,
  and commit.
- `coderabbit.findings`: each inline comment of that review, with its URL,
  `reviewId` (the review that produced it, which equals
  `coderabbit.review.id`), path, line range, severity, category, effort, and
  title. The line range is where the comment anchored when the review was
  submitted, so it matches the pinned head even if later pushes moved the lines;
  `null` where GitHub has no original line. The comment bodies are not copied;
  the URL leads to them. Replies CodeRabbit posted into earlier threads are
  excluded.
- `coderabbit.summaryComment`: the summary comment's identifier and URL, the
  round's start time, the time the comment first named a later commit
  (`supersededAt`), the next round's start time, and the edit time of the
  revision the checks came from.
- `coderabbit.premergeChecks`: one entry per check, with `name`, `status`
  (`passed`, `warning`, `failed` or `inconclusive`), `explanation`,
  `explanationSource`, and `resolution`. An explanation from the `details`
  source is CodeRabbit's full text. One from the `table` source is the table
  cell, which CodeRabbit may have cut short with an ellipsis; 211 explanations
  come from the table, and 31 of them are visibly cut short.
- `adjudication`: `null` until the findings and check results are adjudicated
  under the [adjudication protocol](adjudication-protocol.md), which defines
  the field's shape.

The explanations and resolutions are CodeRabbit's own text, quoted verbatim.
They are excluded from the spelling gate, because they are third-party data in
American English.

## Caveats

- **Effective configuration.** The checks are whatever applied to each
  repository at the time. Most rounds have the 4 built-in checks and the 10
  df12 organization checks; 11 rounds, six of them TypeScript rounds, also
  report CodeRabbit's Docstring Coverage check. The two `leynos/concordat`
  rounds report only the built-in checks, and one `leynos/netsuke` revision
  lists only the 10 organization checks.
- **Inconclusive checks.** 75 of the 799 check results are `inconclusive`.
  They are CodeRabbit's own outcome, not a recovery failure. 70 of them say
  that the pull request's inputs changed after the check was assessed, so
  CodeRabbit withdrew the verdict for the round's head. The record keeps that
  final outcome rather than an earlier verdict CodeRabbit had withdrawn.
- **Not ground truth.** CodeRabbit's findings and check results are a
  reference to compare against. Adjudication decides which of them are real.
- **First rounds only.** Later rounds review an incremental push, which
  Dakar's full-range review cannot match like for like.

## Rounds

<!-- rounds-table:start -->

| Round                                        | Size   | Toolchain  | Files | Findings | Pre-merge checks (not passed)            | Head       |
| -------------------------------------------- | ------ | ---------- | ----- | -------- | ---------------------------------------- | ---------- |
| `leynos/agent-template-typescript-mockup#10` | tiny   | python     | 1     | 5        | 14 (1 failed)                            | `648022f4` |
| `leynos/css-view#105`                        | tiny   | python     | 1     | 7        | 14 (2 failed, 1 warning)                 | `4f9b88e9` |
| `leynos/df12-documentation-skills#25`        | tiny   | python     | 1     | 0        | 14 (2 failed, 3 warning)                 | `99c05685` |
| `leynos/msgspec-crockford#77`                | tiny   | config     | 1     | 0        | 14 (1 warning)                           | `823c147a` |
| `leynos/netsuke#1274`                        | tiny   | docs       | 1     | 0        | 10 (none)                                | `950f66fa` |
| `leynos/ortho-config#673`                    | tiny   | config     | 1     | 1        | 14 (10 inconclusive)                     | `c7d49f1a` |
| `leynos/podbot#326`                          | tiny   | config     | 1     | 1        | 14 (none)                                | `220846ce` |
| `leynos/wireframe#1078`                      | tiny   | docs       | 1     | 1        | 14 (none)                                | `6ed49109` |
| `leynos/axinite#841`                         | small  | python     | 5     | 1        | 14 (2 failed, 1 inconclusive, 1 warning) | `a5ab9067` |
| `leynos/bash-completions-rpm#9`              | small  | python     | 3     | 8        | 14 (2 failed, 1 warning)                 | `26fa5cfb` |
| `leynos/ccnag#100`                           | small  | python     | 3     | 1        | 14 (1 failed)                            | `0cd6f881` |
| `leynos/ccnag#101`                           | small  | python     | 3     | 7        | 14 (2 failed, 2 warning)                 | `8ac4f175` |
| `leynos/chutoro#502`                         | small  | docs       | 2     | 1        | 14 (none)                                | `c91e3b53` |
| `leynos/dbar#145`                            | small  | rust       | 4     | 1        | 14 (10 inconclusive)                     | `7eedd9c3` |
| `leynos/femtologging#707`                    | small  | python     | 4     | 0        | 14 (1 warning)                           | `21a78ecf` |
| `leynos/ishiban#46`                          | small  | docs       | 4     | 2        | 14 (1 failed)                            | `39966b27` |
| `leynos/mornington#52`                       | small  | rust       | 5     | 1        | 14 (none)                                | `a8692979` |
| `leynos/rentaneko#180`                       | small  | docs       | 4     | 1        | 14 (1 failed)                            | `ef515d2a` |
| `leynos/rstest-bdd#994`                      | small  | docs       | 2     | 1        | 14 (2 failed, 1 warning)                 | `9973d46d` |
| `leynos/simulacat-core#74`                   | small  | typescript | 5     | 2        | 15 (none)                                | `d9d81d2e` |
| `leynos/splitters#76`                        | small  | rust       | 3     | 1        | 14 (10 inconclusive)                     | `ed3c2bae` |
| `leynos/axinite#726`                         | medium | python     | 20    | 1        | 15 (3 failed, 2 warning)                 | `982cbbb7` |
| `leynos/cabochon#119`                        | medium | docs       | 8     | 0        | 14 (2 failed)                            | `e7d538a3` |
| `leynos/chutoro#413`                         | medium | python     | 8     | 1        | 14 (2 failed, 1 warning)                 | `f1b8fc20` |
| `leynos/concordat#440`                       | medium | python     | 19    | 9        | 4 (none)                                 | `1ac038a7` |
| `leynos/create-labels#187`                   | medium | docs       | 6     | 0        | 14 (2 failed)                            | `508a3ed4` |
| `leynos/ddlint#453`                          | medium | rust       | 6     | 1        | 14 (10 inconclusive)                     | `c71c1703` |
| `leynos/df12-www#199`                        | medium | python     | 8     | 0        | 14 (2 failed, 2 warning)                 | `8cf4b800` |
| `leynos/diesel-cte-ext#236`                  | medium | docs       | 6     | 0        | 14 (2 failed)                            | `7f436ce8` |
| `leynos/digitalpuddle#84`                    | medium | javascript | 9     | 6        | 15 (3 failed, 3 warning)                 | `83713b08` |
| `leynos/fingermouse#200`                     | medium | docs       | 6     | 0        | 14 (2 failed)                            | `2e2f06b4` |
| `leynos/frankie#211`                         | medium | rust       | 14    | 1        | 14 (10 inconclusive)                     | `9e70030b` |
| `leynos/gauss#303`                           | medium | rust       | 8     | 2        | 15 (3 failed, 1 warning)                 | `9698a4b5` |
| `leynos/lille#406`                           | medium | rust       | 12    | 3        | 15 (2 failed, 2 warning)                 | `b8449931` |
| `leynos/makeutil#110`                        | medium | docs       | 15    | 1        | 14 (none)                                | `c2b470e0` |
| `leynos/malarky#83`                          | medium | rust       | 14    | 1        | 14 (none)                                | `4a7da409` |
| `leynos/mdast-check#158`                     | medium | docs       | 6     | 0        | 14 (1 failed)                            | `e42640c6` |
| `leynos/shared-actions#743`                  | medium | python     | 7     | 0        | 14 (2 failed, 1 warning)                 | `a56dbb46` |
| `leynos/simulacat-core#106`                  | medium | javascript | 10    | 2        | 15 (1 failed)                            | `60316b4c` |
| `leynos/simulacat-core#141`                  | medium | typescript | 17    | 1        | 14 (10 inconclusive)                     | `7268b125` |
| `leynos/chutoro#507`                         | large  | rust       | 28    | 1        | 14 (2 warning)                           | `ae07723c` |
| `leynos/comenq#317`                          | large  | rust       | 60    | 16       | 14 (2 failed, 1 warning)                 | `02ae91b0` |
| `leynos/concordat#433`                       | large  | python     | 22    | 5        | 4 (none)                                 | `dfc0330f` |
| `leynos/digitalpuddle#101`                   | large  | typescript | 60    | 9        | 15 (2 failed, 1 inconclusive, 3 warning) | `4bce0a81` |
| `leynos/frankie#208`                         | large  | rust       | 33    | 3        | 14 (none)                                | `817243d7` |
| `leynos/gauss#338`                           | large  | rust       | 52    | 7        | 14 (1 failed, 3 warning)                 | `91f4590e` |
| `leynos/lading#430`                          | large  | python     | 35    | 2        | 14 (1 failed)                            | `cd09ba1c` |
| `leynos/mriya#219`                           | large  | rust       | 26    | 7        | 15 (3 failed, 3 warning)                 | `8acad26d` |
| `leynos/mriya#322`                           | large  | rust       | 33    | 2        | 14 (2 warning)                           | `3bccb483` |
| `leynos/netsuke#1247`                        | large  | python     | 26    | 1        | 14 (1 inconclusive)                      | `1637f963` |
| `leynos/odw-lint#20`                         | large  | docs       | 99    | 2        | 14 (none)                                | `c8b2a34f` |
| `leynos/ortho-config#664`                    | large  | rust       | 27    | 8        | 15 (3 failed, 3 warning)                 | `501ab831` |
| `leynos/simulacat-core#121`                  | large  | typescript | 96    | 9        | 15 (1 failed, 4 warning)                 | `c7f68a5a` |
| `leynos/velocetty#217`                       | large  | typescript | 22    | 4        | 15 (3 failed, 5 warning)                 | `3f2cd1ae` |
| `leynos/velocetty#252`                       | large  | typescript | 61    | 21       | 14 (11 inconclusive, 1 warning)          | `eba7c7e8` |
| `leynos/weaver#489`                          | large  | rust       | 26    | 2        | 14 (2 failed, 3 warning)                 | `47bb1b00` |
| `leynos/whitaker#699`                        | large  | rust       | 42    | 1        | 14 (2 failed, 1 warning)                 | `4a75baaa` |
| `leynos/wildside-engine#277`                 | large  | rust       | 23    | 2        | 14 (1 failed, 1 inconclusive, 1 warning) | `30afe701` |

<!-- rounds-table:end -->

_Table: the 58 rounds. Findings counts inline findings in the round's review.
Pre-merge checks gives the number of checks and those that did not pass._
