/**
 * Exercise the CodeRabbit round harvester at its command boundary.
 *
 * Each test runs `scripts/coderabbit-rounds-cli.mjs` as a child process. A
 * fake `gh` early on `PATH` answers GraphQL requests from fixture data and logs
 * every request, so the tests can prove what was read and that `--dry-run`
 * and refusals never send a mutation. A local Git repository stands in for
 * the source repository, pre-cloned into the work directory, so no test
 * contacts GitHub.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, onTestFinished, test } from 'bun:test'

import { triggeringWorkflows } from '../scripts/coderabbit-rounds-cli.mjs'
import { NODE_BIN } from './helpers/node-runtime.mjs'

const CLI = fileURLToPath(new URL('../scripts/coderabbit-rounds-cli.mjs', import.meta.url))
const REPO = 'example/widget'
const PR = 7

/** A fake `gh` that answers `api graphql` from a fixture file and logs requests. */
const FAKE_GH = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs')
const args = process.argv.slice(2)
const query = (args.find((arg) => arg.startsWith('query=')) ?? '').slice(6)
const kinds = [['createRef', 'createRef'], ['search(', 'search'], ['userContentEdits', 'edits'],
  ['refPrefix', 'tags'], ['pullRequest(number', 'round']]
const kind = (kinds.find(([marker]) => query.includes(marker)) ?? [undefined, 'unknown'])[1]
appendFileSync(process.env.FAKE_GH_LOG, kind + '\\n')
const fixtures = JSON.parse(readFileSync(process.env.FAKE_GH_FIXTURES, 'utf8'))
if (!(kind in fixtures)) {
  process.stderr.write('no fixture for ' + kind + '\\n')
  process.exit(1)
}
process.stdout.write(JSON.stringify({ data: fixtures[kind] }))
`

/** Run Git in a fixture repository. */
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

/** Commit one file in the fixture repository and return the commit. */
function commit(repo, path, text) {
  mkdirSync(join(repo, path, '..'), { recursive: true })
  writeFileSync(join(repo, path), text)
  git(repo, ['add', path])
  git(repo, ['commit', '--quiet', '-m', `change ${path}`])
  return git(repo, ['rev-parse', 'HEAD'])
}

/**
 * Build a sandbox: a source repository with a base, a reviewed head and a
 * later push, its clone in the work directory, a records directory, a corpus
 * file, and the fake `gh`.
 */
function sandbox({ workflow } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dakar-rounds-cli-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  mkdirSync(source)
  git(source, ['init', '--quiet', '-b', 'main'])
  git(source, ['config', 'user.name', 'Dakar test'])
  git(source, ['config', 'user.email', 'dakar@example.invalid'])
  const base = commit(source, 'README.md', 'one\n')
  if (workflow) {
    commit(source, '.github/workflows/ci.yml', workflow)
  }
  git(source, ['switch', '--quiet', '-c', 'feature'])
  commit(source, 'src/lib.rs', 'fn main() {}\n')
  const head = commit(source, 'src/util.ts', 'export {}\n')
  const later = commit(source, 'src/more.ts', 'export {}\n')
  git(source, ['switch', '--quiet', 'main'])
  const work = join(root, 'work')
  mkdirSync(work)
  git(work, ['clone', '--quiet', '--bare', '--no-local', source, REPO.replace('/', '__')])
  const records = join(root, 'records')
  mkdirSync(records)
  const corpus = join(root, 'corpus.json')
  writeFileSync(corpus, '[]\n')
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'gh'), FAKE_GH)
  chmodSync(join(bin, 'gh'), 0o755)
  return { root, base: workflow ? git(source, ['rev-parse', 'main']) : base, head, later, work, records, corpus, bin }
}

/** Run the CLI in a sandbox with the given fixtures. */
function runCli(box, fixtures, args) {
  const fixturePath = join(box.root, 'fixtures.json')
  const log = join(box.root, 'gh.log')
  writeFileSync(fixturePath, JSON.stringify(fixtures))
  writeFileSync(log, '')
  const result = spawnSync(
    NODE_BIN,
    [CLI, ...args, '--work', box.work, '--records-dir', box.records, '--corpus', box.corpus],
    {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${box.bin}:${process.env.PATH}`, FAKE_GH_FIXTURES: fixturePath, FAKE_GH_LOG: log },
    },
  )
  return { ...result, requests: readFileSync(log, 'utf8').split('\n').filter(Boolean) }
}

/** A pre-merge table revision with one passing check. */
const TABLE = [
  '<strong>Pre-merge checks</strong>',
  '| Check name | Status | Explanation |',
  '| --- | --- | --- |',
  '| Title check | ![Passed](https://x/pre-merge-checks-passed.svg) | Fine. |',
].join('\n')

/** GraphQL fixtures for one round reviewed on `head`, later pushed to `later`. */
function roundFixtures(box, { visibility = 'PUBLIC' } = {}) {
  const finding = {
    databaseId: 31,
    url: 'https://github.com/example/widget/pull/7#discussion_r31',
    path: 'src/lib.rs',
    line: 1,
    originalLine: 1,
    startLine: JSON.parse('null'),
    originalStartLine: JSON.parse('null'),
    body: '**Minor** · **Functional Correctness** · **Quick win**\n\n**Handle the empty case.**',
    replyTo: JSON.parse('null'),
  }
  const reply = { ...finding, databaseId: 32, body: 'Thanks, resolved.', replyTo: { id: 'X' } }
  return {
    round: {
      repository: {
        visibility,
        isArchived: false,
        defaultBranchRef: { name: 'main' },
        pullRequest: {
          number: PR,
          url: 'https://github.com/example/widget/pull/7',
          title: 'Add a widget',
          baseRefName: 'main',
          comments: {
            nodes: [
              {
                id: 'IC_1',
                databaseId: 11,
                url: 'https://github.com/example/widget/pull/7#issuecomment-11',
                author: { login: 'coderabbitai' },
                body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->',
              },
            ],
          },
          commits: { nodes: [{ commit: { oid: box.head } }, { commit: { oid: box.later } }] },
          timelineItems: { nodes: [] },
          reviews: {
            nodes: [
              {
                databaseId: 21,
                url: 'https://github.com/example/widget/pull/7#pullrequestreview-21',
                state: 'COMMENTED',
                submittedAt: '2026-12-01T10:10:00Z',
                author: { login: 'coderabbitai' },
                commit: { oid: box.head },
                comments: { nodes: [finding, reply] },
              },
            ],
          },
        },
      },
    },
    edits: {
      node: {
        userContentEdits: {
          pageInfo: { hasNextPage: false, endCursor: JSON.parse('null') },
          nodes: [
            { editedAt: '2026-12-01T10:00:00Z', diff: `Reviewing files that changed between ${box.base} and ${box.head}.` },
            { editedAt: '2026-12-01T10:05:00Z', diff: TABLE },
            { editedAt: '2026-12-01T11:00:00Z', diff: `${TABLE}\n> - Latest commit, not reviewed: ${box.later}` },
            { editedAt: '2026-12-01T11:05:00Z', diff: TABLE.replace('Fine.', 'Fine at the later push.') },
          ],
        },
      },
    },
    tags: { repository: { id: 'R_1', refs: { nodes: [] } } },
    createRef: { createRef: { ref: { name: 'x' } } },
  }
}

describe('record', () => {
  test('writes the record and corpus entry for the round and excludes replies', () => {
    const box = sandbox()

    const result = runCli(box, roundFixtures(box), ['record', '--round', `${REPO}#${PR}`])

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, `recorded ${REPO}#${PR}: small, rust\n`)
    const record = JSON.parse(readFileSync(join(box.records, 'widget-pr-7.json'), 'utf8'))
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

  test('refuses a private repository and writes nothing', () => {
    const box = sandbox()

    const result = runCli(box, roundFixtures(box, { visibility: 'PRIVATE' }), ['record', '--round', `${REPO}#${PR}`])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /not a merge into the default branch of a public, active repository/u)
    assert.ok(!existsSync(join(box.records, 'widget-pr-7.json')))
    assert.equal(readFileSync(box.corpus, 'utf8'), '[]\n')
  })

  test('refuses a pull request GitHub does not return', () => {
    const box = sandbox()
    const fixtures = { ...roundFixtures(box), round: { repository: { pullRequest: JSON.parse('null') } } }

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
    assert.ok(!existsSync(join(box.records, 'widget-pr-7.json')))
  })
})

describe('tag', () => {
  /** Record the round so it can be tagged. */
  function recorded(box) {
    const result = runCli(box, roundFixtures(box), ['record', '--round', `${REPO}#${PR}`])
    assert.equal(result.status, 0, result.stderr)
  }

  test('a dry run reports the tags it would create and sends no mutation', () => {
    const box = sandbox()
    recorded(box)

    const result = runCli(box, roundFixtures(box), ['tag', '--dry-run', '--round', `${REPO}#${PR}`])

    assert.equal(result.status, 0, result.stderr)
    assert.equal(
      result.stdout,
      `${REPO} refs/tags/dakar-eval/pr-7-base: would create\n${REPO} refs/tags/dakar-eval/pr-7-head: would create\n`,
    )
    assert.deepEqual(result.requests, ['tags'])
  })

  test('creates each missing tag with one mutation', () => {
    const box = sandbox()
    recorded(box)

    const result = runCli(box, roundFixtures(box), ['tag', '--round', `${REPO}#${PR}`])

    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.requests, ['tags', 'createRef', 'createRef'])
  })

  /** Each refusal must hold with and without `--dry-run`. */
  const modes = [[[]], [['--dry-run']]]

  test.each(modes)('refuses when a workflow would run on the tag, before any GitHub request (flags %j)', (flags) => {
    const box = sandbox({ workflow: 'on: create\njobs: {}\n' })
    recorded(box)

    const result = runCli(box, roundFixtures(box), ['tag', ...flags, '--round', `${REPO}#${PR}`])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /would trigger workflows:\n\.github\/workflows\/ci\.yml: create runs on every tag creation/u)
    assert.deepEqual(result.requests, [])
  })

  test.each(modes)('refuses when an existing tag points at another commit (flags %j)', (flags) => {
    const box = sandbox()
    recorded(box)
    const fixtures = roundFixtures(box)
    fixtures.tags.repository.refs.nodes = [{ name: 'pr-7-base', target: { oid: box.later } }]

    const result = runCli(box, fixtures, ['tag', ...flags, '--round', `${REPO}#${PR}`])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, new RegExp(`pr-7-base already points at ${box.later}`, 'u'))
    assert.ok(!result.requests.includes('createRef'))
  })

  test.each(modes)('names the repository and the failed command when the workflows cannot be listed (flags %j)', (flags) => {
    const box = sandbox()
    recorded(box)
    const clone = join(box.work, REPO.replace('/', '__'))
    rmSync(clone, { recursive: true, force: true })
    mkdirSync(clone)

    const result = runCli(box, roundFixtures(box), ['tag', ...flags, '--round', `${REPO}#${PR}`])

    assert.notEqual(result.status, 0)
    assert.match(
      result.stderr,
      /^example\/widget: could not read the workflows on the default branch: git ls-tree --name-only failed \(exit 128\): fatal: not a git repository/u,
    )
    assert.deepEqual(result.requests, [])
  })

  test('a failed workflow listing throws instead of reporting no workflows', () => {
    const notARepository = mkdtempSync(join(tmpdir(), 'dakar-rounds-not-git-'))
    onTestFinished(() => rmSync(notARepository, { recursive: true, force: true }))

    assert.throws(() => triggeringWorkflows(notARepository, 'dakar-eval/pr-7-head'), /git ls-tree --name-only failed/u)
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
      search: { pageInfo: { hasNextPage: false, endCursor: JSON.parse('null') }, nodes: [result(7, 'PUBLIC'), result(8, 'PRIVATE')] },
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
