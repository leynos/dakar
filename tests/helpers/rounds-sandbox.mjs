/**
 * Build the sandbox the round harvester's command tests run in.
 *
 * A sandbox holds a local Git repository standing in for the source
 * repository, its blobless-style clone in the work directory, a records
 * directory, a corpus file, and a fake `gh` early on `PATH`. The fake answers
 * GraphQL requests from fixture data (a fixture given as an array answers
 * successive requests of its kind in turn, which is how pagination is
 * exercised) and logs every request, with the variables of each mutation and
 * tag query, so
 * tests can prove what was read and written. Nothing here contacts GitHub, and
 * every Git process goes through the harvester's own sanitized helper.
 *
 * @module
 */

import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { onTestFinished } from 'bun:test'

import { git } from '../../scripts/git-process.mjs'
import { NODE_BIN } from './node-runtime.mjs'

export { git }

/** The command module under test. */
export const CLI = fileURLToPath(new URL('../../scripts/coderabbit-rounds-cli.mjs', import.meta.url))
/** The repository every sandbox round belongs to. */
export const REPO = 'example/widget'
/** The pull request number every sandbox round uses. */
export const PR = 7

/** JSON `null`, for fixture fields GitHub reports as absent. */
export const JSON_NULL = JSON.parse('null')

/** A fake `gh` that answers `api graphql` from a fixture file and logs requests. */
const FAKE_GH = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs')
const args = process.argv.slice(2)
const query = (args.find((arg) => arg.startsWith('query=')) ?? '').slice(6)
const kinds = [['createRef', 'createRef'], ['search(', 'search'], ['userContentEdits', 'edits'],
  ['refPrefix', 'tags'], ['PullRequestReview', 'comments'], ['pullRequest(number', 'round']]
const kind = (kinds.find(([marker]) => query.includes(marker)) ?? [undefined, 'unknown'])[1]
const variables = {}
args.forEach((arg, index) => {
  if ((arg === '-f' || arg === '-F') && !args[index + 1].startsWith('query=')) {
    const [name, ...value] = args[index + 1].split('=')
    variables[name] = value.join('=')
  }
})
const log = readFileSync(process.env.FAKE_GH_LOG, 'utf8').split('\\n').filter(Boolean)
const seen = log.filter((line) => (line.startsWith('{') ? JSON.parse(line).kind : line) === kind).length
appendFileSync(process.env.FAKE_GH_LOG, (kind === 'createRef' || kind === 'tags' ? JSON.stringify({ kind, ...variables }) : kind) + '\\n')
const fixtures = JSON.parse(readFileSync(process.env.FAKE_GH_FIXTURES, 'utf8'))
const fixture = Array.isArray(fixtures[kind]) ? fixtures[kind][seen] : fixtures[kind]
if (fixture === undefined) {
  process.stderr.write('no fixture for ' + kind + ' request ' + seen + '\\n')
  process.exit(1)
}
process.stdout.write(JSON.stringify({ data: fixture }))
`

/** Commit one file in a fixture repository and return the commit. */
export function commit(repo, path, text) {
  mkdirSync(join(repo, path, '..'), { recursive: true })
  writeFileSync(join(repo, path), text)
  git(repo, ['add', path])
  git(repo, ['commit', '--quiet', '-m', `change ${path}`])
  return git(repo, ['rev-parse', 'HEAD'])
}

/**
 * Build a sandbox: a source repository with a base, a reviewed head, and two
 * later pushes (`mid`, then `later`), its clone in the work directory, a
 * records directory, a corpus file, and the fake `gh`.
 *
 * @param {object} [options] - what the source repository holds.
 * @param {string} [options.workflow] - a workflow committed before the branch point.
 * @param {string} [options.headWorkflow] - a workflow committed on the branch
 *   before the head, so it is absent from the default branch.
 */
export function sandbox({ workflow, headWorkflow } = {}) {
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
  if (headWorkflow) {
    commit(source, '.github/workflows/ci.yml', headWorkflow)
  }
  commit(source, 'src/lib.rs', 'fn main() {}\n')
  const head = commit(source, 'src/util.ts', 'export {}\n')
  const mid = commit(source, 'src/mid.ts', 'export {}\n')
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
  const baseCommit = workflow ? git(source, ['rev-parse', 'main']) : base
  return { root, source, clone: join(work, REPO.replace('/', '__')), base: baseCommit, head, mid, later, work, records, corpus, bin }
}

/**
 * Run the CLI in a sandbox with the given fixtures.
 *
 * @param {object} box - the sandbox.
 * @param {object} fixtures - fake `gh` answers by request kind.
 * @param {string[]} args - CLI arguments.
 * @param {Record<string, string>} [environment] - extra environment variables.
 * @returns {object} the process result, the request kinds in order, the
 *   variables of each `createRef` mutation, and those of each tag query.
 */
export function runCli(box, fixtures, args, environment = {}) {
  const fixturePath = join(box.root, 'fixtures.json')
  const log = join(box.root, 'gh.log')
  writeFileSync(fixturePath, JSON.stringify(fixtures))
  writeFileSync(log, '')
  const result = spawnSync(
    NODE_BIN,
    [CLI, ...args, '--work', box.work, '--records-dir', box.records, '--corpus', box.corpus],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...environment,
        PATH: `${box.bin}:${process.env.PATH}`,
        FAKE_GH_FIXTURES: fixturePath,
        FAKE_GH_LOG: log,
      },
    },
  )
  const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean)
  const entries = lines.map((line) => (line.startsWith('{') ? JSON.parse(line) : { kind: line }))
  return {
    ...result,
    requests: entries.map(({ kind }) => kind),
    mutations: entries.filter(({ kind }) => kind === 'createRef').map(({ kind: _kind, ...variables }) => variables),
    tagQueries: entries.filter(({ kind }) => kind === 'tags').map(({ kind: _kind, ...variables }) => variables),
  }
}

/** A pre-merge table revision with one passing check. */
export const TABLE = [
  '<strong>Pre-merge checks</strong>',
  '| Check name | Status | Explanation |',
  '| --- | --- | --- |',
  '| Title check | ![Passed](https://x/pre-merge-checks-passed.svg) | Fine. |',
].join('\n')

/** One top-level finding comment as GitHub returns it. */
export function findingNode(databaseId, body = '**Minor** · **Functional Correctness** · **Quick win**\n\n**Handle the empty case.**') {
  return {
    databaseId,
    url: `https://github.com/example/widget/pull/7#discussion_r${databaseId}`,
    path: 'src/lib.rs',
    line: 1,
    originalLine: 1,
    startLine: JSON_NULL,
    originalStartLine: JSON_NULL,
    body,
    replyTo: JSON_NULL,
  }
}

/**
 * GraphQL fixtures for one round reviewed on `head`, later pushed to `later`.
 *
 * @param {object} box - the sandbox.
 * @param {object} [options] - variations on the round.
 * @param {string} [options.visibility] - the repository's visibility.
 * @param {string | null} [options.mergedAt] - when the pull request merged.
 */
export function roundFixtures(box, { visibility = 'PUBLIC', mergedAt = '2026-12-02T09:00:00Z' } = {}) {
  const reply = { ...findingNode(32, 'Thanks, resolved.'), replyTo: { id: 'X' } }
  const page = (nodes) => ({ node: { comments: { pageInfo: { hasNextPage: false, endCursor: JSON_NULL }, nodes } } })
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
          mergedAt,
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
                id: 'PRR_21',
                databaseId: 21,
                url: 'https://github.com/example/widget/pull/7#pullrequestreview-21',
                state: 'COMMENTED',
                submittedAt: '2026-12-01T10:10:00Z',
                author: { login: 'coderabbitai' },
                commit: { oid: box.head },
              },
            ],
          },
        },
      },
    },
    comments: page([findingNode(31), reply]),
    edits: {
      node: {
        userContentEdits: {
          pageInfo: { hasNextPage: false, endCursor: JSON_NULL },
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
