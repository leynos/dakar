/**
 * Decide which pull requests enter the evaluation corpus and pin them there.
 *
 * The corpus is published, so eligibility is about where a pull request was
 * merged; pinning keeps `scripts/live-corpus.json` to one entry per pull
 * request. This module also classifies a round's diff (file kinds, toolchain
 * and size tier) because the size tier names the corpus tier an entry is
 * pinned under. It changes with the corpus policy, not with CodeRabbit's
 * comment formats or its review selection, which live in
 * `scripts/coderabbit-comments.mjs` and `scripts/coderabbit-round-record.mjs`.
 *
 * @module
 */

/** Extension to file-kind mapping used to describe a round's diff. */
const FILE_KINDS = new Map([
  ['.rs', 'rust'],
  ['.py', 'python'],
  ['.pyi', 'python'],
  ['.ts', 'typescript'],
  ['.tsx', 'typescript'],
  ['.js', 'javascript'],
  ['.mjs', 'javascript'],
  ['.cjs', 'javascript'],
  ['.md', 'docs'],
  ['.sh', 'shell'],
  ['.toml', 'config'],
  ['.yaml', 'config'],
  ['.yml', 'config'],
  ['.json', 'config'],
])

/** Code kinds that decide a round's toolchain, in tie-breaking order. */
const CODE_KINDS = ['rust', 'python', 'typescript', 'javascript', 'shell']

/** Size tiers in display order, with the largest file count each admits. */
export const SIZE_TIERS = [
  ['tiny', 1],
  ['small', 5],
  ['medium', 20],
  ['large', Number.POSITIVE_INFINITY],
]

/**
 * Classify a changed path by its extension.
 *
 * @param {string} path - a repository-relative path.
 * @returns {string} the file kind, or `other`.
 */
export function fileKind(path) {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? (FILE_KINDS.get(name.slice(dot)) ?? 'other') : 'other'
}

/**
 * Count changed paths by kind, keyed in alphabetical order.
 *
 * @param {string[]} paths - the paths a round changed.
 * @returns {Record<string, number>} the count of each kind present.
 */
export function countFileKinds(paths) {
  const counts = new Map()
  for (const path of paths) {
    const kind = fileKind(path)
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return Object.fromEntries([...counts].toSorted(([left], [right]) => left.localeCompare(right)))
}

/**
 * Name the toolchain a round mostly exercises.
 *
 * @param {Record<string, number>} kinds - changed files by kind.
 * @returns {string} the most-changed code kind; ties go to the earlier kind in
 *   Rust, Python, TypeScript, JavaScript, shell order. Without code changes it
 *   is `docs` when documentation changed and `config` otherwise.
 */
export function toolchainOf(kinds) {
  let best
  for (const kind of CODE_KINDS) {
    if ((kinds[kind] ?? 0) > (best ? kinds[best] : 0)) {
      best = kind
    }
  }
  return best ?? (kinds.docs ? 'docs' : 'config')
}

/**
 * Place a round in a size tier by its number of changed files.
 *
 * @param {number} files - the number of changed files.
 * @returns {string} `tiny` (1), `small` (2 to 5), `medium` (6 to 20) or
 *   `large` (more than 20).
 */
export function sizeTier(files) {
  return SIZE_TIERS.find(([, limit]) => files <= limit)[0]
}


/**
 * @typedef {object} CorpusEntry One pinned pull request in `scripts/live-corpus.json`.
 * @property {string} tier The corpus tier, `cr-round-<size>` for rounds.
 * @property {string} repo `owner/name`.
 * @property {number} pr The pull request number.
 * @property {string} base The base commit to review from.
 * @property {string} head The head commit to review.
 */

/**
 * Derive a round's `scripts/live-corpus.json` entry.
 *
 * @param {object} record - a round record.
 * @returns {CorpusEntry} the corpus entry.
 */
export function corpusEntryFor(record) {
  return {
    tier: `cr-round-${record.round.sizeTier}`,
    repo: record.repo,
    pr: record.pr,
    base: record.round.base,
    head: record.round.head,
  }
}

/**
 * @typedef {object} RepositoryTarget Where a pull request was merged.
 * @property {string} visibility `PUBLIC`, `PRIVATE` or `INTERNAL`.
 * @property {boolean} isArchived Whether the repository is archived.
 * @property {string} baseRef The branch the pull request targeted.
 * @property {string | null} defaultBranch The repository's default branch.
 */

/**
 * Decide whether a pull request's target qualifies for the public corpus.
 *
 * The corpus is published, so review text from private or internal
 * repositories must not enter it. Archived repositories and pull requests
 * that did not target the default branch are left out, so every round replays
 * against a live mainline.
 *
 * @param {RepositoryTarget} target - the pull request's target.
 * @returns {boolean} whether the pull request qualifies.
 */
export function isCorpusEligible({ visibility, isArchived, baseRef, defaultBranch }) {
  return visibility === 'PUBLIC' && !isArchived && baseRef === defaultBranch
}


/**
 * @typedef {object} PullRequestFacts What eligibility reads of a pull request.
 * @property {string | null} mergedAt When it merged, or `null`.
 * @property {RepositoryTarget} target Where it was merged.
 */

/**
 * Refuse a pull request the corpus cannot hold.
 *
 * @param {string} label - `owner/name#number`, for the error message.
 * @param {PullRequestFacts | undefined} pullRequest - the pull request, or
 *   `undefined` when GitHub does not return it.
 * @throws {Error} when the pull request is missing, unmerged, or not a merge
 *   into the default branch of a public, active repository.
 */
export function assertEligiblePullRequest(label, pullRequest) {
  if (!pullRequest) {
    throw new Error(`${label} was not found`)
  }
  if (!pullRequest.mergedAt) {
    throw new Error(`${label} is not merged`)
  }
  if (!isCorpusEligible(pullRequest.target)) {
    throw new Error(`${label} is not a merge into the default branch of a public, active repository`)
  }
}

/**
 * Add or replace a round's entry in the live corpus.
 *
 * A round may be recorded again, so an existing `cr-round-*` entry for the
 * same pull request is replaced. An entry under any other tier was pinned for
 * another purpose and is never overwritten.
 *
 * @param {CorpusEntry[]} corpus - the current corpus.
 * @param {CorpusEntry} entry - the round's entry.
 * @returns {CorpusEntry[]} the updated corpus; the input is not modified.
 * @throws {Error} when the pull request is already pinned under a tier that is
 *   not a `cr-round-*` tier.
 */
export function pinCorpusEntry(corpus, entry) {
  const repo = entry.repo.toLowerCase()
  const index = corpus.findIndex((existing) => existing.repo.toLowerCase() === repo && existing.pr === entry.pr)
  if (index === -1) {
    return [...corpus, entry]
  }
  if (!corpus[index].tier.startsWith('cr-round-')) {
    throw new Error(`${entry.repo}#${entry.pr} is already pinned under tier ${corpus[index].tier}`)
  }
  return corpus.with(index, entry)
}

