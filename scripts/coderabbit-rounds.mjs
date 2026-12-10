/**
 * Reconstruct CodeRabbit review rounds for the evaluation corpus.
 *
 * A round is CodeRabbit's first review of a pull request. This module holds
 * the pure parts of recording one: finding which revision of CodeRabbit's
 * summary comment carries the round's final pre-merge table, parsing that
 * table and the inline findings, classifying the reviewed diff, building the
 * committed record, and deciding whether a tag push could trigger a workflow.
 * Network and Git access live in `scripts/coderabbit-rounds-cli.mjs`, so every
 * rule here can be tested from fixtures. `evals/coderabbit-rounds/README.md`
 * describes the method and the record format.
 *
 * @module
 */

/** JSON `null`, written into records for absent values. */
const JSON_NULL = JSON.parse('null')

/** Version of the round record format written by {@link buildRoundRecord}. */
export const ROUND_RECORD_VERSION = 1

/**
 * The marker CodeRabbit writes into its summary comment when a review starts:
 * the files changed "between" the recorded base and the reviewed head.
 */
const REVIEW_RANGE = /between ([0-9a-f]{40}) and ([0-9a-f]{40})/u

/** Statuses a pre-merge check can report, keyed by CodeRabbit's wording. */
const STATUS_WORDS = new Map([
  ['passed', 'passed'],
  ['failed', 'failed'],
  ['error', 'failed'],
  ['warning', 'warning'],
  ['inconclusive', 'inconclusive'],
  ['skipped', 'skipped'],
])

/** Status emoji used by older summary formats. */
const STATUS_EMOJI = [
  ['✅', 'passed'],
  ['❌', 'failed'],
  ['⚠', 'warning'],
  ['❓', 'inconclusive'],
]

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
const SIZE_TIERS = [
  ['tiny', 1],
  ['small', 5],
  ['medium', 20],
  ['large', Number.POSITIVE_INFINITY],
]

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
 * Read a check's status from its table cell.
 *
 * @param {string} cell - the status cell of one table row.
 * @returns {string | undefined} the normalized status, or `undefined` when the
 *   cell names none, as in a header row.
 */
function cellStatus(cell) {
  const image = /pre-merge-checks-([a-z]+)\.svg/u.exec(cell)
  if (image) {
    return STATUS_WORDS.get(image[1]) ?? image[1]
  }
  const emoji = STATUS_EMOJI.find(([symbol]) => cell.includes(symbol))
  if (emoji) {
    return emoji[1]
  }
  const alt = /!\[([^\]]+)\]/u.exec(cell)
  const text = (alt ? alt[1] : cell).toLowerCase()
  const word = [...STATUS_WORDS.keys()].find((candidate) => text.includes(candidate))
  return word ? STATUS_WORDS.get(word) : undefined
}

/**
 * Report whether a first cell belongs to a header or separator row.
 *
 * @param {string} cell - a row's first cell.
 * @returns {boolean} whether the row carries no check.
 */
function isHeadingCell(cell) {
  return /^[\s:-]*$/u.test(cell) || ['check name', 'check'].includes(cell.toLowerCase())
}

/**
 * Parse one Markdown table row of the pre-merge table.
 *
 * @param {string} line - a line of the summary comment.
 * @returns {{ name: string, status: string, explanation: string } | undefined}
 *   the row, or `undefined` for anything that is not a check row.
 */
function tableRow(line) {
  const match = /^\|(.+)\|\s*$/u.exec(line.trim())
  if (!match) {
    return
  }
  const cells = match[1].split('|').map((cell) => cell.trim())
  const [first, statusCell, explanationCell] = cells
  if (cells.length < 2 || isHeadingCell(first)) {
    return
  }
  const status = cellStatus(statusCell)
  if (!status) {
    return
  }
  const explanation = explanationCell ? explanationCell.replaceAll(/<[^>]+>/gu, '').trim() : ''
  return { name: first.replaceAll(/[*_`]/gu, '').trim(), status, explanation }
}

/**
 * Read one labelled part of a check's "Full details" section.
 *
 * @param {string} section - the section's body.
 * @param {string} label - `Explanation` or `Resolution`.
 * @returns {string | undefined} the part's text, or `undefined` when absent.
 */
function detailPart(section, label) {
  const pattern = new RegExp(
    String.raw`\*\*${label}\*\*\s*([\s\S]*?)(?=\*\*(?:Explanation|Resolution)\*\*|</dd>|$)`,
    'u',
  )
  const match = pattern.exec(section)
  return match ? match[1].replaceAll(/\s+\n/gu, '\n').trim() : undefined
}

/**
 * Map each check name to the full text of its "Full details" section.
 *
 * The table truncates its cells, so the complete explanation and resolution
 * come from these sections.
 *
 * @param {string} body - one summary-comment revision.
 * @returns {Map<string, { explanation?: string, resolution?: string }>} the
 *   full text by check name.
 */
function checkDetails(body) {
  const details = new Map()
  const pattern = /<summary>(?:<strong>)?Full details: (.+?)(?:<\/strong>)?<\/summary>([\s\S]*?)<\/details>/gu
  for (const match of body.matchAll(pattern)) {
    details.set(match[1].trim(), {
      explanation: detailPart(match[2], 'Explanation'),
      resolution: detailPart(match[2], 'Resolution'),
    })
  }
  return details
}

/**
 * Normalize quoted CodeRabbit text for a record.
 *
 * @param {string | undefined} text - the raw text.
 * @returns {string | null} the trimmed text, or `null` when empty.
 */
function quoted(text) {
  const value = (text ?? '').replaceAll('\r\n', '\n').trim()
  return value === '' ? JSON_NULL : value
}

/**
 * @typedef {object} PremergeCheck One pre-merge check result.
 * @property {string} name The check's name.
 * @property {string} status `passed`, `warning`, `failed`, `inconclusive` or `skipped`.
 * @property {string | null} explanation CodeRabbit's explanation.
 * @property {string} explanationSource `details` when the explanation is the
 *   full text of the check's "Full details" section; `table` when the revision
 *   had no such section, so the explanation is the table cell, which
 *   CodeRabbit may have truncated.
 * @property {string | null} resolution CodeRabbit's suggested resolution, if any.
 */

/**
 * Parse every pre-merge check in one summary-comment revision.
 *
 * The table may be rendered more than once, so rows are kept once by name, in
 * order of first appearance.
 *
 * @param {string} body - one summary-comment revision.
 * @returns {PremergeCheck[]} the checks, or an empty array when the revision
 *   has no pre-merge section.
 */
export function parsePremergeChecks(body) {
  const start = body.indexOf('Pre-merge checks')
  if (start === -1) {
    return []
  }
  const rows = new Map()
  for (const line of body.slice(start).split('\n')) {
    const row = tableRow(line)
    if (row && !rows.has(row.name)) {
      rows.set(row.name, row)
    }
  }
  const details = checkDetails(body)
  return [...rows.values()].map((row) => {
    const full = details.get(row.name) ?? {}
    return {
      name: row.name,
      status: row.status,
      explanation: quoted(full.explanation || row.explanation),
      explanationSource: full.explanation ? 'details' : 'table',
      resolution: quoted(full.resolution),
    }
  })
}

/**
 * Remove collapsed `<details>` blocks, innermost first.
 *
 * CodeRabbit puts analysis chains and static-analysis evidence in collapsed
 * blocks, some of them ahead of a finding's title.
 *
 * @param {string} text - comment text.
 * @returns {string} the text without collapsed blocks.
 */
function withoutDetails(text) {
  let current = text
  let previous
  while (previous !== current) {
    previous = current
    current = current.replaceAll(/<details>(?:(?!<details>)[\s\S])*?<\/details>/gu, '')
  }
  return current
}

/**
 * Reduce a comment body to its visible, non-empty lines.
 *
 * @param {string} body - an inline review comment.
 * @returns {string[]} the trimmed visible lines.
 */
function visibleLines(body) {
  const text = withoutDetails(body.replaceAll(/<!--[\s\S]*?-->/gu, ''))
    .replaceAll(/<picture>[\s\S]*?<\/picture>/gu, '')
    .replaceAll(/<[^>]+>/gu, '')
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

/**
 * @typedef {object} FindingHeader The classification CodeRabbit gives a finding.
 * @property {string | null} severity `critical`, `major`, `minor` or `trivial`.
 * @property {string | null} category For example `Functional Correctness`.
 * @property {string | null} effort For example `Quick win`.
 * @property {string} title The finding's one-line title.
 */

/**
 * Remove trailing full stops from a title.
 *
 * @param {string} title - the raw title.
 * @returns {string} the title without trailing full stops.
 */
function bareTitle(title) {
  return title.trim().replace(/\.+$/u, '')
}

/**
 * Parse a header written as `Severity · Category · Effort` and a bold title.
 *
 * @param {string[]} lines - the comment's visible lines.
 * @returns {FindingHeader | undefined} the header, or `undefined` when the
 *   comment does not use this format.
 */
function currentHeader(lines) {
  const index = lines.slice(0, 12).findIndex((line) => line.includes('·') && line.split('**').length > 4)
  if (index === -1) {
    return
  }
  const fields = [...lines[index].matchAll(/\*\*([^*]+)\*\*/gu)].map((match) => match[1].trim())
  const severity = fields.at(0)
  const titleLine = lines.slice(index + 1, index + 6).find((line) => /^\*\*.+?\*\*$/u.test(line))
  return {
    severity: severity ? severity.toLowerCase() : JSON_NULL,
    category: fields.at(1) ?? JSON_NULL,
    effort: fields.at(2) ?? JSON_NULL,
    title: titleLine ? bareTitle(titleLine.slice(2, -2)) : '',
  }
}

/**
 * Parse an inline finding's severity, category, effort, and title.
 *
 * Current comments open with `**Minor** · **Category** · **Effort**` and then
 * a bold title. Older comments name the severity in prose and give only a
 * title.
 *
 * @param {string} body - an inline review comment.
 * @returns {FindingHeader} the parsed header.
 */
export function parseFindingHeader(body) {
  const lines = visibleLines(body)
  const header = currentHeader(lines)
  if (header) {
    return header
  }
  const text = lines.join('\n')
  const severity = /(?<![a-z])(critical|major|minor|trivial)(?![a-z])/iu.exec(text.slice(0, 400))
  const bold = /^\*\*(.+?)\*\*\s*$/mu.exec(text)
  return {
    severity: severity ? severity[1].toLowerCase() : JSON_NULL,
    category: JSON_NULL,
    effort: JSON_NULL,
    title: bold ? bareTitle(bold[1]) : (lines[0] ?? '').slice(0, 160),
  }
}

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
 * Name the tags that keep a round's commits reachable.
 *
 * @param {number} pr - the pull request number.
 * @returns {CommitRange} the full tag ref names for the two commits.
 */
export function roundTags(pr) {
  return {
    base: `refs/tags/dakar-eval/pr-${pr}-base`,
    head: `refs/tags/dakar-eval/pr-${pr}-head`,
  }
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
 * @typedef {object} ReviewSummary The parts of a review that select a round.
 * @property {string | null} login The reviewer's login.
 * @property {string} submittedAt When the review was submitted.
 * @property {string | null} commit The commit the review was submitted
 *   against, or `null` when GitHub recorded none.
 */

/**
 * Pick a reviewer's first review that recorded a commit.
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
 * @typedef {object} ReviewComment An inline comment attached to a review.
 * @property {number} id The comment's database identifier.
 * @property {string} url The comment's URL.
 * @property {string} path The file the comment is anchored to.
 * @property {number | null} startLine The first line of a multi-line anchor.
 * @property {number | null} line The anchored line.
 * @property {string} body The comment's Markdown body.
 * @property {boolean} isReply Whether the comment replies to an earlier thread.
 */

/**
 * Turn a review's inline comments into the round's findings.
 *
 * GitHub attaches CodeRabbit's replies to earlier threads to the review that
 * posted them, so replies are excluded: they answer other findings rather
 * than raise new ones.
 *
 * @param {ReviewComment[]} comments - the review's inline comments.
 * @returns {object[]} one finding per top-level comment, with its header.
 */
export function roundFindings(comments) {
  return comments
    .filter((comment) => !comment.isReply)
    .map((comment) => ({
      id: comment.id,
      url: comment.url,
      path: comment.path,
      startLine: comment.startLine,
      line: comment.line,
      ...parseFindingHeader(comment.body),
    }))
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
 */
export function pinCorpusEntry(corpus, entry) {
  const index = corpus.findIndex((existing) => existing.repo === entry.repo && existing.pr === entry.pr)
  if (index === -1) {
    return [...corpus, entry]
  }
  if (!corpus[index].tier.startsWith('cr-round-')) {
    throw new Error(`${entry.repo}#${entry.pr} is already pinned under tier ${corpus[index].tier}`)
  }
  return corpus.with(index, entry)
}

/**
 * @typedef {object} TagAction What to do with one round tag.
 * @property {string} name The full tag ref name.
 * @property {string} oid The commit the tag must point at.
 * @property {string} action `create` when the tag is missing, `exists` when it
 *   already points at the commit.
 */

/**
 * Plan the tags for a round against the tags that already exist.
 *
 * @param {[string, string][]} wanted - tag ref names and the commits they must name.
 * @param {Map<string, string>} existing - existing tags, by full ref name.
 * @returns {TagAction[]} one action per wanted tag.
 * @throws {Error} when a tag already points at a different commit; moving it
 *   would silently change what an earlier record pinned.
 */
export function planTags(wanted, existing) {
  return wanted.map(([name, oid]) => {
    const current = existing.get(name)
    if (current !== undefined && current !== oid) {
      throw new Error(`${name} already points at ${current}, not ${oid}`)
    }
    return { name, oid, action: current === undefined ? 'create' : 'exists' }
  })
}

/**
 * Translate a GitHub Actions filter pattern into a regular expression.
 *
 * `*` matches within one path segment and `**` across segments; `?`, `+` and
 * character classes keep their regular-expression meaning, as GitHub's
 * filter syntax gives them.
 *
 * @param {string} pattern - a branch or tag filter pattern.
 * @returns {RegExp} an anchored expression for the pattern.
 */
function filterExpression(pattern) {
  let source = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]
    if (pattern.startsWith('**', index)) {
      source += '.*'
      index += 1
    } else if (character === '*') {
      source += '[^/]*'
    } else if ('?+[]'.includes(character)) {
      source += character
    } else {
      source += character.replaceAll(/[$().\\^{|}]/gu, String.raw`\$&`)
    }
  }
  return new RegExp(`^${source}$`, 'u')
}

/**
 * Decide whether a list of filter patterns selects a ref name.
 *
 * Patterns apply in order; a `!` pattern removes a ref that earlier patterns
 * selected.
 *
 * @param {string | string[]} patterns - the filter's patterns.
 * @param {string} name - the tag or branch name.
 * @returns {boolean} whether the ref is selected.
 */
export function filterSelects(patterns, name) {
  let selected = false
  for (const pattern of [patterns].flat().map(String)) {
    const negated = pattern.startsWith('!')
    if (filterExpression(negated ? pattern.slice(1) : pattern).test(name)) {
      selected = !negated
    }
  }
  return selected
}

/**
 * Read a workflow's event map, however its `on` key was written.
 *
 * @param {object} workflow - a parsed workflow file.
 * @returns {Record<string, unknown>} events by name, with `null` settings for
 *   events given without configuration.
 */
function workflowEvents(workflow) {
  // YAML 1.1 reads an unquoted `on` key as the boolean true.
  const on = workflow.on ?? workflow.true
  if (on === undefined || on === JSON_NULL) {
    return {}
  }
  if (Array.isArray(on)) {
    return Object.fromEntries(on.map((name) => [String(name), JSON_NULL]))
  }
  return Object(on) === on ? on : { [String(on)]: JSON_NULL }
}

/**
 * Explain whether a `push` event configuration runs on a tag.
 *
 * @param {Record<string, unknown> | null} push - the `push` event settings.
 * @param {string} tag - the tag name, without `refs/tags/`.
 * @returns {string | undefined} why the tag triggers the workflow, or
 *   `undefined` when it does not.
 */
function pushTrigger(push, tag) {
  const settings = push ?? {}
  if (settings.tags !== undefined) {
    return filterSelects(settings.tags, tag) ? `push tags filter selects ${tag}` : undefined
  }
  if (settings['tags-ignore'] !== undefined) {
    return filterSelects(settings['tags-ignore'], tag) ? undefined : `push tags-ignore does not exclude ${tag}`
  }
  const hasBranchFilter = settings.branches !== undefined || settings['branches-ignore'] !== undefined
  return hasBranchFilter ? undefined : 'push has no branch or tag filter, so every tag triggers it'
}

/**
 * Explain whether creating a tag would trigger a workflow.
 *
 * Creating a tag fires both `push` and `create`, so both are checked.
 *
 * @param {object} workflow - a parsed workflow file.
 * @param {string} tag - the tag name, without `refs/tags/`.
 * @returns {string[]} the reasons the tag would trigger the workflow; empty
 *   when it would not.
 */
export function tagTriggerReasons(workflow, tag) {
  const events = workflowEvents(workflow)
  const reasons = []
  if (Object.hasOwn(events, 'create')) {
    reasons.push('create runs on every tag creation')
  }
  if (Object.hasOwn(events, 'push')) {
    const reason = pushTrigger(events.push, tag)
    if (reason) {
      reasons.push(reason)
    }
  }
  return reasons
}

/**
 * Describe the pre-merge checks that did not pass.
 *
 * @param {PremergeCheck[]} checks - a round's checks.
 * @returns {string} for example `14 (2 failed, 1 warning)`.
 */
function checkSummary(checks) {
  const counts = new Map()
  for (const { status } of checks.filter((check) => check.status !== 'passed')) {
    counts.set(status, (counts.get(status) ?? 0) + 1)
  }
  const parts = [...counts]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([status, count]) => `${count} ${status}`)
  return `${checks.length} (${parts.length > 0 ? parts.join(', ') : 'none'})`
}

/**
 * Order records by size tier, then repository, then pull request.
 *
 * @param {object[]} records - round records.
 * @returns {object[]} the records in table order.
 */
export function orderRecords(records) {
  const tierIndex = new Map(SIZE_TIERS.map(([name], index) => [name, index]))
  return records.toSorted(
    (left, right) =>
      tierIndex.get(left.round.sizeTier) - tierIndex.get(right.round.sizeTier) ||
      left.repo.localeCompare(right.repo) ||
      left.pr - right.pr,
  )
}

/**
 * Render the round table for `evals/coderabbit-rounds/README.md`.
 *
 * @param {object[]} records - round records, in any order.
 * @returns {string} a Markdown table, ending with a newline.
 */
export function renderRoundsTable(records) {
  const header = ['Round', 'Size', 'Toolchain', 'Files', 'Findings', 'Pre-merge checks (not passed)', 'Head']
  const rows = orderRecords(records).map((record) => [
    `\`${record.repo}#${record.pr}\``,
    record.round.sizeTier,
    record.round.toolchain,
    String(record.round.changedFiles),
    String(record.coderabbit.findings.length),
    checkSummary(record.coderabbit.premergeChecks),
    `\`${record.round.head.slice(0, 8)}\``,
  ])
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)))
  const line = (cells) => `| ${cells.map((cell, column) => cell.padEnd(widths[column])).join(' | ')} |`
  const separator = `| ${widths.map((width) => '-'.repeat(width)).join(' | ')} |`
  return `${[line(header), separator, ...rows.map((row) => line(row))].join('\n')}\n`
}
