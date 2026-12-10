/**
 * Harvest CodeRabbit review rounds into Dakar's evaluation corpus.
 *
 * Commands:
 *
 * - `candidates --search <query> [--out <file>]` lists merged pull requests
 *   matching a GitHub search whose first CodeRabbit review recorded a commit.
 * - `record --round <owner/repo#pr> … [--work <dir>]` reconstructs each round,
 *   verifies its commits in a blobless clone, writes its record to
 *   `evals/coderabbit-rounds/`, and adds it to `scripts/live-corpus.json`.
 * - `tag --round <owner/repo#pr> … [--work <dir>] [--dry-run]` creates the
 *   `dakar-eval` tags for recorded rounds, after checking that no workflow in
 *   the repository runs on such a tag.
 * - `table` rewrites the round table in `evals/coderabbit-rounds/README.md`.
 *
 * GitHub access goes through `gh api graphql` with the caller's normal
 * authentication; Git access uses `git` on `PATH`. The parsing rules live in
 * `scripts/coderabbit-rounds.mjs`.
 *
 * @module
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import nodePath from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { load as loadYaml } from 'js-yaml'

import {
  buildRoundRecord,
  corpusEntryFor,
  parseFindingHeader,
  renderRoundsTable,
  roundRevision,
  roundTags,
  tagTriggerReasons,
} from './coderabbit-rounds.mjs'

const ROOT = nodePath.dirname(nodePath.dirname(fileURLToPath(import.meta.url)))
const RECORDS_DIR = nodePath.join(ROOT, 'evals', 'coderabbit-rounds')
const CORPUS_PATH = nodePath.join(ROOT, 'scripts', 'live-corpus.json')
const README_PATH = nodePath.join(RECORDS_DIR, 'README.md')
const TABLE_START = '<!-- rounds-table:start -->'
const TABLE_END = '<!-- rounds-table:end -->'
const BOT = 'coderabbitai'

/**
 * Run one GraphQL request through `gh`.
 *
 * @param {string} query - the GraphQL document.
 * @param {Record<string, string | number>} [variables] - query variables.
 * @returns {object} the response's `data`.
 */
export function graphql(query, variables = {}) {
  const args = ['api', 'graphql', '-f', `query=${query}`]
  for (const [name, value] of Object.entries(variables)) {
    args.push(Number.isInteger(value) ? '-F' : '-f', `${name}=${value}`)
  }
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  const payload = result.stdout ? JSON.parse(result.stdout) : {}
  if (result.status !== 0 || payload.errors) {
    throw new Error(`gh api graphql failed: ${JSON.stringify(payload.errors) || result.stderr.trim()}`)
  }
  return payload.data
}

/**
 * Run `git` and return its standard output.
 *
 * @param {string} cwd - the repository directory.
 * @param {string[]} args - Git arguments.
 * @returns {string} trimmed standard output.
 */
function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`)
  }
  return result.stdout.trim()
}

/**
 * Report whether a commit object is present in a repository.
 *
 * @param {string} cwd - the repository directory.
 * @param {string} sha - the commit identifier.
 * @returns {boolean} whether the commit exists locally.
 */
function hasCommit(cwd, sha) {
  return spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd }).status === 0
}

const SEARCH_QUERY = `
query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number url title mergedAt changedFiles baseRefName
        repository { nameWithOwner isArchived visibility defaultBranchRef { name } }
        reviews(first: 30) {
          nodes { databaseId author { login } state submittedAt url commit { oid } comments { totalCount } }
        }
      }
    }
  }
}`

/**
 * Pick CodeRabbit's first review that recorded a commit.
 *
 * @param {object[]} reviews - a pull request's review nodes.
 * @returns {object | undefined} the earliest CodeRabbit review with a commit.
 */
function firstCodeRabbitReview(reviews) {
  return reviews
    .filter((review) => review.author?.login === BOT && review.commit)
    .toSorted((left, right) => left.submittedAt.localeCompare(right.submittedAt))[0]
}

/**
 * Report whether a pull request merged into the default branch of an active
 * public repository.
 *
 * @param {object} pullRequest - a search result node.
 * @returns {boolean} whether its target qualifies for the public corpus.
 */
function isEligibleTarget(pullRequest) {
  const repository = pullRequest.repository
  const active = repository?.visibility === 'PUBLIC' && !repository.isArchived
  return active && pullRequest.baseRefName === repository.defaultBranchRef?.name
}

/**
 * Turn one search result into a candidate round, if it qualifies.
 *
 * @param {object} pullRequest - a search result node.
 * @returns {object | undefined} the candidate, or `undefined` for pull
 *   requests that are archived, private, not merged into the default branch,
 *   or never reviewed on a recorded commit.
 */
function candidateFrom(pullRequest) {
  const review = firstCodeRabbitReview(pullRequest.reviews?.nodes ?? [])
  if (!review || !isEligibleTarget(pullRequest)) {
    return
  }
  const repository = pullRequest.repository
  return {
    round: `${repository.nameWithOwner}#${pullRequest.number}`,
    title: pullRequest.title,
    mergedAt: pullRequest.mergedAt,
    changedFiles: pullRequest.changedFiles,
    reviewCommit: review.commit.oid,
    inlineComments: review.comments.totalCount,
  }
}

/**
 * List candidate rounds for a GitHub pull-request search.
 *
 * @param {string} search - a GitHub search query, for example
 *   `org:leynos is:pr is:merged merged:2026-11-01..2026-11-30`.
 * @returns {object[]} the qualifying candidates.
 */
export function findCandidates(search) {
  const candidates = []
  let after
  do {
    const data = graphql(SEARCH_QUERY, after ? { q: search, after } : { q: search }).search
    candidates.push(...data.nodes.filter(Boolean).map((node) => candidateFrom(node)).filter(Boolean))
    after = data.pageInfo.hasNextPage ? data.pageInfo.endCursor : undefined
  } while (after)
  return candidates
}

const ROUND_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    visibility
    pullRequest(number: $number) {
      number url title baseRefName
      repository { defaultBranchRef { name } }
      comments(first: 50) { nodes { id databaseId url author { login } body } }
      commits(last: 250) { nodes { commit { oid } } }
      timelineItems(first: 100, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
        nodes { ... on HeadRefForcePushedEvent { createdAt afterCommit { oid } } }
      }
      reviews(first: 30) {
        nodes {
          databaseId url state submittedAt author { login } commit { oid }
          comments(first: 100) {
            nodes { databaseId url path line originalLine startLine originalStartLine body replyTo { id } }
          }
        }
      }
    }
  }
}`

const EDITS_QUERY = `
query($id: ID!, $after: String) {
  node(id: $id) {
    ... on IssueComment {
      userContentEdits(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { editedAt diff }
      }
    }
  }
}`

/**
 * @typedef {object} RoundReference A parsed `owner/repo#number` reference.
 * @property {string} repo `owner/name`.
 * @property {string} owner The repository owner.
 * @property {string} name The repository name.
 * @property {number} pr The pull request number.
 */

/**
 * Parse an `owner/repo#number` round reference.
 *
 * @param {string} reference - the round reference.
 * @returns {RoundReference} its parts.
 */
export function parseRoundReference(reference) {
  const match = /^([\w.-]+)\/([\w.-]+)#(\d+)$/u.exec(reference)
  if (!match) {
    throw new TypeError(`expected owner/repo#number, got ${reference}`)
  }
  return { repo: `${match[1]}/${match[2]}`, owner: match[1], name: match[2], pr: Number(match[3]) }
}

/**
 * Read every revision of CodeRabbit's summary comment.
 *
 * @param {string} commentNodeId - the summary comment's GraphQL node identifier.
 * @returns {import('./coderabbit-rounds.mjs').SummaryRevision[]} the revisions.
 */
function summaryRevisions(commentNodeId) {
  const revisions = []
  let after
  do {
    const data = graphql(EDITS_QUERY, after ? { id: commentNodeId, after } : { id: commentNodeId })
    const edits = data.node.userContentEdits
    revisions.push(...edits.nodes.map((node) => ({ editedAt: node.editedAt, body: node.diff ?? '' })))
    after = edits.pageInfo.hasNextPage ? edits.pageInfo.endCursor : undefined
  } while (after)
  return revisions
}

/**
 * Describe one inline finding for a record.
 *
 * @param {object} comment - a review comment node.
 * @returns {object} the finding's location and header.
 */
function findingFrom(comment) {
  return {
    id: comment.databaseId,
    url: comment.url,
    path: comment.path,
    startLine: comment.startLine ?? comment.originalStartLine,
    line: comment.line ?? comment.originalLine,
    ...parseFindingHeader(comment.body),
  }
}

/**
 * Find CodeRabbit's summary comment on a pull request.
 *
 * @param {object} pullRequest - the pull request node.
 * @returns {object | undefined} the summary comment node.
 */
function summaryCommentOf(pullRequest) {
  return pullRequest.comments.nodes.find(
    (node) => node.author?.login === BOT && node.body.includes('summarize by coderabbit'),
  )
}

/**
 * List commits that may have been pushed after a round's head.
 *
 * These are the pull request's current commits and the heads of force pushes
 * made after the review. Commits that are ancestors of the head are removed
 * later, against a clone.
 *
 * @param {object} pullRequest - the pull request node.
 * @param {object} review - CodeRabbit's first review node.
 * @returns {string[]} candidate commit identifiers, without the head.
 */
function pushedCommits(pullRequest, review) {
  const current = pullRequest.commits.nodes.map((node) => node.commit.oid)
  const forced = pullRequest.timelineItems.nodes
    .filter((event) => event.afterCommit && event.createdAt > review.submittedAt)
    .map((event) => event.afterCommit.oid)
  return [...new Set([...current, ...forced])].filter((oid) => oid !== review.commit.oid)
}

/**
 * Fetch what GitHub records about one round.
 *
 * @param {RoundReference} round - the round.
 * @returns {object} the pull request, review, findings, summary comment, its
 *   revisions, and the commits that may post-date the round's head.
 */
export function fetchRound(round) {
  const data = graphql(ROUND_QUERY, { owner: round.owner, name: round.name, number: round.pr }).repository
  if (data.visibility !== 'PUBLIC') {
    throw new Error(`${round.repo} is not public; its review text cannot enter this public corpus`)
  }
  const pullRequest = data.pullRequest
  const reviewNode = firstCodeRabbitReview(pullRequest.reviews.nodes)
  const summary = summaryCommentOf(pullRequest)
  if (!reviewNode || !summary) {
    throw new Error(`${round.repo}#${round.pr} has no CodeRabbit review on a commit, or no summary comment`)
  }
  return {
    pullRequest: { repo: round.repo, pr: round.pr, url: pullRequest.url, title: pullRequest.title },
    review: {
      id: reviewNode.databaseId,
      url: reviewNode.url,
      state: reviewNode.state,
      submittedAt: reviewNode.submittedAt,
      commit: reviewNode.commit.oid,
    },
    findings: reviewNode.comments.nodes.filter((comment) => !comment.replyTo).map((comment) => findingFrom(comment)),
    summaryComment: { id: summary.databaseId, url: summary.url },
    revisions: summaryRevisions(summary.id),
    pushedCommits: pushedCommits(pullRequest, reviewNode),
  }
}

/**
 * Keep the commits that are not the head's ancestors.
 *
 * A commit absent from the clone cannot be an ancestor of a head the clone
 * holds, so it is kept.
 *
 * @param {string} cloneDir - a clone holding the head.
 * @param {string} head - the round's head.
 * @param {string[]} commits - candidate commits.
 * @returns {string[]} the commits pushed after the head.
 */
export function laterThan(cloneDir, head, commits) {
  if (!hasCommit(cloneDir, head)) {
    spawnSync('git', ['fetch', '--quiet', 'origin', head], { cwd: cloneDir })
  }
  if (!hasCommit(cloneDir, head)) {
    throw new Error(`commit ${head} is not available from the repository`)
  }
  return commits.filter(
    (oid) => spawnSync('git', ['merge-base', '--is-ancestor', oid, head], { cwd: cloneDir }).status !== 0,
  )
}

/**
 * Create, or reuse, a blobless bare clone of a repository.
 *
 * @param {string} repo - `owner/name`.
 * @param {string} workDir - the directory holding clones.
 * @returns {string} the clone's path.
 */
export function ensureClone(repo, workDir) {
  const cloneDir = nodePath.join(workDir, repo.replace('/', '__'))
  if (!existsSync(cloneDir)) {
    mkdirSync(workDir, { recursive: true })
    git(workDir, ['clone', '--quiet', '--bare', '--filter=blob:none', `https://github.com/${repo}.git`, cloneDir])
  }
  return cloneDir
}

/**
 * Verify a round's commits and describe the reviewed diff.
 *
 * The base is the merge base of the head and the commit CodeRabbit recorded:
 * when the target branch had moved, CodeRabbit records its tip, while a
 * three-dot diff reviews from the merge base.
 *
 * @param {string} cloneDir - a clone containing, or able to fetch, both commits.
 * @param {string} recordedBase - the base CodeRabbit recorded.
 * @param {string} head - the reviewed head.
 * @returns {import('./coderabbit-rounds.mjs').RoundDiff} the diff.
 */
export function describeDiff(cloneDir, recordedBase, head) {
  if (!hasCommit(cloneDir, head) || !hasCommit(cloneDir, recordedBase)) {
    spawnSync('git', ['fetch', '--quiet', 'origin', head, recordedBase], { cwd: cloneDir })
  }
  for (const sha of [head, recordedBase]) {
    if (!hasCommit(cloneDir, sha)) {
      throw new Error(`commit ${sha} is not available from the repository`)
    }
  }
  const base = git(cloneDir, ['merge-base', recordedBase, head])
  const paths = git(cloneDir, ['diff', '--name-only', base, head]).split('\n').filter(Boolean)
  const shortstat = git(cloneDir, ['diff', '--shortstat', base, head])
  return { base, paths, shortstat }
}

/**
 * Serialize JSON the way the committed corpus files are formatted.
 *
 * @param {unknown} value - the value to write.
 * @returns {string} two-space indented JSON with a final newline.
 */
function jsonText(value) {
  return `${JSON.stringify(value, undefined, 2)}\n`
}

/**
 * Name the record file for a round.
 *
 * @param {RoundReference} round - the round.
 * @returns {string} the record's path.
 */
function recordPath(round) {
  return nodePath.join(RECORDS_DIR, `${round.repo.split('/')[1]}-pr-${round.pr}.json`)
}

/**
 * Add or replace a round's entry in `scripts/live-corpus.json`.
 *
 * @param {object} record - the round record.
 */
function updateCorpus(record) {
  const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8'))
  const entry = corpusEntryFor(record)
  const index = corpus.findIndex((existing) => existing.repo === entry.repo && existing.pr === entry.pr)
  if (index === -1) {
    corpus.push(entry)
  } else if (corpus[index].tier.startsWith('cr-round-')) {
    corpus[index] = entry
  } else {
    throw new Error(`${entry.repo}#${entry.pr} is already pinned under tier ${corpus[index].tier}`)
  }
  writeFileSync(CORPUS_PATH, jsonText(corpus))
}

/**
 * Record one round: fetch it, verify its diff, and write its files.
 *
 * @param {string} reference - `owner/repo#number`.
 * @param {string} workDir - the directory holding clones.
 * @returns {object} the written record.
 */
function recordRound(reference, workDir) {
  const round = parseRoundReference(reference)
  const fetched = fetchRound(round)
  const head = fetched.review.commit
  const cloneDir = ensureClone(round.repo, workDir)
  const position = roundRevision(fetched.revisions, head, laterThan(cloneDir, head, fetched.pushedCommits))
  if (!position.revision) {
    throw new Error(`${reference}: no pre-merge table found for the round on ${head}`)
  }
  const diff = describeDiff(cloneDir, position.recordedBase, head)
  const record = buildRoundRecord({ ...fetched, position, diff })
  mkdirSync(RECORDS_DIR, { recursive: true })
  writeFileSync(recordPath(round), jsonText(record))
  updateCorpus(record)
  return record
}

/**
 * Find workflows on the default branch that a tag would trigger.
 *
 * @param {string} cloneDir - a bare clone of the repository.
 * @param {string} tag - the tag name, without `refs/tags/`.
 * @returns {string[]} one line per triggering workflow and reason.
 */
export function triggeringWorkflows(cloneDir, tag) {
  const listing = spawnSync('git', ['ls-tree', '--name-only', 'HEAD', '.github/workflows/'], {
    cwd: cloneDir,
    encoding: 'utf8',
  }).stdout
  const files = listing.split('\n').filter((file) => /\.ya?ml$/u.test(file))
  return files.flatMap((file) => {
    const workflow = loadYaml(git(cloneDir, ['show', `HEAD:${file}`])) ?? {}
    return tagTriggerReasons(workflow, tag).map((reason) => `${file}: ${reason}`)
  })
}

/**
 * Read the `dakar-eval` tags a repository already has.
 *
 * @param {RoundReference} round - any round in the repository.
 * @returns {{ id: string, tags: Map<string, string> }} the repository's node
 *   identifier and existing tags by full ref name.
 */
function existingTags(round) {
  const data = graphql(
    `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
       id refs(refPrefix: "refs/tags/dakar-eval/", first: 100) { nodes { name target { oid } } } } }`,
    { owner: round.owner, name: round.name },
  ).repository
  const tags = new Map(data.refs.nodes.map((node) => [`refs/tags/dakar-eval/${node.name}`, node.target.oid]))
  return { id: data.id, tags }
}

/**
 * Create a round's missing tags, refusing on conflicts or triggered workflows.
 *
 * @param {string} reference - `owner/repo#number`.
 * @param {string} workDir - the directory holding clones.
 * @param {boolean} dryRun - when true, report without creating tags.
 * @returns {string[]} one line per tag describing what happened.
 */
function tagRound(reference, workDir, dryRun) {
  const round = parseRoundReference(reference)
  const record = JSON.parse(readFileSync(recordPath(round), 'utf8'))
  const names = roundTags(round.pr)
  const blockers = triggeringWorkflows(ensureClone(round.repo, workDir), names.head.slice('refs/tags/'.length))
  if (blockers.length > 0) {
    throw new Error(`${reference}: a dakar-eval tag would trigger workflows:\n${blockers.join('\n')}`)
  }
  const { id, tags } = existingTags(round)
  return [
    [names.base, record.round.base],
    [names.head, record.round.head],
  ].map(([name, oid]) => {
    if (tags.has(name)) {
      if (tags.get(name) !== oid) {
        throw new Error(`${reference}: ${name} already points at ${tags.get(name)}, not ${oid}`)
      }
      return `${round.repo} ${name}: exists`
    }
    if (!dryRun) {
      graphql(
        'mutation($repo: ID!, $name: String!, $oid: GitObjectID!) { createRef(input: {repositoryId: $repo, name: $name, oid: $oid}) { ref { name } } }',
        { repo: id, name, oid },
      )
    }
    return `${round.repo} ${name}: ${dryRun ? 'would create' : 'created'}`
  })
}

/**
 * Rewrite the round table between its markers in the README.
 *
 * @param {string} readme - the README text.
 * @param {object[]} records - every round record.
 * @returns {string} the README with a regenerated table.
 */
export function withRoundsTable(readme, records) {
  const start = readme.indexOf(TABLE_START)
  const end = readme.indexOf(TABLE_END)
  if (start === -1 || end < start) {
    throw new Error(`README must contain ${TABLE_START} and ${TABLE_END}`)
  }
  const table = renderRoundsTable(records)
  return `${readme.slice(0, start + TABLE_START.length)}\n\n${table}\n${readme.slice(end)}`
}

/**
 * Load every committed round record.
 *
 * @returns {object[]} the records.
 */
function loadRecords() {
  return readdirSync(RECORDS_DIR)
    .filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(readFileSync(nodePath.join(RECORDS_DIR, file), 'utf8')))
}

const OPTIONS = {
  search: { type: 'string' },
  out: { type: 'string' },
  round: { type: 'string', multiple: true },
  work: { type: 'string' },
  'dry-run': { type: 'boolean' },
}

/**
 * Each command, keyed by name, given the parsed options and the clone directory.
 */
const COMMANDS = new Map([
  [
    'candidates',
    (values) => {
      const text = jsonText(findCandidates(values.search ?? ''))
      if (values.out) {
        writeFileSync(values.out, text)
      } else {
        process.stdout.write(text)
      }
    },
  ],
  [
    'record',
    (values, workDir) => {
      for (const reference of values.round ?? []) {
        const record = recordRound(reference, workDir)
        process.stderr.write(`recorded ${reference}: ${record.round.sizeTier}, ${record.round.toolchain}\n`)
      }
    },
  ],
  [
    'tag',
    (values, workDir) => {
      for (const reference of values.round ?? []) {
        process.stdout.write(`${tagRound(reference, workDir, values['dry-run'] === true).join('\n')}\n`)
      }
    },
  ],
  [
    'table',
    () => {
      const readme = readFileSync(README_PATH, 'utf8')
      writeFileSync(README_PATH, withRoundsTable(readme, loadRecords()))
    },
  ],
])

/**
 * Run one command.
 *
 * @param {string[]} argv - command-line arguments after the script path.
 */
function main(argv) {
  const { positionals, values } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true })
  const [command] = positionals
  const run = COMMANDS.get(command)
  if (!run) {
    throw new TypeError(`unknown command ${command ?? '(none)'}; expected ${[...COMMANDS.keys()].join(', ')}`)
  }
  const defaultWorkDir = nodePath.join(tmpdir(), 'dakar-coderabbit-rounds')
  run(values, nodePath.resolve(values.work ?? defaultWorkDir))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === nodePath.resolve(process.argv[1])) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  }
}
