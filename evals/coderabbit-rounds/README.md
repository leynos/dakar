# CodeRabbit review rounds

This directory holds reference data for 50 CodeRabbit review rounds on merged
pull requests from 40 public `leynos/*` repositories. Each round pins the
commits CodeRabbit reviewed and records what it reported about them: its inline
findings and the result of every pre-merge check. The rounds are the recall and
per-check reference for comparing Dakar with CodeRabbit, including the
pre-merge check dispatch benchmark proposed in RFC 0001.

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
after the round's start marker, before the next round's start marker, and is
not itself a start marker. Each record keeps the revision's edit time and the
round's start and next-start times, so the choice can be checked against the
edit history.

The table cells truncate their text, so each explanation and resolution is
taken from the check's "Full details" section in the same revision.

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
- stratified by the number of changed files: 8 single-file rounds, 12 small (2
  to 5 files), 16 medium (6 to 20) and 14 large (more than 20);
- kept rounds without findings in the single-file, small and medium tiers to
  measure precision. Eleven rounds have no inline findings.

The second harvest window, 2026-10-15 to 2026-11-14, was limited to Rust,
TypeScript, and JavaScript repositories with at least 6 changed files, because
the first window was dominated by small Python and documentation changes.
Toolchain is the most-changed code kind in the round's diff, or `docs` or
`config` when no code changed: 18 Rust, 16 Python, 13 docs and 3 config rounds.
The corpus has no TypeScript-dominated round, because the estate has few.

## Record format

Each `<repository>-pr-<number>.json` file holds one round:

- `round`: the pinned `base` and `head`, `coderabbitRecordedBase`, the
  number of changed files, `git diff --shortstat`, the count of changed files
  by kind, the size tier, the toolchain, and the two tag names.
- `coderabbit.review`: the review's identifier, URL, state, submission time,
  and commit.
- `coderabbit.findings`: each inline comment of that review, with its URL,
  path, line range, severity, category, effort, and title. The comment bodies
  are not copied; the URL leads to them. Replies CodeRabbit posted into earlier
  threads are excluded.
- `coderabbit.summaryComment`: the summary comment's identifier and URL, the
  round's start and next-start times, and the edit time of the revision the
  checks came from.
- `coderabbit.premergeChecks`: one entry per check, with `name`, `status`
  (`passed`, `warning`, `failed` or `inconclusive`), and the full `explanation`
  and `resolution` text.
- `adjudication`: `null` until the findings and check results are adjudicated.

The explanations and resolutions are CodeRabbit's own text, quoted verbatim.
They are excluded from the spelling gate, because they are third-party data in
American English.

## Caveats

- **Effective configuration.** The checks are whatever applied to each
  repository at the time. Most rounds have the 4 built-in checks and the 10
  df12 organization checks. The two `leynos/concordat` rounds report only the
  built-in checks, and one `leynos/netsuke` revision lists only the 10
  organization checks.
- **Inconclusive checks.** 53 of the 681 check results are `inconclusive`.
  They are CodeRabbit's own outcome, not a recovery failure.
- **Not ground truth.** CodeRabbit's findings and check results are a
  reference to compare against. Adjudication decides which of them are real.
- **First rounds only.** Later rounds review an incremental push, which
  Dakar's full-range review cannot match like for like.

## Rounds

| Round                                        | Size   | Toolchain | Files | Findings | Pre-merge checks (not passed)            | Head       |
| -------------------------------------------- | ------ | --------- | ----- | -------- | ---------------------------------------- | ---------- |
| `leynos/agent-template-typescript-mockup#10` | tiny   | python    | 1     | 5        | 14 (1 failed)                            | `648022f4` |
| `leynos/css-view#105`                        | tiny   | python    | 1     | 7        | 14 (2 failed, 1 warning)                 | `4f9b88e9` |
| `leynos/df12-documentation-skills#25`        | tiny   | python    | 1     | 0        | 14 (2 failed, 3 warning)                 | `99c05685` |
| `leynos/msgspec-crockford#77`                | tiny   | config    | 1     | 0        | 14 (1 warning)                           | `823c147a` |
| `leynos/netsuke#1274`                        | tiny   | docs      | 1     | 0        | 10 (none)                                | `950f66fa` |
| `leynos/ortho-config#673`                    | tiny   | config    | 1     | 1        | 14 (10 inconclusive)                     | `c7d49f1a` |
| `leynos/podbot#326`                          | tiny   | config    | 1     | 1        | 14 (none)                                | `220846ce` |
| `leynos/wireframe#1078`                      | tiny   | docs      | 1     | 1        | 14 (none)                                | `6ed49109` |
| `leynos/axinite#841`                         | small  | python    | 5     | 1        | 14 (2 failed, 1 inconclusive, 1 warning) | `a5ab9067` |
| `leynos/bash-completions-rpm#9`              | small  | python    | 3     | 8        | 14 (2 failed, 1 warning)                 | `26fa5cfb` |
| `leynos/ccnag#100`                           | small  | python    | 3     | 1        | 14 (1 failed)                            | `0cd6f881` |
| `leynos/ccnag#101`                           | small  | python    | 3     | 7        | 14 (2 failed, 2 warning)                 | `8ac4f175` |
| `leynos/chutoro#502`                         | small  | docs      | 2     | 1        | 14 (none)                                | `c91e3b53` |
| `leynos/dbar#145`                            | small  | rust      | 4     | 1        | 14 (10 inconclusive)                     | `7eedd9c3` |
| `leynos/femtologging#707`                    | small  | python    | 4     | 0        | 14 (none)                                | `21a78ecf` |
| `leynos/ishiban#46`                          | small  | docs      | 4     | 2        | 14 (1 failed)                            | `39966b27` |
| `leynos/mornington#52`                       | small  | rust      | 5     | 1        | 14 (none)                                | `a8692979` |
| `leynos/rentaneko#180`                       | small  | docs      | 4     | 1        | 14 (1 failed)                            | `ef515d2a` |
| `leynos/rstest-bdd#994`                      | small  | docs      | 2     | 1        | 14 (2 failed, 1 warning)                 | `9973d46d` |
| `leynos/splitters#76`                        | small  | rust      | 3     | 1        | 14 (10 inconclusive)                     | `ed3c2bae` |
| `leynos/axinite#726`                         | medium | python    | 20    | 1        | 15 (3 failed, 2 warning)                 | `982cbbb7` |
| `leynos/cabochon#119`                        | medium | docs      | 8     | 0        | 14 (2 failed)                            | `e7d538a3` |
| `leynos/chutoro#413`                         | medium | python    | 8     | 1        | 14 (2 failed, 1 warning)                 | `f1b8fc20` |
| `leynos/concordat#440`                       | medium | python    | 19    | 9        | 4 (none)                                 | `1ac038a7` |
| `leynos/create-labels#187`                   | medium | docs      | 6     | 0        | 14 (2 failed)                            | `508a3ed4` |
| `leynos/ddlint#453`                          | medium | rust      | 6     | 1        | 14 (10 inconclusive)                     | `c71c1703` |
| `leynos/df12-www#199`                        | medium | python    | 8     | 0        | 14 (1 failed, 1 warning)                 | `8cf4b800` |
| `leynos/diesel-cte-ext#236`                  | medium | docs      | 6     | 0        | 14 (2 failed)                            | `7f436ce8` |
| `leynos/fingermouse#200`                     | medium | docs      | 6     | 0        | 14 (2 failed)                            | `2e2f06b4` |
| `leynos/frankie#211`                         | medium | rust      | 14    | 1        | 14 (10 inconclusive)                     | `9e70030b` |
| `leynos/gauss#303`                           | medium | rust      | 8     | 2        | 15 (3 failed, 1 warning)                 | `9698a4b5` |
| `leynos/lille#406`                           | medium | rust      | 12    | 3        | 15 (2 failed, 2 warning)                 | `b8449931` |
| `leynos/makeutil#110`                        | medium | docs      | 15    | 1        | 14 (none)                                | `c2b470e0` |
| `leynos/malarky#83`                          | medium | rust      | 14    | 1        | 14 (none)                                | `4a7da409` |
| `leynos/mdast-check#158`                     | medium | docs      | 6     | 0        | 14 (1 failed)                            | `e42640c6` |
| `leynos/shared-actions#743`                  | medium | python    | 7     | 0        | 14 (2 failed, 1 warning)                 | `a56dbb46` |
| `leynos/chutoro#507`                         | large  | rust      | 28    | 1        | 14 (2 warning)                           | `ae07723c` |
| `leynos/comenq#317`                          | large  | rust      | 60    | 16       | 14 (2 failed, 1 warning)                 | `02ae91b0` |
| `leynos/concordat#433`                       | large  | python    | 22    | 5        | 4 (none)                                 | `dfc0330f` |
| `leynos/frankie#208`                         | large  | rust      | 33    | 3        | 14 (none)                                | `817243d7` |
| `leynos/gauss#338`                           | large  | rust      | 52    | 7        | 14 (1 warning)                           | `91f4590e` |
| `leynos/lading#430`                          | large  | python    | 35    | 2        | 14 (1 failed)                            | `cd09ba1c` |
| `leynos/mriya#219`                           | large  | rust      | 26    | 7        | 15 (3 failed, 3 warning)                 | `8acad26d` |
| `leynos/mriya#322`                           | large  | rust      | 33    | 2        | 14 (2 warning)                           | `3bccb483` |
| `leynos/netsuke#1247`                        | large  | python    | 26    | 1        | 14 (1 inconclusive)                      | `1637f963` |
| `leynos/odw-lint#20`                         | large  | docs      | 99    | 2        | 14 (none)                                | `c8b2a34f` |
| `leynos/ortho-config#664`                    | large  | rust      | 27    | 8        | 15 (3 failed, 3 warning)                 | `501ab831` |
| `leynos/weaver#489`                          | large  | rust      | 26    | 2        | 14 (none)                                | `47bb1b00` |
| `leynos/whitaker#699`                        | large  | rust      | 42    | 1        | 14 (2 failed, 1 warning)                 | `4a75baaa` |
| `leynos/wildside-engine#277`                 | large  | rust      | 23    | 2        | 14 (1 failed, 1 inconclusive, 1 warning) | `30afe701` |

_Table: the 50 rounds. Findings counts inline findings in the round's review.
Pre-merge checks gives the number of checks and those that did not pass._
