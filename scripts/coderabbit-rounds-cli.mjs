/**
 * Harvest CodeRabbit review rounds into Dakar's evaluation corpus.
 *
 * Commands:
 *
 * - `candidates --search <query> [--out <file>]` lists merged pull requests
 *   matching a GitHub search whose first CodeRabbit review recorded a commit.
 * - `record --round <owner/repo#pr> …` reconstructs each round, verifies its
 *   commits in a blobless clone, writes its record, and pins it in the live
 *   corpus.
 * - `tag --round <owner/repo#pr> … [--dry-run]` creates the `dakar-eval` tags
 *   for recorded rounds, after checking that no workflow in the repository
 *   runs on such a tag.
 * - `table` rewrites the round table in the records directory's `README.md`.
 *
 * `--work` names the directory holding clones; `--records-dir` and `--corpus`
 * override `evals/coderabbit-rounds/` and `scripts/live-corpus.json`.
 *
 * This module is the adapter: it talks to GitHub through `gh api graphql`
 * with the caller's normal authentication, and to Git through `git` on
 * `PATH`, then translates what they return into plain values. Every rule about
 * which rounds qualify and what a record holds lives in
 * `scripts/coderabbit-rounds.mjs`. A failed `gh` or `git` command always
 * throws, naming the command, so no safeguard can pass on missing evidence.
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
  firstReviewBy,
  isCorpusEligible,
  pinCorpusEntry,
  planTags,
  renderRoundsTable,
  roundFindings,
  roundRevision,
  roundTags,
  tagTriggerReasons,
} from './coderabbit-rounds.mjs'

const ROOT = nodePath.dirname(nodePath.dirname(fileURLToPath(import.meta.url)))
const TABLE_START = '<!-- rounds-table:start -->'
const TABLE_END = '<!-- rounds-table:end -->'
const BOT = 'coderabbitai'

/** JSON `null`, for absent values the selection rules read. */
const JSON_NULL = JSON.parse('null')

/**
 * @typedef {object} CorpusPaths Where the harvester reads and writes.
 * @property {string} recordsDir The directory holding round records and the README.
 * @property {string} corpus The live corpus file.
 */

/**
 * The committed corpus locations, used unless options override them.
 *
 * @type {Readonly<CorpusPaths>}
 */
export const DEFAULT_PATHS = Object.freeze({
  recordsDir: nodePath.join(ROOT, 'evals', 'coderabbit-rounds'),
  corpus: nodePath.join(ROOT, 'scripts', 'live-corpus.json'),
})

/**
 * Run a command and return its standard output, throwing when it fails.
 *
 * @param {string} command - the executable.
 * @param {string[]} args - its arguments.
 * @param {string} [cwd] - the working directory.
 * @returns {string} standard output.
 */
function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (result.error) {
    throw new Error(`${command} ${args[0]} could not start: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${args.slice(0, 2).join(' ')} failed (exit ${result.status}): ${result.stderr.trim()}`)
  }
  return result.stdout
}

/**
 * Send one GraphQL document through `gh`.
 *
 * @param {string} document - the query or mutation.
 * @param {Record<string, string | number>} variables - its variables.
 * @returns {object} the response's `data`.
 */
function sendGraphql(document, variables) {
  const args = ['api', 'graphql', '-f', `query=${document}`]
  for (const [name, value] of Object.entries(variables)) {
    args.push(Number.isInteger(value) ? '-F' : '-f', `${name}=${value}`)
  }
  const payload = JSON.parse(run('gh', args))
  if (payload.errors) {
    throw new Error(`gh api graphql returned errors: ${JSON.stringify(payload.errors)}`)
  }
  return payload.data
}

/**
 * Read from GitHub's GraphQL API. Never changes anything on GitHub.
 *
 * @param {string} query - a GraphQL query document.
 * @param {Record<string, string | number>} [variables] - query variables.
 * @returns {object} the response's `data`.
 */
export function graphqlQuery(query, variables = {}) {
  if (/^\s*mutation\b/u.test(query)) {
    throw new TypeError('graphqlQuery only reads; send mutations with graphqlMutation')
  }
  return sendGraphql(query, variables)
}

/**
 * Change state on GitHub through a GraphQL mutation.
 *
 * @param {string} mutation - a GraphQL mutation document.
 * @param {Record<string, string | number>} variables - mutation variables.
 * @returns {object} the response's `data`.
 */
function graphqlMutation(mutation, variables) {
  return sendGraphql(mutation, variables)
}

/**
 * Run `git` and return its trimmed standard output.
 *
 * @param {string} cwd - the repository directory.
 * @param {string[]} args - Git arguments.
 * @returns {string} trimmed standard output.
 */
function git(cwd, args) {
  return run('git', args, cwd).trim()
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

/**
 * Make sure a clone holds the given commits, fetching any that are missing.
 *
 * @param {string} cloneDir - the clone.
 * @param {string[]} commits - full commit identifiers.
 * @throws {Error} when the fetch fails or a commit is still missing.
 */
function ensureCommits(cloneDir, commits) {
  const missing = commits.filter((sha) => !hasCommit(cloneDir, sha))
  if (missing.length === 0) {
    return
  }
  git(cloneDir, ['fetch', '--quiet', 'origin', ...missing])
  const absent = missing.filter((sha) => !hasCommit(cloneDir, sha))
  if (absent.length > 0) {
    throw new Error(`commits not available from the repository after fetching: ${absent.join(', ')}`)
  }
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
 * Translate a GraphQL review node into the summary the selection rules read.
 *
 * @param {object} node - a review node.
 * @returns {object} the node, with `login` and `commit` as plain values.
 */
function reviewSummary(node) {
  return { ...node, login: node.author?.login ?? JSON_NULL, commit: node.commit?.oid ?? JSON_NULL }
}

/**
 * Translate a pull request node into the target the eligibility rule reads.
 *
 * @param {object} pullRequest - a pull request node with its repository.
 * @param {object} repository - the repository node.
 * @returns {import('./coderabbit-rounds.mjs').RepositoryTarget} the target.
 */
function targetOf(pullRequest, repository) {
  return {
    visibility: repository.visibility,
    isArchived: repository.isArchived,
    baseRef: pullRequest.baseRefName,
    defaultBranch: repository.defaultBranchRef?.name ?? JSON_NULL,
  }
}

/**
 * Turn one search result into a candidate round, if it qualifies.
 *
 * @param {object} pullRequest - a search result node.
 * @returns {object | undefined} the candidate, or `undefined` when the rules
 *   in `isCorpusEligible` or `firstReviewBy` reject it.
 */
function candidateFrom(pullRequest) {
  const repository = pullRequest.repository
  if (!repository || !isCorpusEligible(targetOf(pullRequest, repository))) {
    return
  }
  const review = firstReviewBy((pullRequest.reviews?.nodes ?? []).map((node) => reviewSummary(node)), BOT)
  if (!review) {
    return
  }
  return {
    round: `${repository.nameWithOwner}#${pullRequest.number}`,
    title: pullRequest.title,
    mergedAt: pullRequest.mergedAt,
    changedFiles: pullRequest.changedFiles,
    reviewCommit: review.commit,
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
    const data = graphqlQuery(SEARCH_QUERY, after ? { q: search, after } : { q: search }).search
    candidates.push(...data.nodes.filter(Boolean).map((node) => candidateFrom(node)).filter(Boolean))
    after = data.pageInfo.hasNextPage ? data.pageInfo.endCursor : undefined
  } while (after)
  return candidates
}

const ROUND_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    visibility isArchived defaultBranchRef { name }
    pullRequest(number: $number) {
      number url title baseRefName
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
    const data = graphqlQuery(EDITS_QUERY, after ? { id: commentNodeId, after } : { id: commentNodeId })
    const edits = data.node.userContentEdits
    revisions.push(...edits.nodes.map((node) => ({ editedAt: node.editedAt, body: node.diff ?? '' })))
    after = edits.pageInfo.hasNextPage ? edits.pageInfo.endCursor : undefined
  } while (after)
  return revisions
}

/**
 * Translate a review comment node into the comment the finding rule reads.
 *
 * @param {object} node - a review comment node.
 * @returns {import('./coderabbit-rounds.mjs').ReviewComment} the comment.
 */
function reviewComment(node) {
  return {
    id: node.databaseId,
    url: node.url,
    path: node.path,
    startLine: node.startLine ?? node.originalStartLine,
    line: node.line ?? node.originalLine,
    body: node.body,
    isReply: Boolean(node.replyTo),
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
 * @param {object} review - CodeRabbit's first review, as a summary.
 * @returns {string[]} candidate commit identifiers, without the head.
 */
function pushedCommits(pullRequest, review) {
  const current = pullRequest.commits.nodes.map((node) => node.commit.oid)
  const forced = pullRequest.timelineItems.nodes
    .filter((event) => event.afterCommit && event.createdAt > review.submittedAt)
    .map((event) => event.afterCommit.oid)
  return [...new Set([...current, ...forced])].filter((oid) => oid !== review.commit)
}

/**
 * Fetch what GitHub records about one round.
 *
 * @param {RoundReference} round - the round.
 * @returns {object} the pull request, review, findings, summary comment, its
 *   revisions, and the commits that may post-date the round's head.
 */
export function fetchRound(round) {
  const repository = graphqlQuery(ROUND_QUERY, { owner: round.owner, name: round.name, number: round.pr }).repository
  const pullRequest = repository?.pullRequest
  if (!pullRequest) {
    throw new Error(`${round.repo}#${round.pr} was not found`)
  }
  if (!isCorpusEligible(targetOf(pullRequest, repository))) {
    throw new Error(`${round.repo}#${round.pr} is not a merge into the default branch of a public, active repository`)
  }
  const review = firstReviewBy(pullRequest.reviews.nodes.map((node) => reviewSummary(node)), BOT)
  const summary = summaryCommentOf(pullRequest)
  if (!review || !summary) {
    throw new Error(`${round.repo}#${round.pr} has no CodeRabbit review on a commit, or no summary comment`)
  }
  return {
    pullRequest: { repo: round.repo, pr: round.pr, url: pullRequest.url, title: pullRequest.title },
    review: {
      id: review.databaseId,
      url: review.url,
      state: review.state,
      submittedAt: review.submittedAt,
      commit: review.commit,
    },
    findings: roundFindings(review.comments.nodes.map((node) => reviewComment(node))),
    summaryComment: { id: summary.databaseId, url: summary.url },
    revisions: summaryRevisions(summary.id),
    pushedCommits: pushedCommits(pullRequest, review),
  }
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
 * Keep the commits that are not the head's ancestors.
 *
 * A commit absent from the clone cannot be an ancestor of a head the clone
 * holds, so it is kept.
 *
 * @param {string} cloneDir - a clone holding, or able to fetch, the head.
 * @param {string} head - the round's head.
 * @param {string[]} commits - candidate commits.
 * @returns {string[]} the commits pushed after the head.
 */
export function laterThan(cloneDir, head, commits) {
  ensureCommits(cloneDir, [head])
  return commits.filter(
    (oid) => spawnSync('git', ['merge-base', '--is-ancestor', oid, head], { cwd: cloneDir }).status !== 0,
  )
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
  ensureCommits(cloneDir, [head, recordedBase])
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
 * @param {CorpusPaths} paths - the corpus locations.
 * @param {RoundReference} round - the round.
 * @returns {string} the record's path.
 */
function recordPath(paths, round) {
  return nodePath.join(paths.recordsDir, `${round.name}-pr-${round.pr}.json`)
}

/**
 * Gather and verify everything a round's record needs.
 *
 * @param {RoundReference} round - the round.
 * @param {string} workDir - the directory holding clones.
 * @returns {object} the record.
 */
function buildRecord(round, workDir) {
  const fetched = fetchRound(round)
  const head = fetched.review.commit
  const cloneDir = ensureClone(round.repo, workDir)
  const position = roundRevision(fetched.revisions, head, laterThan(cloneDir, head, fetched.pushedCommits))
  if (!position.revision) {
    throw new Error(`${round.repo}#${round.pr}: no pre-merge table found for the round on ${head}`)
  }
  const diff = describeDiff(cloneDir, position.recordedBase, head)
  return buildRoundRecord({ ...fetched, position, diff })
}

/**
 * Write a round's record and pin it in the live corpus.
 *
 * The corpus is checked before anything is written, so a refused pin leaves
 * both files unchanged.
 *
 * @param {CorpusPaths} paths - the corpus locations.
 * @param {RoundReference} round - the round.
 * @param {object} record - the round's record.
 */
function writeRecord(paths, round, record) {
  const corpus = pinCorpusEntry(JSON.parse(readFileSync(paths.corpus, 'utf8')), corpusEntryFor(record))
  mkdirSync(paths.recordsDir, { recursive: true })
  writeFileSync(recordPath(paths, round), jsonText(record))
  writeFileSync(paths.corpus, jsonText(corpus))
}

/**
 * Find workflows on the default branch that a tag would trigger.
 *
 * @param {string} cloneDir - a bare clone of the repository.
 * @param {string} tag - the tag name, without `refs/tags/`.
 * @returns {string[]} one line per triggering workflow and reason.
 * @throws {Error} when the workflows cannot be listed or read, so that a
 *   failed listing never passes for "no triggering workflows".
 */
export function triggeringWorkflows(cloneDir, tag) {
  const listing = git(cloneDir, ['ls-tree', '--name-only', 'HEAD', '.github/workflows/'])
  const files = listing.split('\n').filter((file) => /\.ya?ml$/u.test(file))
  return files.flatMap((file) => {
    const workflow = loadYaml(git(cloneDir, ['show', `HEAD:${file}`])) ?? {}
    return tagTriggerReasons(workflow, tag).map((reason) => `${file}: ${reason}`)
  })
}

/**
 * Find the workflows a round's tag would trigger, naming the repository when
 * they cannot be read.
 *
 * @param {RoundReference} round - the round.
 * @param {string} workDir - the directory holding clones.
 * @param {string} tag - the tag name, without `refs/tags/`.
 * @returns {string[]} one line per triggering workflow and reason.
 */
function workflowBlockers(round, workDir, tag) {
  try {
    return triggeringWorkflows(ensureClone(round.repo, workDir), tag)
  } catch (error) {
    throw new Error(`${round.repo}: could not read the workflows on the default branch: ${error.message}`, {
      cause: error,
    })
  }
}

/**
 * Read the `dakar-eval` tags a repository already has.
 *
 * @param {RoundReference} round - any round in the repository.
 * @returns {{ id: string, tags: Map<string, string> }} the repository's node
 *   identifier and existing tags by full ref name.
 */
function existingTags(round) {
  const data = graphqlQuery(
    `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
       id refs(refPrefix: "refs/tags/dakar-eval/", first: 100) { nodes { name target { oid } } } } }`,
    { owner: round.owner, name: round.name },
  ).repository
  const tags = new Map(data.refs.nodes.map((node) => [`refs/tags/dakar-eval/${node.name}`, node.target.oid]))
  return { id: data.id, tags }
}

/**
 * Create one tag on GitHub. This is the harvester's only write to GitHub.
 *
 * @param {string} repositoryId - the repository's GraphQL node identifier.
 * @param {string} name - the full tag ref name.
 * @param {string} oid - the commit to tag.
 */
function createTag(repositoryId, name, oid) {
  graphqlMutation(
    'mutation($repo: ID!, $name: String!, $oid: GitObjectID!) { createRef(input: {repositoryId: $repo, name: $name, oid: $oid}) { ref { name } } }',
    { repo: repositoryId, name, oid },
  )
}

/**
 * Create a round's missing tags, refusing on conflicts or triggered workflows.
 *
 * @param {CorpusPaths} paths - the corpus locations.
 * @param {string} reference - `owner/repo#number`.
 * @param {string} workDir - the directory holding clones.
 * @param {boolean} dryRun - when true, report without creating tags.
 * @returns {string[]} one line per tag describing what happened.
 */
function tagRound(paths, reference, workDir, dryRun) {
  const round = parseRoundReference(reference)
  const record = JSON.parse(readFileSync(recordPath(paths, round), 'utf8'))
  const names = roundTags(round.pr)
  const blockers = workflowBlockers(round, workDir, names.head.slice('refs/tags/'.length))
  if (blockers.length > 0) {
    throw new Error(`${reference}: a dakar-eval tag would trigger workflows:\n${blockers.join('\n')}`)
  }
  const { id, tags } = existingTags(round)
  const wanted = [
    [names.base, record.round.base],
    [names.head, record.round.head],
  ]
  return planTags(wanted, tags).map(({ name, oid, action }) => {
    if (action === 'exists') {
      return `${round.repo} ${name}: exists`
    }
    if (!dryRun) {
      createTag(id, name, oid)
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
 * Load every round record.
 *
 * @param {CorpusPaths} paths - the corpus locations.
 * @returns {object[]} the records.
 */
function loadRecords(paths) {
  return readdirSync(paths.recordsDir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(readFileSync(nodePath.join(paths.recordsDir, file), 'utf8')))
}

const OPTIONS = {
  search: { type: 'string' },
  out: { type: 'string' },
  round: { type: 'string', multiple: true },
  work: { type: 'string' },
  'records-dir': { type: 'string' },
  corpus: { type: 'string' },
  'dry-run': { type: 'boolean' },
}

/**
 * @typedef {object} CommandContext What every command receives.
 * @property {Record<string, unknown>} values The parsed options.
 * @property {string} workDir The directory holding clones.
 * @property {CorpusPaths} paths The corpus locations.
 */

/** Each command, keyed by name. */
const COMMANDS = new Map([
  [
    'candidates',
    ({ values }) => {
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
    ({ values, workDir, paths }) => {
      for (const reference of values.round ?? []) {
        const round = parseRoundReference(reference)
        const record = buildRecord(round, workDir)
        writeRecord(paths, round, record)
        process.stderr.write(`recorded ${reference}: ${record.round.sizeTier}, ${record.round.toolchain}\n`)
      }
    },
  ],
  [
    'tag',
    ({ values, workDir, paths }) => {
      for (const reference of values.round ?? []) {
        process.stdout.write(`${tagRound(paths, reference, workDir, values['dry-run'] === true).join('\n')}\n`)
      }
    },
  ],
  [
    'table',
    ({ paths }) => {
      const readmePath = nodePath.join(paths.recordsDir, 'README.md')
      const readme = readFileSync(readmePath, 'utf8')
      writeFileSync(readmePath, withRoundsTable(readme, loadRecords(paths)))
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
  const runCommand = COMMANDS.get(command)
  if (!runCommand) {
    throw new TypeError(`unknown command ${command ?? '(none)'}; expected ${[...COMMANDS.keys()].join(', ')}`)
  }
  const defaultWorkDir = nodePath.join(tmpdir(), 'dakar-coderabbit-rounds')
  const paths = {
    recordsDir: nodePath.resolve(values['records-dir'] ?? DEFAULT_PATHS.recordsDir),
    corpus: nodePath.resolve(values.corpus ?? DEFAULT_PATHS.corpus),
  }
  runCommand({ values, workDir: nodePath.resolve(values.work ?? defaultWorkDir), paths })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === nodePath.resolve(process.argv[1])) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  }
}
