/**
 * Pin the rules that decide which CodeRabbit rounds enter the corpus and what
 * their records hold.
 *
 * The cases cover corpus eligibility, choosing the reviewer's first review,
 * turning review comments into findings, pinning corpus entries, classifying a
 * round's diff, building a record and its corpus entry, and the README table.
 * Parsing the comment text, tag policy, Git access, and the committed corpus
 * have their own files. GitHub is never contacted.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { describe, test } from 'bun:test'

import {
  assertEligiblePullRequest,
  corpusEntryFor,
  countFileKinds,
  fileKind,
  isCorpusEligible,
  pinCorpusEntry,
  sizeTier,
  toolchainOf,
} from '../scripts/coderabbit-corpus.mjs'
import { buildRoundRecord } from '../scripts/coderabbit-record-builder.mjs'
import { candidateRound } from '../scripts/coderabbit-candidates.mjs'
import {
  firstReviewBy,
  pushedCommits,
  roundFindings,
  selectCoderabbitRound,
} from '../scripts/coderabbit-round-record.mjs'
import { parseRoundReference } from '../scripts/coderabbit-github.mjs'
import { withRoundsTable } from '../scripts/rounds-table.mjs'
import { BASE, HEAD, JSON_NULL, tableRevision } from './helpers/coderabbit-fixtures.mjs'

describe('corpus policy', () => {
  test.each([
    [{ visibility: 'PUBLIC', isArchived: false, baseRef: 'main', defaultBranch: 'main' }, true],
    [{ visibility: 'PRIVATE', isArchived: false, baseRef: 'main', defaultBranch: 'main' }, false],
    [{ visibility: 'INTERNAL', isArchived: false, baseRef: 'main', defaultBranch: 'main' }, false],
    [{ visibility: 'PUBLIC', isArchived: true, baseRef: 'main', defaultBranch: 'main' }, false],
    [{ visibility: 'PUBLIC', isArchived: false, baseRef: 'feature', defaultBranch: 'main' }, false],
  ])('eligibility of %j is %s', (target, eligible) => {
    assert.equal(isCorpusEligible(target), eligible)
  })

  test('takes the reviewer\'s earliest review that recorded a commit', () => {
    const reviews = [
      { login: 'coderabbitai', submittedAt: '2026-12-01T12:00:00Z', commit: 'c2' },
      { login: 'someone', submittedAt: '2026-12-01T09:00:00Z', commit: 'c0' },
      { login: 'coderabbitai', submittedAt: '2026-12-01T10:00:00Z', commit: JSON_NULL },
      { login: 'coderabbitai', submittedAt: '2026-12-01T11:00:00Z', commit: 'c1' },
    ]

    assert.equal(firstReviewBy(reviews, 'coderabbitai').commit, 'c1')
    assert.equal(firstReviewBy(reviews, 'nobody'), undefined)
  })

  describe('findings', () => {
    const comment = {
      id: 1,
      url: 'u1',
      reviewId: 21,
      path: 'src/a.rs',
      startLine: 3,
      line: 5,
      body: '**Major** · **Security** · **Quick win**\n\n**Validate the input.**',
      isReply: false,
    }
    const finding = {
      id: 1,
      url: 'u1',
      reviewId: 21,
      path: 'src/a.rs',
      startLine: 3,
      line: 5,
      severity: 'major',
      category: 'Security',
      effort: 'Quick win',
      title: 'Validate the input',
    }

    test('keeps top-level comments as findings, each naming its review, and drops replies', () => {
      const reply = { ...comment, id: 2, body: 'Resolved, thanks.', isReply: true }

      assert.deepEqual(roundFindings([comment, reply], 21), [finding])
    })

    test('keeps findings that all come from the selected review', () => {
      const second = { ...comment, id: 3, url: 'u3' }

      assert.deepEqual(
        roundFindings([comment, second], 21).map(({ id, reviewId }) => [id, reviewId]),
        [
          [1, 21],
          [3, 21],
        ],
      )
    })

    test('refuses a finding produced by another review of the pull request', () => {
      const other = { ...comment, id: 3, url: 'u3', reviewId: 22 }

      assert.throws(
        () => roundFindings([comment, other], 21),
        /comment 3 belongs to review 22, not the selected review 21/u,
      )
    })

    test('refuses a comment that does not name its review', () => {
      assert.throws(() => roundFindings([{ ...comment, reviewId: undefined }], 21), /not the selected review 21/u)
    })
  })

  describe('round selection', () => {
    const review = (id, login, submittedAt, commit) => ({ id, databaseId: id, login, submittedAt, commit, inlineComments: id })
    const target = { visibility: 'PUBLIC', isArchived: false, baseRef: 'main', defaultBranch: 'main' }
    const summary = { id: 'IC_1', databaseId: 1, url: 'u', login: 'coderabbitai', body: 'summarize by coderabbit.ai' }

    test('selects the first review of CodeRabbit however many reviews precede it in the list', () => {
      const others = Array.from({ length: 40 }, (_, index) =>
        review(index, 'someone', `2026-12-01T09:${String(index).padStart(2, '0')}:00Z`, 'c0'),
      )
      const reviews = [...others, review(90, 'coderabbitai', '2026-12-01T10:00:00Z', 'c1')]

      assert.equal(selectCoderabbitRound('o/r#1', reviews, [summary]).review.id, 90)
    })

    test('finds the summary comment after any number of other comments', () => {
      const chatter = Array.from({ length: 120 }, (_, index) => ({ ...summary, id: `IC_${index + 2}`, login: 'someone', body: 'hi' }))

      const selected = selectCoderabbitRound('o/r#1', [review(1, 'coderabbitai', '2026-12-01T10:00:00Z', 'c1')], [...chatter, summary])

      assert.equal(selected.summary.id, 'IC_1')
    })

    test('refuses a pull request with no review on a commit or no summary comment', () => {
      const reviews = [review(1, 'coderabbitai', '2026-12-01T10:00:00Z', 'c1')]

      assert.throws(() => selectCoderabbitRound('o/r#1', reviews, []), /o\/r#1 has no CodeRabbit review on a commit, or no summary comment/u)
      assert.throws(() => selectCoderabbitRound('o/r#1', [], [summary]), /no CodeRabbit review on a commit/u)
    })

    test('turns an eligible search result with a CodeRabbit review into a candidate', () => {
      const source = {
        repo: 'o/r',
        number: 4,
        title: 'T',
        mergedAt: '2026-12-02T00:00:00Z',
        changedFiles: 3,
        target,
        reviews: [review(2, 'coderabbitai', '2026-12-01T10:00:00Z', 'c1')],
      }

      assert.deepEqual(candidateRound(source), {
        round: 'o/r#4',
        title: 'T',
        mergedAt: '2026-12-02T00:00:00Z',
        changedFiles: 3,
        reviewCommit: 'c1',
        inlineComments: 2,
      })
      assert.equal(candidateRound({ ...source, target: { ...target, visibility: 'PRIVATE' } }), undefined)
      assert.equal(candidateRound({ ...source, reviews: [] }), undefined)
    })

    test('lists current commits and both ends of a later force push, without the head', () => {
      const pushes = [
        { createdAt: '2026-12-01T09:00:00Z', before: 'old', after: 'older' },
        { createdAt: '2026-12-01T12:00:00Z', before: 'replaced', after: 'head' },
      ]

      assert.deepEqual(pushedCommits(['head', 'tip'], pushes, { commit: 'head', submittedAt: '2026-12-01T10:00:00Z' }), [
        'tip',
        'replaced',
      ])
    })

    test('refuses a pull request that is missing, unmerged or outside the corpus', () => {
      const merged = { mergedAt: '2026-12-02T00:00:00Z', target }

      assert.doesNotThrow(() => assertEligiblePullRequest('o/r#1', merged))
      assert.throws(() => assertEligiblePullRequest('o/r#1', undefined), /o\/r#1 was not found/u)
      assert.throws(() => assertEligiblePullRequest('o/r#1', { ...merged, mergedAt: JSON_NULL }), /o\/r#1 is not merged/u)
      assert.throws(
        () => assertEligiblePullRequest('o/r#1', { ...merged, target: { ...target, isArchived: true } }),
        /not a merge into the default branch of a public, active repository/u,
      )
    })
  })

  test('appends a new round, replaces a round pin, and refuses another tier', () => {
    const entry = { tier: 'cr-round-small', repo: 'o/r', pr: 1, base: 'b2', head: 'h2' }
    const older = { ...entry, tier: 'cr-round-tiny', base: 'b1', head: 'h1' }
    const other = { tier: 'skill', repo: 'o/x', pr: 9, base: 'b', head: 'h' }
    const corpus = [other, older]

    assert.deepEqual(pinCorpusEntry([other], entry), [other, entry])
    assert.deepEqual(pinCorpusEntry(corpus, entry), [other, entry])
    assert.deepEqual(corpus, [other, older])
    assert.throws(() => pinCorpusEntry([{ ...entry, tier: 'skill-clean' }], entry), /already pinned under tier skill-clean$/u)
  })

  test('treats a case-only owner change as the same repository, but not another owner', () => {
    const entry = { tier: 'cr-round-small', repo: 'Example/widget', pr: 7, base: 'b2', head: 'h2' }
    const pinned = { ...entry, repo: 'example/widget', base: 'b1', head: 'h1' }
    const elsewhere = { ...entry, repo: 'owner-b/widget' }

    assert.deepEqual(pinCorpusEntry([pinned], entry), [entry])
    assert.throws(
      () => pinCorpusEntry([{ ...pinned, tier: 'skill-clean' }], entry),
      /already pinned under tier skill-clean$/u,
    )
    assert.deepEqual(pinCorpusEntry([pinned], elsewhere), [pinned, elsewhere])
  })
})

describe('diff classification', () => {
  test.each([
    ['src/lib.rs', 'rust'],
    ['pkg/module.py', 'python'],
    ['web/app.tsx', 'typescript'],
    ['scripts/tool.mjs', 'javascript'],
    ['docs/guide.md', 'docs'],
    ['.github/workflows/ci.yml', 'config'],
    ['Makefile', 'other'],
    ['.gitignore', 'other'],
  ])('%s is %s', (path, kind) => {
    assert.equal(fileKind(path), kind)
  })

  test('counts kinds in alphabetical key order', () => {
    assert.deepEqual(Object.entries(countFileKinds(['b.rs', 'a.md', 'c.rs', 'Makefile'])), [
      ['docs', 1],
      ['other', 1],
      ['rust', 2],
    ])
  })

  test('names the most-changed code kind and breaks ties in a fixed order', () => {
    assert.equal(toolchainOf({ docs: 9, python: 2, rust: 1 }), 'python')
    assert.equal(toolchainOf({ python: 2, rust: 2 }), 'rust')
    assert.equal(toolchainOf({ javascript: 3, typescript: 3 }), 'typescript')
    assert.equal(toolchainOf({ config: 2, docs: 1 }), 'docs')
    assert.equal(toolchainOf({ config: 2, other: 1 }), 'config')
  })

  test.each([
    [1, 'tiny'],
    [2, 'small'],
    [5, 'small'],
    [6, 'medium'],
    [20, 'medium'],
    [21, 'large'],
  ])('%i changed files is %s', (files, tier) => {
    assert.equal(sizeTier(files), tier)
  })
})

describe('records', () => {
  const position = {
    roundStartedAt: '2026-12-01T10:01:00Z',
    nextRoundStartedAt: JSON_NULL,
    supersededAt: JSON_NULL,
    recordedBase: BASE,
    revision: { editedAt: '2026-12-01T10:06:00Z', body: tableRevision([['Title check', 'Passed', 'Fine.']]) },
  }
  const record = buildRoundRecord({
    pullRequest: { repo: 'leynos/example', pr: 12, url: 'https://github.com/leynos/example/pull/12', title: 'Add a thing' },
    review: { id: 1, url: 'u', state: 'COMMENTED', submittedAt: '2026-12-01T10:00:00Z', commit: HEAD },
    findings: [],
    summaryComment: { id: 2, url: 's' },
    position,
    diff: { base: BASE, paths: ['src/a.rs', 'src/b.rs'], shortstat: '2 files changed' },
  })

  test('describes the round, tags, and checks, with adjudication pending', () => {
    assert.equal(record.round.sizeTier, 'small')
    assert.equal(record.round.toolchain, 'rust')
    assert.deepEqual(record.round.tags, {
      base: 'refs/tags/dakar-eval/pr-12-base',
      head: 'refs/tags/dakar-eval/pr-12-head',
    })
    assert.equal(record.coderabbit.summaryComment.revisionEditedAt, '2026-12-01T10:06:00Z')
    assert.equal(record.coderabbit.premergeChecks[0].name, 'Title check')
    assert.equal(record.adjudication, JSON_NULL)
  })

  test('derives the corpus entry the live harness reads', () => {
    assert.deepEqual(corpusEntryFor(record), {
      tier: 'cr-round-small',
      repo: 'leynos/example',
      pr: 12,
      base: BASE,
      head: HEAD,
    })
  })

  test('parses round references', () => {
    assert.deepEqual(parseRoundReference('leynos/ortho-config#673'), {
      repo: 'leynos/ortho-config',
      owner: 'leynos',
      name: 'ortho-config',
      pr: 673,
    })
    assert.throws(() => parseRoundReference('ortho-config#673'), /owner\/repo#number/u)
  })

  test('rewrites only the text between the table markers', () => {
    const readme = 'Intro.\n\n<!-- rounds-table:start -->\nold\n<!-- rounds-table:end -->\n\nOutro.\n'
    const updated = withRoundsTable(readme, [record])

    assert.ok(updated.startsWith('Intro.\n\n<!-- rounds-table:start -->\n\n| Round'))
    assert.ok(updated.includes('`leynos/example#12` | small | rust      | 2     | 0        | 1 (none)'))
    assert.ok(updated.endsWith('<!-- rounds-table:end -->\n\nOutro.\n'))
    assert.throws(() => withRoundsTable('no markers', [record]), /rounds-table:start/u)
  })
})
