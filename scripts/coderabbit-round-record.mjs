/**
 * Select a CodeRabbit round and build its committed record.
 *
 * A round is CodeRabbit's first review of a pull request. This module holds
 * the rules that pick the round: CodeRabbit's first review that recorded a
 * commit, the summary-comment revision that carries the round's final
 * pre-merge table, the findings that belong to the review, the commits pushed
 * after the head, and the candidate summary for a search result. It then builds
 * the record. Comment text is parsed in `scripts/coderabbit-comments.mjs` and
 * corpus eligibility and pinning live in `scripts/coderabbit-corpus.mjs`;
 * network and Git access live in the adapters behind
 * `scripts/coderabbit-rounds-cli.mjs`. `evals/coderabbit-rounds/README.md`
 * describes the method and the record format.
 *
 * @module
 */

import { CODERABBIT_LOGIN, findSummaryComment, parseFindingHeader, parsePremergeChecks } from './coderabbit-comments.mjs'
import { countFileKinds, isCorpusEligible, sizeTier, toolchainOf } from './coderabbit-corpus.mjs'
import { roundTags } from './tag-policy.mjs'

/** JSON `null`, written into records for absent values. */
const JSON_NULL = JSON.parse('null')

/** Version of the round record format written by {@link buildRoundRecord}. */
export const ROUND_RECORD_VERSION = 1

/**
 * The marker CodeRabbit writes into its summary comment when a review starts:
 * the files changed "between" the recorded base and the reviewed head.
 */
const REVIEW_RANGE = /between ([0-9a-f]{40}) and ([0-9a-f]{40})/u

/**
 * @typedef {object} CommitRange A reviewed range of commits.
 * @property {string} base The range's base commit.
 * @property {string} head The range's head commit.
 */

/**
 * @typedef {object} SummaryRevision One revision of CodeRabbit's summary comment.
 * @property {string} editedAt ISO time GitHub recorded for the revision.
 * @property {string} body The comment's full text at that revision.
 */

/**
 * @typedef {object} RoundRevision Where a round sits in the edit history.
 * @property {string | null} roundStartedAt When CodeRabbit marked the round as started.
 * @property {string | null} nextRoundStartedAt When the next round started, if one did.
 * @property {string | null} supersededAt When the comment first named a later
 *   commit, which can happen before the next round starts.
 * @property {string | null} recordedBase The base CodeRabbit named for the round.
 * @property {SummaryRevision | null} revision The revision holding the round's final checks.
 */

/**
 * Read the reviewed range from a revision that marks the start of a round.
 *
 * @param {string} body - one summary-comment revision.
 * @returns {CommitRange | undefined} the range, or
 *   `undefined` when the revision is not a round-start marker.
 */
export function reviewRange(body) {
  const match = REVIEW_RANGE.exec(body)
  return match ? { base: match[1], head: match[2] } : undefined
}

/**
 * Find the base CodeRabbit recorded for the round that reviewed a head.
 *
 * @param {SummaryRevision[]} revisions - every revision, in any order.
 * @param {string} head - the commit the round reviewed.
 * @returns {string | undefined} the recorded base, or `undefined` when no
 *   revision marks the start of a round on that head.
 */
export function recordedBaseOf(revisions, head) {
  const ordered = revisions.toSorted((left, right) => left.editedAt.localeCompare(right.editedAt))
  return ordered.map((revision) => reviewRange(revision.body)).find((range) => range?.head === head)?.base
}

/**
 * Report whether a revision names any of the given commits.
 *
 * A commit counts as named by its full identifier or by an abbreviation of at
 * least seven hexadecimal digits, as CodeRabbit's check explanations write
 * them.
 *
 * @param {string} body - one summary-comment revision.
 * @param {string[]} commits - full commit identifiers.
 * @returns {boolean} whether the revision names one of them.
 */
export function namesCommit(body, commits) {
  const tokens = body.match(/(?<![0-9a-f])[0-9a-f]{7,40}(?![0-9a-f])/gu) ?? []
  return tokens.some((token) => commits.some((commit) => commit.startsWith(token)))
}

/**
 * Find the first revision after a round's start that ends its window.
 *
 * @param {{ revision: SummaryRevision, range?: CommitRange }[]} marked -
 *   revisions in edit order, with their round-start ranges.
 * @param {string} startedAt - when the round started.
 * @param {(entry: { revision: SummaryRevision, range?: CommitRange }) => boolean} ends -
 *   whether a revision ends the window.
 * @returns {string | null} the ending revision's edit time, or `null`.
 */
function firstAfter(marked, startedAt, ends) {
  const found = marked.find((entry) => entry.revision.editedAt > startedAt && ends(entry))
  return found ? found.revision.editedAt : JSON_NULL
}

/**
 * Take the earlier of two optional edit times.
 *
 * @param {string | null} left - an edit time, or `null`.
 * @param {string | null} right - an edit time, or `null`.
 * @returns {string | null} the earlier time, or `null` when both are absent.
 */
function earlier(left, right) {
  if (left === JSON_NULL) {
    return right
  }
  return right === JSON_NULL || left < right ? left : right
}

/**
 * Find the revision that holds a round's final pre-merge table.
 *
 * A round starts with a revision naming its range. That revision, and any
 * other range-naming revision, still shows the previous round's table, so the
 * round's own table is in the last later revision that names no range. The
 * window closes at the next round's start marker, or earlier, at the first
 * revision that names a later commit: when CodeRabbit pauses or rate-limits a
 * review, it reassesses the pre-merge checks on a new push without writing a
 * start marker.
 *
 * @param {SummaryRevision[]} revisions - every revision, in any order.
 * @param {string} head - the commit the round reviewed.
 * @param {string[]} [laterCommits] - commits pushed after the head, which the
 *   round's checks must not describe.
 * @returns {RoundRevision} the round's position and its final revision.
 */
export function roundRevision(revisions, head, laterCommits = []) {
  const ordered = revisions.toSorted((left, right) => left.editedAt.localeCompare(right.editedAt))
  const marked = ordered.map((revision) => ({ revision, range: reviewRange(revision.body) }))
  const start = marked.find(({ range }) => range?.head === head)
  if (!start) {
    return {
      roundStartedAt: JSON_NULL,
      nextRoundStartedAt: JSON_NULL,
      supersededAt: JSON_NULL,
      recordedBase: JSON_NULL,
      revision: JSON_NULL,
    }
  }
  const startedAt = start.revision.editedAt
  const nextAt = firstAfter(marked, startedAt, ({ range }) => range !== undefined && range.head !== head)
  const supersededAt = firstAfter(marked, startedAt, ({ revision }) => namesCommit(revision.body, laterCommits))
  const endAt = earlier(nextAt, supersededAt)
  const inWindow = ({ revision, range }) =>
    !range && revision.editedAt >= startedAt && (endAt === JSON_NULL || revision.editedAt < endAt)
  const final = marked.findLast((entry) => inWindow(entry) && parsePremergeChecks(entry.revision.body).length > 0)
  return {
    roundStartedAt: startedAt,
    nextRoundStartedAt: nextAt,
    supersededAt,
    recordedBase: start.range.base,
    revision: final ? final.revision : JSON_NULL,
  }
}


/**
 * @typedef {object} PullRequestRef The pull request a round belongs to.
 * @property {string} repo `owner/name`.
 * @property {number} pr The pull request number.
 * @property {string} url The pull request's URL.
 * @property {string} title The pull request's title.
 */

/**
 * @typedef {object} ReviewRef CodeRabbit's first review of a pull request.
 * @property {number} id The review's database identifier.
 * @property {string} url The review's URL.
 * @property {string} state The review state, such as `COMMENTED`.
 * @property {string} submittedAt When the review was submitted.
 * @property {string} commit The commit the review was submitted against.
 */

/**
 * @typedef {object} CommentRef A GitHub comment.
 * @property {number} id The comment's database identifier.
 * @property {string} url The comment's URL.
 */

/**
 * @typedef {object} RoundDiff A round's verified diff.
 * @property {string} base The merge base the diff starts from.
 * @property {string[]} paths The changed paths.
 * @property {string} shortstat `git diff --shortstat` output.
 */

/**
 * @typedef {object} RoundInputs Everything needed to write one round record.
 * @property {PullRequestRef} pullRequest The pull request.
 * @property {ReviewRef} review CodeRabbit's first review.
 * @property {object[]} findings The review's inline findings, without replies.
 * @property {CommentRef} summaryComment CodeRabbit's summary comment.
 * @property {RoundRevision} position Where the round sits in the comment's history.
 * @property {RoundDiff} diff The verified diff.
 */

/**
 * Build the committed record for one round.
 *
 * @param {RoundInputs} inputs - the round's gathered facts.
 * @returns {object} the record, ready to serialize.
 */
export function buildRoundRecord({ pullRequest, review, findings, summaryComment, position, diff }) {
  const fileKinds = countFileKinds(diff.paths)
  const tier = sizeTier(diff.paths.length)
  return {
    schemaVersion: ROUND_RECORD_VERSION,
    repo: pullRequest.repo,
    pr: pullRequest.pr,
    url: pullRequest.url,
    title: pullRequest.title,
    round: {
      number: 1,
      base: diff.base,
      head: review.commit,
      coderabbitRecordedBase: position.recordedBase,
      changedFiles: diff.paths.length,
      shortstat: diff.shortstat,
      fileKinds,
      sizeTier: tier,
      toolchain: toolchainOf(fileKinds),
      tags: roundTags(pullRequest.pr),
    },
    coderabbit: {
      review,
      findings,
      summaryComment: {
        id: summaryComment.id,
        url: summaryComment.url,
        roundStartedAt: position.roundStartedAt,
        nextRoundStartedAt: position.nextRoundStartedAt,
        supersededAt: position.supersededAt,
        revisionEditedAt: position.revision.editedAt,
      },
      premergeChecks: parsePremergeChecks(position.revision.body),
    },
    adjudication: JSON_NULL,
  }
}

/**
 * @typedef {object} ReviewSummary The parts of a review that select a round.
 * @property {string | null} login The reviewer's login.
 * @property {string} submittedAt When the review was submitted.
 * @property {string | null} commit The commit the review was submitted
 *   against, or `null` when GitHub recorded none.
 */

/**
 * @typedef {object} RoundReview A review as the adapters translate it.
 * @property {string} id The review's GraphQL node identifier.
 * @property {number} databaseId The review's database identifier.
 * @property {string} url The review's URL.
 * @property {string} state The review state, such as `COMMENTED`.
 * @property {string} submittedAt When the review was submitted.
 * @property {string | null} login The reviewer's login.
 * @property {string | null} commit The commit the review was submitted against.
 * @property {number} inlineComments How many inline comments the review has.
 */

/**
 * Pick a reviewer's first review that recorded a commit.
 *
 * The choice is chronological, so it does not depend on the order in which the
 * adapter's pages arrived; the adapter must still read every page first.
 *
 * @template {ReviewSummary} T
 * @param {T[]} reviews - a pull request's reviews, in any order.
 * @param {string} login - the reviewer's login, such as `coderabbitai`.
 * @returns {T | undefined} the earliest matching review.
 */
export function firstReviewBy(reviews, login) {
  return reviews
    .filter((review) => review.login === login && review.commit)
    .toSorted((left, right) => left.submittedAt.localeCompare(right.submittedAt))[0]
}

/**
 * @typedef {object} CandidateSource A search result, as plain values.
 * @property {string} repo `owner/name`.
 * @property {number} number The pull request number.
 * @property {string} title The pull request's title.
 * @property {string} mergedAt When it merged.
 * @property {number} changedFiles How many files it changed.
 * @property {import('./coderabbit-corpus.mjs').RepositoryTarget} target Where it merged.
 * @property {RoundReview[]} reviews Every review of it.
 */

/**
 * Turn a search result into a candidate round, if it qualifies.
 *
 * @param {CandidateSource} source - the search result.
 * @returns {object | undefined} the candidate, or `undefined` when the pull
 *   request is not eligible for the corpus or CodeRabbit has no review of it
 *   that recorded a commit.
 */
export function candidateRound(source) {
  if (!isCorpusEligible(source.target)) {
    return
  }
  const review = firstReviewBy(source.reviews, CODERABBIT_LOGIN)
  if (!review) {
    return
  }
  return {
    round: `${source.repo}#${source.number}`,
    title: source.title,
    mergedAt: source.mergedAt,
    changedFiles: source.changedFiles,
    reviewCommit: review.commit,
    inlineComments: review.inlineComments,
  }
}

/**
 * @typedef {object} SelectedRound What a pull request's round is read from.
 * @property {RoundReview} review CodeRabbit's first review that recorded a commit.
 * @property {import('./coderabbit-comments.mjs').DiscussionComment} summary
 *   CodeRabbit's summary comment.
 */

/**
 * Select CodeRabbit's first review and its summary comment from a pull request.
 *
 * @param {string} label - `owner/name#number`, for the error message.
 * @param {RoundReview[]} reviews - every review of the pull request.
 * @param {import('./coderabbit-comments.mjs').DiscussionComment[]} comments -
 *   every discussion comment of the pull request.
 * @returns {SelectedRound} the review and the summary comment.
 * @throws {Error} when either is missing.
 */
export function selectCoderabbitRound(label, reviews, comments) {
  const review = firstReviewBy(reviews, CODERABBIT_LOGIN)
  const summary = findSummaryComment(comments)
  if (!review || !summary) {
    throw new Error(`${label} has no CodeRabbit review on a commit, or no summary comment`)
  }
  return { review, summary }
}

/**
 * @typedef {object} ForcePush A force push to a pull request's branch.
 * @property {string} createdAt When it happened.
 * @property {string | null} before The tip it replaced.
 * @property {string | null} after The tip it wrote.
 */

/**
 * List the commits that may have been pushed after a round's head.
 *
 * These are the pull request's current commits and both ends of each force
 * push made after the review: the replaced tip, which may hold commits the
 * rewritten branch no longer contains, and the new one. Commits that turn out
 * to be ancestors of the head are removed later, against a clone.
 *
 * @param {string[]} commits - every current commit of the pull request.
 * @param {ForcePush[]} forcePushes - every force push to its branch.
 * @param {{ commit: string, submittedAt: string }} review - CodeRabbit's first review.
 * @returns {string[]} candidate commit identifiers, without the head.
 */
export function pushedCommits(commits, forcePushes, review) {
  const forced = forcePushes
    .filter((push) => push.createdAt > review.submittedAt)
    .flatMap((push) => [push.before, push.after])
    .filter(Boolean)
  return [...new Set([...commits, ...forced])].filter((oid) => oid !== review.commit)
}

/**
 * @typedef {object} ReviewComment An inline comment attached to a review.
 * @property {number} id The comment's database identifier.
 * @property {string} url The comment's URL.
 * @property {number} reviewId The database identifier of the review that
 *   produced the comment.
 * @property {string} path The file the comment is anchored to.
 * @property {number | null} startLine The first line of a multi-line anchor,
 *   as it was when the review was submitted.
 * @property {number | null} line The anchored line, as it was when the review
 *   was submitted.
 * @property {string} body The comment's Markdown body.
 * @property {boolean} isReply Whether the comment replies to an earlier thread.
 */

/**
 * Turn a review's inline comments into the round's findings.
 *
 * Each finding names the review that produced it (`reviewId`). GitHub attaches
 * CodeRabbit's replies to earlier threads to the review that posted them, so
 * replies are excluded: they answer other findings rather than raise new ones.
 *
 * @param {ReviewComment[]} comments - the review's inline comments.
 * @param {number} reviewId - the database identifier of the selected review.
 * @returns {object[]} one finding per top-level comment, with its header.
 * @throws {Error} when a comment was produced by another review, so a round
 *   never records evidence from a review it did not select.
 */
export function roundFindings(comments, reviewId) {
  const foreign = comments.find((comment) => comment.reviewId !== reviewId)
  if (foreign) {
    throw new Error(`comment ${foreign.id} belongs to review ${foreign.reviewId}, not the selected review ${reviewId}`)
  }
  return comments
    .filter((comment) => !comment.isReply)
    .map((comment) => ({
      id: comment.id,
      url: comment.url,
      reviewId: comment.reviewId,
      path: comment.path,
      startLine: comment.startLine,
      line: comment.line,
      ...parseFindingHeader(comment.body),
    }))
}
