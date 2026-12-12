/**
 * Build the committed record for one CodeRabbit round.
 *
 * This is the record-construction half of the harvester: it takes the facts
 * the selection rules in `scripts/coderabbit-round-record.mjs` picked and the
 * adapters gathered, and shapes them into the JSON written under
 * `evals/coderabbit-rounds/`. It is pure and holds no selection decision.
 * `evals/coderabbit-rounds/README.md` describes the record format.
 *
 * @module
 */

import { parsePremergeChecks } from './coderabbit-comments.mjs'
import { countFileKinds, sizeTier, toolchainOf } from './coderabbit-corpus.mjs'
import { roundTags } from './tag-policy.mjs'

/** JSON `null`, written into records for absent values. */
const JSON_NULL = JSON.parse('null')

/** Version of the round record format written by {@link buildRoundRecord}. */
export const ROUND_RECORD_VERSION = 1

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
 * @property {import('./coderabbit-round-record.mjs').RoundRevision} position Where the round sits in the comment's history.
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
