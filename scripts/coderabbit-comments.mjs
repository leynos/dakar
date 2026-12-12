/**
 * Parse the text CodeRabbit writes: the pre-merge table of its summary comment
 * and the header of each inline finding.
 *
 * Everything here is a pure function of comment text, so each CodeRabbit
 * format can be pinned from fixtures. This module changes when CodeRabbit
 * changes how it writes those comments; choosing which revision or review to
 * read lives in `scripts/coderabbit-round-record.mjs`, and which pull requests
 * qualify for the corpus in `scripts/coderabbit-corpus.mjs`.
 *
 * @module
 */

/** JSON `null`, written into records for absent values. */
const JSON_NULL = JSON.parse('null')

/** Login of the account CodeRabbit posts reviews and comments as. */
export const CODERABBIT_LOGIN = 'coderabbitai'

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
 * Normalize a check's name so the table and the "Full details" section agree.
 *
 * Only Markdown that formats the name is removed: wrapping emphasis, bold
 * markers and code spans. Underscores inside a name such as `unit_tests` are
 * literal and stay.
 *
 * @param {string} text - a check's name as written in the table or a summary.
 * @returns {string} the name without formatting delimiters.
 */
function checkName(text) {
  let name = text.trim()
  let previous
  while (previous !== name) {
    previous = name
    name = name.replace(/^(\*\*|__|\*|_|`)(.+)\1$/u, '$2').trim()
  }
  return name.replaceAll(/\*\*|`/gu, '')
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
  // A backslash-escaped pipe is cell text, not a boundary; the backslash is kept.
  const cells = match[1].split(/(?<!\\)\|/u).map((cell) => cell.trim())
  const [first, statusCell, explanationCell] = cells
  if (cells.length < 2 || isHeadingCell(first)) {
    return
  }
  const status = cellStatus(statusCell)
  if (!status) {
    return
  }
  const explanation = explanationCell ? explanationCell.replaceAll(/<[^>]+>/gu, '').trim() : ''
  return { name: checkName(first), status, explanation }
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
    details.set(checkName(match[1]), {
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
 * A Markdown heading that is not part of the pre-merge section. Older
 * summaries group the checks under headings such as `### ❌ Failed checks`, so
 * headings that speak of checks or their statuses do not end the section.
 */
const NON_CHECK_HEADING = /^#{1,6}\s(?!.*(?:checks?|passed|failed|warning|inconclusive|skipped|error))/imu

/**
 * Cut a revision down to its pre-merge section.
 *
 * The section ends at CodeRabbit's end-of-section marker, at the tips
 * footer, or at the first heading that is not about the checks, whichever
 * comes first, so that a table elsewhere in the comment is never read as a
 * check.
 *
 * @param {string} body - one summary-comment revision.
 * @param {number} start - where the section begins.
 * @returns {string} the text of the section.
 */
function premergeSection(body, start) {
  const rest = body.slice(start)
  const ends = [
    rest.indexOf('<!-- pre_merge_checks_walkthrough_end -->'),
    rest.indexOf('<!-- tips_start -->'),
    rest.search(NON_CHECK_HEADING),
  ].filter((index) => index !== -1)
  return ends.length === 0 ? rest : rest.slice(0, Math.min(...ends))
}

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
  for (const line of premergeSection(body, start).split('\n')) {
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

/** Severity words CodeRabbit uses, from most to least serious. */
const SEVERITIES = new Set(['critical', 'major', 'minor', 'trivial'])

/** A line of three or more bold fields separated by pipes. */
const PIPE_HEADER = /^\*\*[^*]+\*\*(?:\s*\|\s*\*\*[^*]+\*\*){2,}$/u

/**
 * Read the bold fields of a header line, without their emoji decoration.
 *
 * @param {string} line - a header line.
 * @returns {string[]} the fields, trimmed, without leading symbols.
 */
function headerFields(line) {
  return [...line.matchAll(/\*\*([^*]+)\*\*/gu)].map((match) => match[1].replace(/^[^\p{L}\p{N}]+/u, '').trim())
}

/**
 * Parse the fields of a `Category | Severity | Effort` header, which carries
 * its severity in the middle.
 *
 * @param {string} line - the header line.
 * @returns {string[] | undefined} severity, category, and effort, or
 *   `undefined` when no field names a severity.
 */
function pipeFields(line) {
  const fields = headerFields(line)
  const at = fields.findIndex((field) => SEVERITIES.has(field.toLowerCase()))
  return at === -1 ? undefined : [fields[at], ...fields.filter((_, index) => index !== at)]
}

/**
 * Read the fields of one header line in either format.
 *
 * @param {string} line - a visible line of the comment.
 * @returns {string[] | undefined} severity, category, and effort, or
 *   `undefined` when the line is not a header.
 */
function fieldsOf(line) {
  if (line.includes('·') && line.split('**').length > 4) {
    return headerFields(line)
  }
  return PIPE_HEADER.test(line) ? pipeFields(line) : undefined
}

/**
 * Find a finding's header line and read its fields.
 *
 * @param {string[]} lines - the comment's visible lines.
 * @returns {{ index: number, fields: string[] } | undefined} where the header
 *   is and its fields as severity, category, effort; `undefined` when the
 *   comment uses neither header format.
 */
function findHeader(lines) {
  const index = lines.slice(0, 12).findIndex((line) => fieldsOf(line) !== undefined)
  return index === -1 ? undefined : { index, fields: fieldsOf(lines[index]) }
}

/**
 * Parse a header written as `Severity · Category · Effort` or as
 * `Category | Severity | Effort`, followed by a bold title.
 *
 * @param {string[]} lines - the comment's visible lines.
 * @returns {FindingHeader | undefined} the header, or `undefined` when the
 *   comment does not use either format.
 */
function currentHeader(lines) {
  const found = findHeader(lines)
  if (!found) {
    return
  }
  const severity = found.fields.at(0)
  const titleLine = lines.slice(found.index + 1, found.index + 6).find((line) => /^\*\*.+?\*\*$/u.test(line))
  return {
    severity: severity ? severity.toLowerCase() : JSON_NULL,
    category: found.fields.at(1) ?? JSON_NULL,
    effort: found.fields.at(2) ?? JSON_NULL,
    title: titleLine ? bareTitle(titleLine.slice(2, -2)) : '',
  }
}

/**
 * Parse an inline finding's severity, category, effort, and title.
 *
 * Current comments open with `**Minor** · **Category** · **Effort**` or
 * `**Category** | **Minor** | **Effort**`, each field optionally prefixed
 * with an emoji, and then a bold title. Older comments name the severity in prose and give only a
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
 * @typedef {object} DiscussionComment A comment in a pull request's discussion.
 * @property {string} id The comment's GraphQL node identifier.
 * @property {number} databaseId The comment's database identifier.
 * @property {string} url The comment's URL.
 * @property {string | null} login The author's login.
 * @property {string} body The comment's Markdown body.
 */

/**
 * Find CodeRabbit's summary comment among a pull request's discussion comments.
 *
 * The caller must pass every comment: a summary that follows many other
 * comments is still the summary.
 *
 * @param {DiscussionComment[]} comments - every discussion comment.
 * @returns {DiscussionComment | undefined} the summary comment.
 */
export function findSummaryComment(comments) {
  return comments.find((comment) => comment.login === CODERABBIT_LOGIN && comment.body.includes('summarize by coderabbit'))
}
