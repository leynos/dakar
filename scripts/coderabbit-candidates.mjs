/**
 * Decide whether a GitHub search result is a candidate CodeRabbit round.
 *
 * This is the candidate-selection half of the harvester: it applies the
 * corpus eligibility rule and CodeRabbit's first-review rule to plain values
 * the GitHub adapter translated, and summarizes the pull requests that
 * qualify. The rules that pick a round once it is chosen live in
 * `scripts/coderabbit-round-record.mjs`.
 *
 * @module
 */

import { CODERABBIT_LOGIN } from './coderabbit-comments.mjs'
import { isCorpusEligible } from './coderabbit-corpus.mjs'
import { firstReviewBy } from './coderabbit-round-record.mjs'

/**
 * @typedef {object} CandidateSource A search result, as plain values.
 * @property {string} repo `owner/name`.
 * @property {number} number The pull request number.
 * @property {string} title The pull request's title.
 * @property {string} mergedAt When it merged.
 * @property {number} changedFiles How many files it changed.
 * @property {import('./coderabbit-corpus.mjs').RepositoryTarget} target Where it merged.
 * @property {import('./coderabbit-round-record.mjs').RoundReview[]} reviews Every review of it.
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
