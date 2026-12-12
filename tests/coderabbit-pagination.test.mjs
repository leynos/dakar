/**
 * Prove the CodeRabbit round harvester reads every page of every connection
 * before a rule decides from it.
 *
 * The fake `gh` in `tests/helpers/rounds-sandbox.mjs` answers a paginated
 * fixture by the request's `after` cursor and fails a request whose cursor has
 * no page or that repeats an earlier request, so a client that omits or reuses
 * a cursor cannot pass. Each case puts the decisive evidence on a later page,
 * so a client that stops after the first page picks the wrong round, or none.
 * The same file pins the coordinates and review provenance of the findings
 * that the paged review comments produce.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'bun:test'

import {
  connectionPage,
  discussionNode,
  findingNode,
  JSON_NULL,
  paged,
  PR,
  REPO,
  reviewNode,
  roundFixtures,
  runCli,
  sandbox,
  SUMMARY_BODY,
} from './helpers/rounds-sandbox.mjs'

const RECORD_ARGS = ['record', '--round', `${REPO}#${PR}`]

/** Read the record a run wrote. */
function recordOf(box) {
  return JSON.parse(readFileSync(join(box.records, 'widget-pr-7.json'), 'utf8'))
}

/** The cursors a run sent for one kind of request, in order. */
function cursors(result, kind) {
  return result.calls.filter((call) => call.kind === kind).map((call) => call.after ?? '')
}

describe('record paginates', () => {
  test('the selected review\'s comments, then excludes replies', () => {
    const box = sandbox()
    const fixtures = roundFixtures(box)
    const reply = { ...findingNode(33, 'Resolved.'), replyTo: { id: 'X' } }
    fixtures.comments = paged({
      '': connectionPage('comments', [findingNode(31)], 'CURSOR_1'),
      CURSOR_1: connectionPage('comments', [findingNode(32), reply]),
    })

    const result = runCli(box, fixtures, RECORD_ARGS)

    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(recordOf(box).coderabbit.findings.map(({ id }) => id), [31, 32])
    assert.deepEqual(cursors(result, 'comments'), ['', 'CURSOR_1'])
  })

  test('reviews, and picks CodeRabbit\'s earliest review wherever its page falls', () => {
    const box = sandbox()
    const fixtures = roundFixtures(box)
    const crowd = Array.from({ length: 30 }, (_, index) =>
      reviewNode(100 + index, { login: 'someone', submittedAt: '2026-12-01T09:00:00Z', commit: box.base }),
    )
    const later = reviewNode(22, { submittedAt: '2026-12-01T12:00:00Z', commit: box.later })
    fixtures.reviews = paged({
      '': connectionPage('reviews', [...crowd, later], 'CURSOR_1'),
      CURSOR_1: connectionPage('reviews', [reviewNode(21, { commit: box.head })]),
    })

    const result = runCli(box, fixtures, RECORD_ARGS)

    assert.equal(result.status, 0, result.stderr)
    assert.equal(recordOf(box).coderabbit.review.id, 21)
    assert.equal(recordOf(box).round.head, box.head)
    assert.deepEqual(cursors(result, 'reviews'), ['', 'CURSOR_1'])
    assert.deepEqual(result.calls.find((call) => call.kind === 'comments').id, 'PRR_21')
  })

  test('discussion comments, finding the summary on a later page', () => {
    const box = sandbox()
    const fixtures = roundFixtures(box)
    const chatter = Array.from({ length: 100 }, (_, index) => discussionNode(200 + index, 'someone', 'Thanks.'))
    fixtures.discussion = paged({
      '': connectionPage('comments', chatter, 'CURSOR_1'),
      CURSOR_1: connectionPage('comments', [discussionNode(11, 'coderabbitai', SUMMARY_BODY)]),
    })

    const result = runCli(box, fixtures, RECORD_ARGS)

    assert.equal(result.status, 0, result.stderr)
    assert.equal(recordOf(box).coderabbit.summaryComment.id, 11)
    assert.deepEqual(cursors(result, 'discussion'), ['', 'CURSOR_1'])
  })

  test('commits in pages of at most one hundred, using a commit that only a later page holds', () => {
    const box = sandbox()
    const fixtures = roundFixtures(box)
    fixtures.commits = paged({
      '': connectionPage('commits', [{ commit: { oid: box.head } }], 'CURSOR_1'),
      CURSOR_1: connectionPage('commits', [{ commit: { oid: box.later } }]),
    })

    const result = runCli(box, fixtures, RECORD_ARGS)

    assert.equal(result.status, 0, result.stderr)
    assert.equal(recordOf(box).coderabbit.summaryComment.supersededAt, '2026-12-01T11:00:00Z')
    assert.deepEqual(cursors(result, 'commits'), ['', 'CURSOR_1'])
  })

  test('force pushes, using a replaced tip that only a later page names', () => {
    const box = sandbox()
    const fixtures = roundFixtures(box)
    fixtures.commits = paged({ '': connectionPage('commits', [{ commit: { oid: box.head } }]) })
    fixtures.forcePushes = paged({
      '': connectionPage(
        'timelineItems',
        [{ createdAt: '2026-12-01T09:00:00Z', beforeCommit: { oid: box.base }, afterCommit: { oid: box.base } }],
        'CURSOR_1',
      ),
      CURSOR_1: connectionPage('timelineItems', [
        { createdAt: '2026-12-01T12:00:00Z', beforeCommit: { oid: box.later }, afterCommit: { oid: box.head } },
      ]),
    })

    const result = runCli(box, fixtures, RECORD_ARGS)

    assert.equal(result.status, 0, result.stderr)
    assert.equal(recordOf(box).coderabbit.summaryComment.supersededAt, '2026-12-01T11:00:00Z')
    assert.deepEqual(cursors(result, 'forcePushes'), ['', 'CURSOR_1'])
  })

  test('the summary comment\'s edit history', () => {
    const box = sandbox()
    const fixtures = roundFixtures(box)
    const [start, table, ...rest] = fixtures.edits.pages[''].node.userContentEdits.nodes
    fixtures.edits = paged({
      '': connectionPage('userContentEdits', [start], 'CURSOR_1'),
      CURSOR_1: connectionPage('userContentEdits', [table, ...rest]),
    })

    const result = runCli(box, fixtures, RECORD_ARGS)

    assert.equal(result.status, 0, result.stderr)
    assert.equal(recordOf(box).coderabbit.summaryComment.revisionEditedAt, '2026-12-01T10:05:00Z')
    assert.deepEqual(cursors(result, 'edits'), ['', 'CURSOR_1'])
  })

  test('fails, rather than stopping early, when a page the connection promises is not served', () => {
    const box = sandbox()
    const fixtures = roundFixtures(box)
    fixtures.comments = paged({ '': connectionPage('comments', [findingNode(31)], 'CURSOR_1') })

    const result = runCli(box, fixtures, RECORD_ARGS)

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /no comments page for cursor "CURSOR_1"/u)
    assert.ok(!existsSync(join(box.records, 'widget-pr-7.json')))
  })
})

describe('record stores the coordinates the review was submitted with', () => {
  test('uses original coordinates only, and keeps a missing original start as null', () => {
    const box = sandbox()
    const fixtures = roundFixtures(box)
    const moved = { ...findingNode(31), line: 38, startLine: 36, originalLine: 28, originalStartLine: 26 }
    const single = { ...findingNode(34), line: 40, startLine: 39, originalLine: 30, originalStartLine: JSON_NULL }
    const gone = { ...findingNode(35), line: JSON_NULL, startLine: JSON_NULL, originalLine: JSON_NULL, originalStartLine: JSON_NULL }
    fixtures.comments = paged({ '': connectionPage('comments', [moved, single, gone]) })

    const result = runCli(box, fixtures, RECORD_ARGS)

    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(
      recordOf(box).coderabbit.findings.map(({ id, startLine, line }) => [id, startLine, line]),
      [
        [31, 26, 28],
        [34, JSON_NULL, 30],
        [35, JSON_NULL, JSON_NULL],
      ],
    )
  })

  test('names the producing review on every finding and refuses another review\'s comment', () => {
    const box = sandbox()
    assert.equal(runCli(box, roundFixtures(box), RECORD_ARGS).status, 0)
    assert.deepEqual(
      recordOf(box).coderabbit.findings.map(({ reviewId }) => reviewId),
      [recordOf(box).coderabbit.review.id],
    )

    const other = sandbox()
    const fixtures = roundFixtures(other)
    fixtures.comments = paged({
      '': connectionPage('comments', [findingNode(31), { ...findingNode(32), pullRequestReview: { databaseId: 22 } }]),
    })

    const result = runCli(other, fixtures, RECORD_ARGS)

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /comment 32 belongs to review 22, not the selected review 21/u)
    assert.ok(!existsSync(join(other.records, 'widget-pr-7.json')))
  })
})

describe('candidates paginates', () => {
  /** A search result whose reviews continue on a later page. */
  const searchResult = (reviewsPage) => ({
    id: 'PR_7',
    number: 7,
    url: 'https://github.com/example/widget/pull/7',
    title: 'PR 7',
    mergedAt: '2026-12-01T12:00:00Z',
    changedFiles: 3,
    baseRefName: 'main',
    repository: { nameWithOwner: REPO, isArchived: false, visibility: 'PUBLIC', defaultBranchRef: { name: 'main' } },
    reviews: reviewsPage,
  })
  const crowd = Array.from({ length: 30 }, (_, index) => reviewNode(100 + index, { login: 'someone', commit: 'b'.repeat(40) }))
  const searchPage = (nodes, next = JSON_NULL) => ({
    search: { pageInfo: { hasNextPage: next !== JSON_NULL, endCursor: next }, nodes },
  })

  test('the search cursor, printing the candidates of every page', () => {
    const box = sandbox()
    const first = searchResult({ pageInfo: { hasNextPage: false, endCursor: JSON_NULL }, nodes: [reviewNode(1, { commit: 'a'.repeat(40) })] })
    const second = { ...first, id: 'PR_9', number: 9 }
    const fixtures = { search: paged({ '': searchPage([first], 'CURSOR_1'), CURSOR_1: searchPage([second]) }) }

    const run = runCli(box, fixtures, ['candidates', '--search', 'org:example is:pr is:merged'])

    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(JSON.parse(run.stdout).map(({ round }) => round), [`${REPO}#7`, `${REPO}#9`])
    assert.deepEqual(cursors(run, 'search'), ['', 'CURSOR_1'])
  })

  test('a pull request\'s reviews, finding CodeRabbit\'s review on a later page', () => {
    const box = sandbox()
    const first = searchResult({ pageInfo: { hasNextPage: true, endCursor: 'CURSOR_1' }, nodes: crowd })
    const fixtures = {
      search: paged({ '': searchPage([first]) }),
      reviews: paged({ CURSOR_1: connectionPage('reviews', [reviewNode(1, { commit: 'a'.repeat(40) })]) }),
    }

    const run = runCli(box, fixtures, ['candidates', '--search', 'org:example is:pr is:merged'])

    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(JSON.parse(run.stdout).map(({ round, reviewCommit }) => [round, reviewCommit]), [[`${REPO}#7`, 'a'.repeat(40)]])
    assert.deepEqual(run.calls.filter((call) => call.kind === 'reviews'), [{ kind: 'reviews', id: 'PR_7', after: 'CURSOR_1' }])
  })

  test('no further reviews of an archived repository, which cannot enter the corpus', () => {
    const box = sandbox()
    const archived = searchResult({ pageInfo: { hasNextPage: true, endCursor: 'CURSOR_1' }, nodes: crowd })
    archived.repository.isArchived = true
    // No `reviews` fixture: the fake gh fails any request for a further page.
    const fixtures = { search: paged({ '': searchPage([archived]) }) }

    const run = runCli(box, fixtures, ['candidates', '--search', 'org:example is:pr is:merged'])

    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(JSON.parse(run.stdout), [])
    assert.deepEqual(run.calls.filter((call) => call.kind === 'reviews'), [])
  })
})
