/**
 * Read CodeRabbit review rounds from GitHub, and write the one thing the
 * harvester may write: `dakar-eval` tags.
 *
 * This is the harvester's GitHub adapter. It talks to GitHub through
 * `gh api graphql` with the caller's normal authentication and only
 * translates: it follows every connection's cursors, so no rule ever decides
 * from a partial page, and hands plain values to the rules in
 * `scripts/coderabbit-round-record.mjs`, `scripts/coderabbit-comments.mjs` and
 * `scripts/coderabbit-corpus.mjs`, which hold every selection and eligibility
 * decision. Reads and mutations go through separately named functions, and a
 * failed `gh` command always throws, naming the command, so no safeguard can
 * pass on missing evidence.
 *
 * The `gh` executable is deliberately not injected: the process boundary is
 * the seam. Tests put a fake `gh` first on `PATH`, so the real argument
 * construction, GraphQL variable passing and error handling run under test,
 * and an injected function would bypass exactly the code that builds the
 * command line. (The clone adapter takes its remote base URL as a parameter
 * for the same testing purpose.)
 *
 * @module
 */

import { assertEligiblePullRequest, isCorpusEligible } from './coderabbit-corpus.mjs'
import { followPages, graphqlMutation, graphqlQuery, nextCursor, readAllPages } from './github-graphql.mjs'
import { candidateRound } from './coderabbit-candidates.mjs'
import { pushedCommits, roundFindings, selectCoderabbitRound } from './coderabbit-round-record.mjs'

/** JSON `null`, for absent values the selection rules read. */
const JSON_NULL = JSON.parse('null')

const REVIEW_FIELDS = 'id databaseId url state submittedAt author { login } commit { oid } comments { totalCount }'

const SEARCH_QUERY = `
query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        id number url title mergedAt changedFiles baseRefName
        repository { nameWithOwner isArchived visibility defaultBranchRef { name } }
        reviews(first: 30) { pageInfo { hasNextPage endCursor } nodes { ${REVIEW_FIELDS} } }
      }
    }
  }
}`

const REVIEWS_QUERY = `
query ReviewPage($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequest {
      reviews(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${REVIEW_FIELDS} } }
    }
  }
}`

/**
 * Translate a GraphQL review node into the summary the selection rules read.
 *
 * @param {object} node - a review node.
 * @returns {import('./coderabbit-round-record.mjs').ReviewSummary & object} the
 *   review, with `login` and `commit` as plain values.
 */
function reviewSummary(node) {
  return {
    id: node.id,
    databaseId: node.databaseId,
    url: node.url,
    state: node.state,
    submittedAt: node.submittedAt,
    login: node.author?.login ?? JSON_NULL,
    commit: node.commit?.oid ?? JSON_NULL,
    inlineComments: node.comments?.totalCount ?? 0,
  }
}

/**
 * Translate a pull request node into the target the eligibility rule reads.
 *
 * @param {object} pullRequest - a pull request node.
 * @param {object} repository - the repository node.
 * @returns {import('./coderabbit-corpus.mjs').RepositoryTarget} the target.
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
 * Translate a search result, with every one of its reviews, for the candidate rule.
 *
 * @param {object} pullRequest - a search result node that has a repository.
 * @returns {import('./coderabbit-candidates.mjs').CandidateSource} the plain values.
 * @throws {Error} when a request for further reviews fails.
 */
function candidateSource(pullRequest) {
  const repository = pullRequest.repository
  const target = targetOf(pullRequest, repository)
  // An ineligible target is rejected by `candidateRound` whatever its reviews
  // say, so further review pages are not worth a request that could fail.
  const reviews = isCorpusEligible(target)
    ? followPages(pullRequest.reviews, REVIEWS_QUERY, pullRequest.id, (data) => data.node.reviews)
    : pullRequest.reviews.nodes
  return {
    repo: repository.nameWithOwner,
    number: pullRequest.number,
    title: pullRequest.title,
    mergedAt: pullRequest.mergedAt,
    changedFiles: pullRequest.changedFiles,
    target,
    reviews: reviews.map((node) => reviewSummary(node)),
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
    const sources = data.nodes.filter((node) => node?.repository).map((node) => candidateSource(node))
    candidates.push(...sources.map((source) => candidateRound(source)).filter(Boolean))
    after = nextCursor(data)
  } while (after)
  return candidates
}

const ROUND_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    visibility isArchived defaultBranchRef { name }
    pullRequest(number: $number) { id number url title baseRefName mergedAt }
  }
}`

const DISCUSSION_QUERY = `
query DiscussionPage($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequest {
      comments(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id databaseId url author { login } body }
      }
    }
  }
}`

/** GitHub allows at most 100 nodes per page, so history is read by cursor. */
const COMMITS_QUERY = `
query CommitPage($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequest {
      commits(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { commit { oid } } }
    }
  }
}`

const FORCE_PUSHES_QUERY = `
query ForcePushPage($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequest {
      timelineItems(first: 100, after: $after, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
        pageInfo { hasNextPage endCursor }
        nodes { ... on HeadRefForcePushedEvent { createdAt beforeCommit { oid } afterCommit { oid } } }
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
        nodes {
          databaseId url path originalLine originalStartLine body replyTo { id }
          pullRequestReview { databaseId }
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
 * Read every revision of CodeRabbit's summary comment.
 *
 * @param {string} commentNodeId - the summary comment's GraphQL node identifier.
 * @returns {import('./coderabbit-round-record.mjs').SummaryRevision[]} the revisions.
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
 * Only the coordinates the comment had when its review was submitted are used
 * (`originalStartLine`, `originalLine`), so they describe the same revision as
 * the review's pinned commit; a later push moves the current coordinates. An
 * absent original coordinate stays `null` rather than borrowing a current one.
 *
 * @param {object} node - a review comment node.
 * @returns {import('./coderabbit-round-record.mjs').ReviewComment} the comment.
 */
function reviewComment(node) {
  return {
    id: node.databaseId,
    url: node.url,
    reviewId: node.pullRequestReview?.databaseId,
    path: node.path,
    startLine: node.originalStartLine ?? JSON_NULL,
    line: node.originalLine ?? JSON_NULL,
    body: node.body,
    isReply: Boolean(node.replyTo),
  }
}

/**
 * Translate a discussion comment node into the comment the summary rule reads.
 *
 * @param {object} node - a comment node.
 * @returns {import('./coderabbit-comments.mjs').DiscussionComment} the comment.
 */
function discussionComment(node) {
  return { id: node.id, databaseId: node.databaseId, url: node.url, login: node.author?.login ?? JSON_NULL, body: node.body }
}

/**
 * Fetch what GitHub records about one round.
 *
 * Every connection is read to its last page before a rule decides from it.
 * The pull request is checked for eligibility before anything else is read.
 *
 * @param {RoundReference} round - the round.
 * @returns {object} the pull request, review, findings, summary comment, its
 *   revisions, and the commits that may post-date the round's head.
 * @throws {Error} when the pull request is missing, unmerged, not eligible for
 *   the corpus, has no CodeRabbit review or summary, or a request fails.
 */
export function fetchRound(round) {
  const label = `${round.repo}#${round.pr}`
  const repository = graphqlQuery(ROUND_QUERY, { owner: round.owner, name: round.name, number: round.pr }).repository
  const pullRequest = repository?.pullRequest ?? undefined
  assertEligiblePullRequest(
    label,
    pullRequest && { mergedAt: pullRequest.mergedAt, target: targetOf(pullRequest, repository) },
  )
  const reviews = readAllPages(REVIEWS_QUERY, pullRequest.id, (data) => data.node.reviews).map((node) => reviewSummary(node))
  const discussion = readAllPages(DISCUSSION_QUERY, pullRequest.id, (data) => data.node.comments)
  const { review, summary } = selectCoderabbitRound(label, reviews, discussion.map((node) => discussionComment(node)))
  const comments = readAllPages(REVIEW_COMMENTS_QUERY, review.id, (data) => data.node.comments)
  const commits = readAllPages(COMMITS_QUERY, pullRequest.id, (data) => data.node.commits)
  const forcePushes = readAllPages(FORCE_PUSHES_QUERY, pullRequest.id, (data) => data.node.timelineItems)
  return {
    pullRequest: { repo: round.repo, pr: round.pr, url: pullRequest.url, title: pullRequest.title },
    review: {
      id: review.databaseId,
      url: review.url,
      state: review.state,
      submittedAt: review.submittedAt,
      commit: review.commit,
    },
    findings: roundFindings(comments.map((node) => reviewComment(node)), review.databaseId),
    summaryComment: { id: summary.databaseId, url: summary.url },
    revisions: summaryRevisions(summary.id),
    pushedCommits: pushedCommits(
      commits.map((node) => node.commit.oid),
      forcePushes.map((node) => ({
        createdAt: node.createdAt,
        before: node.beforeCommit?.oid ?? JSON_NULL,
        after: node.afterCommit?.oid ?? JSON_NULL,
      })),
      review,
    ),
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
