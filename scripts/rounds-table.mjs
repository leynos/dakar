/**
 * Render the round table in `evals/coderabbit-rounds/README.md`.
 *
 * This module owns how recorded rounds are ordered and tabulated for readers.
 * It changes when the README's table layout changes, and is pure so the
 * committed table can be regenerated and compared in tests.
 *
 * @module
 */

import { SIZE_TIERS } from './coderabbit-corpus.mjs'

const TABLE_START = '<!-- rounds-table:start -->'
const TABLE_END = '<!-- rounds-table:end -->'

/**
 * @typedef {import('./coderabbit-comments.mjs').PremergeCheck} PremergeCheck
 */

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

/**
 * Rewrite the round table between its markers in the README.
 *
 * @param {string} readme - the README text.
 * @param {object[]} records - every round record.
 * @returns {string} the README with a regenerated table.
 * @throws {Error} when the README lacks the table markers.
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
