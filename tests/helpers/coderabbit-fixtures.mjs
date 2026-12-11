/**
 * Build the pre-merge tables and summary revisions the CodeRabbit round tests
 * parse.
 *
 * These helpers render the shapes CodeRabbit writes into its summary comment
 * so the parser and window-selection tests share one description of them.
 *
 * @module
 */

/** A base commit for round-start markers. */
export const BASE = 'a'.repeat(40)
/** A reviewed head commit. */
export const HEAD = 'b'.repeat(40)
/** A commit pushed after the head. */
export const NEXT_HEAD = 'c'.repeat(40)

/** JSON `null`, for fields the records leave absent. */
export const JSON_NULL = JSON.parse('null')

/** A status image as CodeRabbit renders it in the pre-merge table. */
export const image = (status) =>
  `![${status}](https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-${status.toLowerCase()}.svg)`

/** A summary revision holding a pre-merge table with the given rows. */
export function tableRevision(rows, details = '') {
  const lines = rows.map(([name, status, text]) => `| ${name} | ${image(status)} | ${text} |`)
  return [
    '<strong>Pre-merge checks</strong>',
    '',
    '| Check name | Status | Explanation |',
    '| :--- | :---: | :--- |',
    ...lines,
    details,
  ].join('\n')
}

/** A summary revision marking the start of a round. */
export const startMarker = (base, head, carried = '') =>
  `Reviewing files that changed between ${base} and ${head}.\n${carried}`
