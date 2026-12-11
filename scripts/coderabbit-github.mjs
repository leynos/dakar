/**
 * Read CodeRabbit review rounds from GitHub, and write the one thing the
 * harvester may write: `dakar-eval` tags.
 *
 * This is the harvester's GitHub adapter. It talks to GitHub through
 * `gh api graphql` with the caller's normal authentication and translates the
 * responses into the plain values the rules in `scripts/coderabbit-rounds.mjs`
 * read. Reads and mutations go through separately named functions, and a failed
 * `gh` command always throws, naming the command, so no safeguard can pass on
 * missing evidence.
 *
 * @module
 */

import { spawnSync } from 'node:child_process'

import { firstReviewBy, isCorpusEligible, roundFindings } from './coderabbit-rounds.mjs'

const BOT = 'coderabbitai'

/** JSON `null`, for absent values the selection rules read. */
const JSON_NULL = JSON.parse('null')

/**
 * Run `gh` and return its standard output, throwing when it fails.
 *
 * @param {string[]} args - its arguments.
 * @returns {string} standard output.
 * @throws {Error} when `gh` cannot start or exits non-zero.
 */
function runGh(args) {
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (result.error) {
    throw new Error(`gh ${args[0]} could not start: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`gh ${args.slice(0, 2).join(' ')} failed (exit ${result.status}): ${result.stderr.trim()}`)
  }
  return result.stdout
}

/**
 * Send one GraphQL document through `gh`.
 *
 * @param {string} document - the query or mutation.
 * @param {Record<string, string | number>} variables - its variables.
 * @returns {object} the response's `data`.
 * @throws {Error} when `gh` fails or GitHub returns GraphQL errors.
 */
function sendGraphql(document, variables) {
  const args = ['api', 'graphql', '-f', `query=${document}`]
  for (const [name, value] of Object.entries(variables)) {
    args.push(Number.isInteger(value) ? '-F' : '-f', `${name}=${value}`)
  }
  const payload = JSON.parse(runGh(args))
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
 * @throws {Error} when the document is a mutation or the request fails.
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
 * @throws {Error} when the request fails.
 */
function graphqlMutation(mutation, variables) {
  return sendGraphql(mutation, variables)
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
 * @throws {Error} when a request fails.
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
      number url title baseRefName mergedAt
      comments(first: 50) { nodes { id databaseId url author { login } body } }
      commits(last: 250) { nodes { commit { oid } } }
      timelineItems(first: 100, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
        nodes { ... on HeadRefForcePushedEvent { createdAt beforeCommit { oid } afterCommit { oid } } }
      }
      reviews(first: 30) {
        nodes { id databaseId url state submittedAt author { login } commit { oid } }
      }
    }
  }
}`

const REVIEW_COMMENTS_QUERY = `
query($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequestReview {
      comments(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { databaseId url path line originalLine startLine originalStartLine body replyTo { id } }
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
 * @throws {TypeError} when the reference is malformed.
 */
export function parseRoundReference(reference) {
  const match = /^([\w.-]+)\/([\w.-]+)#(\d+)$/u.exec(reference)
  if (!match) {
    throw new TypeError(`expected owner/repo#number, got ${reference}`)
  }
  return { repo: `${match[1]}/${match[2]}`, owner: match[1], name: match[2], pr: Number(match[3]) }
}

/**
 * Read every page of a cursor-paginated GraphQL connection.
 *
 * @param {string} query - a query taking `$id` and `$after`.
 * @param {string} id - the node whose connection to read.
 * @param {(data: object) => { pageInfo: { hasNextPage: boolean, endCursor: string | null }, nodes: object[] }} select -
 *   picks the connection out of the response.
 * @returns {object[]} the nodes of every page, in order.
 * @throws {Error} when a request fails.
 */
function readAllPages(query, id, select) {
  const nodes = []
  let after
  do {
    const connection = select(graphqlQuery(query, after ? { id, after } : { id }))
    nodes.push(...connection.nodes)
    after = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : undefined
  } while (after)
  return nodes
}

/**
 * Read every revision of CodeRabbit's summary comment.
 *
 * @param {string} commentNodeId - the summary comment's GraphQL node identifier.
 * @returns {import('./coderabbit-rounds.mjs').SummaryRevision[]} the revisions.
 * @throws {Error} when a request fails.
 */
function summaryRevisions(commentNodeId) {
  return readAllPages(EDITS_QUERY, commentNodeId, (data) => data.node.userContentEdits).map((node) => ({
    editedAt: node.editedAt,
    body: node.diff ?? '',
  }))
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
 * List the commits that may have been pushed after a round's head.
 *
 * These are the pull request's current commits and both ends of each force
 * push made after the review: the replaced tip, which may hold commits the
 * rewritten branch no longer contains, and the new one. Commits that turn out
 * to be ancestors of the head are removed later, against a clone.
 *
 * @param {object} pullRequest - the pull request node.
 * @param {object} review - CodeRabbit's first review, as a summary.
 * @returns {string[]} candidate commit identifiers, without the head.
 */
function pushedCommits(pullRequest, review) {
  const current = pullRequest.commits.nodes.map((node) => node.commit.oid)
  const forced = pullRequest.timelineItems.nodes
    .filter((event) => event.createdAt > review.submittedAt)
    .flatMap((event) => [event.beforeCommit?.oid, event.afterCommit?.oid])
    .filter(Boolean)
  return [...new Set([...current, ...forced])].filter((oid) => oid !== review.commit)
}

/**
 * Read a round's pull request and refuse one the corpus cannot hold.
 *
 * @param {RoundReference} round - the round.
 * @returns {object} the pull request as `ROUND_QUERY` returns it.
 * @throws {Error} when the pull request is missing, unmerged, or not a merge
 *   into the default branch of a public, active repository, or the request
 *   fails.
 */
function eligiblePullRequest(round) {
  const repository = graphqlQuery(ROUND_QUERY, { owner: round.owner, name: round.name, number: round.pr }).repository
  const pullRequest = repository?.pullRequest
  if (!pullRequest) {
    throw new Error(`${round.repo}#${round.pr} was not found`)
  }
  if (!pullRequest.mergedAt) {
    throw new Error(`${round.repo}#${round.pr} is not merged`)
  }
  if (!isCorpusEligible(targetOf(pullRequest, repository))) {
    throw new Error(`${round.repo}#${round.pr} is not a merge into the default branch of a public, active repository`)
  }
  return pullRequest
}

/**
 * Select a pull request's first CodeRabbit review and its summary comment.
 *
 * @param {RoundReference} round - the round, for the error message.
 * @param {object} pullRequest - the pull request as `ROUND_QUERY` returns it.
 * @returns {{review: object, summary: object}} the review and summary comment.
 * @throws {Error} when either is missing.
 */
function coderabbitRound(round, pullRequest) {
  const review = firstReviewBy(pullRequest.reviews.nodes.map((node) => reviewSummary(node)), BOT)
  const summary = summaryCommentOf(pullRequest)
  if (!review || !summary) {
    throw new Error(`${round.repo}#${round.pr} has no CodeRabbit review on a commit, or no summary comment`)
  }
  return { review, summary }
}

/**
 * Fetch what GitHub records about one round.
 *
 * @param {RoundReference} round - the round.
 * @returns {object} the pull request, review, findings, summary comment, its
 *   revisions, and the commits that may post-date the round's head.
 * @throws {Error} when the pull request is missing, unmerged, not eligible for
 *   the corpus, has no CodeRabbit review or summary, or a request fails.
 */
export function fetchRound(round) {
  const pullRequest = eligiblePullRequest(round)
  const { review, summary } = coderabbitRound(round, pullRequest)
  const comments = readAllPages(REVIEW_COMMENTS_QUERY, review.id, (data) => data.node.comments)
  return {
    pullRequest: { repo: round.repo, pr: round.pr, url: pullRequest.url, title: pullRequest.title },
    review: {
      id: review.databaseId,
      url: review.url,
      state: review.state,
      submittedAt: review.submittedAt,
      commit: review.commit,
    },
    findings: roundFindings(comments.map((node) => reviewComment(node))),
    summaryComment: { id: summary.databaseId, url: summary.url },
    revisions: summaryRevisions(summary.id),
    pushedCommits: pushedCommits(pullRequest, review),
  }
}

/**
 * @typedef {object} ExistingTags A repository's existing dakar-eval tags.
 * @property {string} id The repository's GraphQL node identifier.
 * @property {Map<string, string>} tags Existing tags, by full ref name, with
 *   the commit each points at.
 */

/**
 * Read the round's existing `dakar-eval` tags.
 *
 * The request asks only for names containing `pr-<n>-`, so a repository with
 * more than one page of `dakar-eval` tags cannot hide the round's own two; the
 * answer is then filtered to exact `pr-<n>-` names, because GitHub's ref query
 * matches substrings.
 *
 * @param {RoundReference} round - the round whose tags are wanted.
 * @returns {ExistingTags} the repository's node identifier and the round's
 *   existing tags.
 * @throws {Error} when the request fails.
 */
export function existingTags(round) {
  const prefix = `pr-${round.pr}-`
  const data = graphqlQuery(
    `query($owner: String!, $name: String!, $prefix: String!) { repository(owner: $owner, name: $name) {
       id refs(refPrefix: "refs/tags/dakar-eval/", query: $prefix, first: 100) { nodes { name target { oid } } } } }`,
    { owner: round.owner, name: round.name, prefix },
  ).repository
  const own = data.refs.nodes.filter((node) => node.name.startsWith(prefix))
  const tags = new Map(own.map((node) => [`refs/tags/dakar-eval/${node.name}`, node.target.oid]))
  return { id: data.id, tags }
}

/**
 * Create one tag on GitHub. This is the harvester's only write to GitHub.
 *
 * @param {string} repositoryId - the repository's GraphQL node identifier.
 * @param {string} name - the full tag ref name.
 * @param {string} oid - the commit to tag.
 * @throws {Error} when the request fails.
 */
export function createTag(repositoryId, name, oid) {
  graphqlMutation(
    'mutation($repo: ID!, $name: String!, $oid: GitObjectID!) { createRef(input: {repositoryId: $repo, name: $name, oid: $oid}) { ref { name } } }',
    { repo: repositoryId, name, oid },
  )
}
