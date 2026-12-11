/**
 * Exercise the CodeRabbit round harvester's `record`, `candidates` and `table`
 * commands at the command boundary.
 *
 * Each test runs `scripts/coderabbit-rounds-cli.mjs` as a child process
 * against the sandbox in `tests/helpers/rounds-sandbox.mjs`: a fake `gh`
 * answers GraphQL requests from fixture data and logs them, and a local Git
 * repository stands in for the source repository, pre-cloned into the work
 * directory, so no test contacts GitHub. The `tag` command has its own file,
 * `tests/coderabbit-tag-cli.test.mjs`.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, onTestFinished, test } from 'bun:test'

import { findingNode, git, JSON_NULL, PR, REPO, roundFixtures, runCli, sandbox, TABLE } from './helpers/rounds-sandbox.mjs'

const RECORD = 'widget-pr-7.json'

describe('record', () => {
  test('writes the record and corpus entry for the round and excludes replies', () => {
    const box = sandbox()

    const result = runCli(box, roundFixtures(box), ['record', '--round', `${REPO}#${PR}`])

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, `recorded ${REPO}#${PR}: small, rust\n`)
    const record = JSON.parse(readFileSync(join(box.records, RECORD), 'utf8'))
    assert.equal(record.round.head, box.head)
    assert.equal(record.round.base, box.base)
    assert.deepEqual(
      record.coderabbit.findings.map(({ id, title }) => [id, title]),
      [[31, 'Handle the empty case']],
    )
    assert.equal(record.coderabbit.summaryComment.supersededAt, '2026-12-01T11:00:00Z')
    assert.equal(record.coderabbit.summaryComment.revisionEditedAt, '2026-12-01T10:05:00Z')
    assert.deepEqual(JSON.parse(readFileSync(box.corpus, 'utf8')), [
      { tier: 'cr-round-small', repo: REPO, pr: PR, base: box.base, head: box.head },
    ])
    assert.ok(!result.requests.includes('createRef'))
  })

  test('reads every page of the selected review\'s comments before excluding replies', () => {
    const box = sandbox()
    const fixtures = roundFixtures(box)
    const reply = { ...findingNode(33, 'Resolved.'), replyTo: { id: 'X' } }
    const pageOne = { pageInfo: { hasNextPage: true, endCursor: 'CURSOR_1' }, nodes: [findingNode(31)] }
    const pageTwo = { pageInfo: { hasNextPage: false, endCursor: JSON_NULL }, nodes: [findingNode(32), reply] }
    fixtures.comments = [{ node: { comments: pageOne } }, { node: { comments: pageTwo } }]

    const result = runCli(box, fixtures, ['record', '--round', `${REPO}#${PR}`])

    assert.equal(result.status, 0, result.stderr)
    const record = JSON.parse(readFileSync(join(box.records, RECORD), 'utf8'))
    assert.deepEqual(record.coderabbit.findings.map(({ id }) => id), [31, 32])
    assert.equal(result.requests.filter((kind) => kind === 'comments').length, 2)
  })

  test('treats a commit that only existed before a later force push as pushed after the head', () => {
    const box = sandbox()
    const fixtures = roundFixtures(box)
    const pullRequest = fixtures.round.repository.pullRequest
    pullRequest.commits = { nodes: [{ commit: { oid: box.head } }] }
    pullRequest.timelineItems = {
      nodes: [{ createdAt: '2026-12-01T12:00:00Z', beforeCommit: { oid: box.later }, afterCommit: { oid: box.head } }],
    }
    fixtures.edits.node.userContentEdits.nodes[2].diff = `${TABLE}\n> - Checked commit ${box.mid}`

    const result = runCli(box, fixtures, ['record', '--round', `${REPO}#${PR}`])

    assert.equal(result.status, 0, result.stderr)
    const { summaryComment } = JSON.parse(readFileSync(join(box.records, RECORD), 'utf8')).coderabbit
    assert.equal(summaryComment.supersededAt, '2026-12-01T11:00:00Z')
    assert.equal(summaryComment.revisionEditedAt, '2026-12-01T10:05:00Z')
  })

  test('ignores Git repository variables inherited from the caller', () => {
    const box = sandbox()
    const decoy = mkdtempSync(join(tmpdir(), 'dakar-rounds-decoy-'))
    onTestFinished(() => rmSync(decoy, { recursive: true, force: true }))
    git(decoy, ['init', '--quiet', '--bare'])

    const result = runCli(box, roundFixtures(box), ['record', '--round', `${REPO}#${PR}`], {
      GIT_DIR: decoy,
      GIT_WORK_TREE: decoy,
      GIT_INDEX_FILE: join(decoy, 'index'),
      GIT_OBJECT_DIRECTORY: join(decoy, 'objects'),
    })

    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(readFileSync(join(box.records, RECORD), 'utf8')).round.head, box.head)
  })

  test('refuses a private repository and writes nothing', () => {
    const box = sandbox()

    const result = runCli(box, roundFixtures(box, { visibility: 'PRIVATE' }), ['record', '--round', `${REPO}#${PR}`])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /not a merge into the default branch of a public, active repository/u)
    assert.ok(!existsSync(join(box.records, RECORD)))
    assert.equal(readFileSync(box.corpus, 'utf8'), '[]\n')
  })

  test('refuses an unmerged pull request before reading its edit history', () => {
    const box = sandbox()

    const result = runCli(box, roundFixtures(box, { mergedAt: JSON_NULL }), ['record', '--round', `${REPO}#${PR}`])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /example\/widget#7 is not merged/u)
    assert.ok(!result.requests.includes('edits'))
    assert.ok(!existsSync(join(box.records, RECORD)))
    assert.equal(readFileSync(box.corpus, 'utf8'), '[]\n')
  })

  test('refuses a pull request GitHub does not return', () => {
    const box = sandbox()
    const fixtures = { ...roundFixtures(box), round: { repository: { pullRequest: JSON_NULL } } }

    const result = runCli(box, fixtures, ['record', '--round', `${REPO}#${PR}`])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /was not found/u)
  })

  test('leaves both files unchanged when the corpus pins the pull request under another tier', () => {
    const box = sandbox()
    const pinned = `${JSON.stringify([{ tier: 'skill-clean', repo: REPO, pr: PR, base: 'b', head: 'h' }], undefined, 2)}\n`
    writeFileSync(box.corpus, pinned)

    const result = runCli(box, roundFixtures(box), ['record', '--round', `${REPO}#${PR}`])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /already pinned under tier skill-clean/u)
    assert.equal(readFileSync(box.corpus, 'utf8'), pinned)
    assert.ok(!existsSync(join(box.records, RECORD)))
  })

  test('refuses to overwrite another repository\'s record that shares the file name', () => {
    const box = sandbox()
    const foreign = `${JSON.stringify({ repo: 'other-owner/widget', pr: PR })}\n`
    writeFileSync(join(box.records, RECORD), foreign)

    const result = runCli(box, roundFixtures(box), ['record', '--round', `${REPO}#${PR}`])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /records other-owner\/widget, not example\/widget/u)
    assert.deepEqual(result.requests, [])
    assert.equal(readFileSync(join(box.records, RECORD), 'utf8'), foreign)
    assert.equal(readFileSync(box.corpus, 'utf8'), '[]\n')
  })

  test('replaces the record of the same repository and pull request', () => {
    const box = sandbox()
    const args = ['record', '--round', `${REPO}#${PR}`]
    assert.equal(runCli(box, roundFixtures(box), args).status, 0)

    const again = runCli(box, roundFixtures(box), args)

    assert.equal(again.status, 0, again.stderr)
    assert.equal(JSON.parse(readFileSync(box.corpus, 'utf8')).length, 1)
  })
})

describe('candidates', () => {
  /** A search result for one pull request. */
  const result = (number, visibility) => ({
    number,
    url: `https://github.com/example/widget/pull/${number}`,
    title: `PR ${number}`,
    mergedAt: '2026-12-01T12:00:00Z',
    changedFiles: 3,
    baseRefName: 'main',
    repository: { nameWithOwner: REPO, isArchived: false, visibility, defaultBranchRef: { name: 'main' } },
    reviews: {
      nodes: [
        {
          databaseId: 1,
          author: { login: 'coderabbitai' },
          state: 'COMMENTED',
          submittedAt: '2026-12-01T10:00:00Z',
          url: 'u',
          commit: { oid: 'a'.repeat(40) },
          comments: { totalCount: 2 },
        },
      ],
    },
  })
  const fixtures = {
    search: {
      search: { pageInfo: { hasNextPage: false, endCursor: JSON_NULL }, nodes: [result(7, 'PUBLIC'), result(8, 'PRIVATE')] },
    },
  }
  const expected = [
    {
      round: `${REPO}#7`,
      title: 'PR 7',
      mergedAt: '2026-12-01T12:00:00Z',
      changedFiles: 3,
      reviewCommit: 'a'.repeat(40),
      inlineComments: 2,
    },
  ]

  test('prints the qualifying candidates', () => {
    const box = sandbox()

    const run = runCli(box, fixtures, ['candidates', '--search', 'org:example is:pr is:merged'])

    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(JSON.parse(run.stdout), expected)
  })

  test('follows the search cursor and prints the qualifying candidates of every page', () => {
    const box = sandbox()
    const pageOne = { search: { pageInfo: { hasNextPage: true, endCursor: 'CURSOR_1' }, nodes: [result(7, 'PUBLIC')] } }
    const pageTwo = { search: { pageInfo: { hasNextPage: false, endCursor: JSON_NULL }, nodes: [result(9, 'PUBLIC')] } }

    const run = runCli(box, { search: [pageOne, pageTwo] }, ['candidates', '--search', 'org:example is:pr is:merged'])

    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(
      JSON.parse(run.stdout).map(({ round }) => round),
      [`${REPO}#7`, `${REPO}#9`],
    )
    assert.deepEqual(run.requests, ['search', 'search'])
  })

  test('writes the candidates to --out instead of standard output', () => {
    const box = sandbox()
    const out = join(box.root, 'candidates.json')

    const run = runCli(box, fixtures, ['candidates', '--search', 'org:example', '--out', out])

    assert.equal(run.status, 0, run.stderr)
    assert.equal(run.stdout, '')
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), expected)
  })
})

describe('table and command dispatch', () => {
  test('rewrites only the README text between the markers', () => {
    const box = sandbox()
    assert.equal(runCli(box, roundFixtures(box), ['record', '--round', `${REPO}#${PR}`]).status, 0)
    writeFileSync(join(box.records, 'README.md'), 'Intro.\n<!-- rounds-table:start -->\nold\n<!-- rounds-table:end -->\nEnd.\n')

    const result = runCli(box, {}, ['table'])

    assert.equal(result.status, 0, result.stderr)
    const readme = readFileSync(join(box.records, 'README.md'), 'utf8')
    assert.match(readme, /^Intro\.\n<!-- rounds-table:start -->\n\n\| Round /u)
    assert.match(readme, /`example\/widget#7` \| small/u)
    assert.match(readme, /<!-- rounds-table:end -->\nEnd\.\n$/u)
  })

  test('fails when the README has no table markers', () => {
    const box = sandbox()
    writeFileSync(join(box.records, 'README.md'), 'No markers.\n')

    const result = runCli(box, {}, ['table'])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /README must contain/u)
  })

  test('rejects an unknown command', () => {
    const box = sandbox()

    const result = runCli(box, {}, ['harvest'])

    assert.notEqual(result.status, 0)
    assert.equal(result.stderr, 'unknown command harvest; expected candidates, record, tag, table\n')
  })
})
