/**
 * Send GraphQL documents to GitHub through `gh`, and follow connections to
 * their last page.
 *
 * This is the transport under `scripts/coderabbit-github.mjs`. It starts `gh
 * api graphql` with the caller's normal authentication, throws naming the
 * command when `gh` fails or GitHub returns errors, and keeps reads and
 * mutations in separately named functions. The `gh` executable is not
 * injected: the process boundary is the seam, because tests put a fake `gh`
 * first on `PATH`, so the real argument construction runs under test.
 *
 * @module
 */

import { spawnSync } from 'node:child_process'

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
export function graphqlMutation(mutation, variables) {
  return sendGraphql(mutation, variables)
}

/**
 * Return the cursor that follows a page of a connection.
 *
 * @param {{ pageInfo: { hasNextPage: boolean, endCursor: string | null } }} page - one page.
 * @returns {string | undefined} the cursor, or `undefined` on the last page.
 */
export function nextCursor(page) {
  return page.pageInfo.hasNextPage ? page.pageInfo.endCursor : undefined
}

/**
 * Complete a connection whose first page has been read, following its cursors.
 *
 * @param {{ nodes: object[], pageInfo: { hasNextPage: boolean, endCursor: string | null } }} first -
 *   the first page, as a larger query returned it.
 * @param {string} query - a query taking `$id` and `$after`.
 * @param {string} id - the node whose connection to continue.
 * @param {(data: object) => typeof first} select - picks the connection out of the response.
 * @returns {object[]} the nodes of every page, in order.
 * @throws {Error} when a request fails.
 */
export function followPages(first, query, id, select) {
  const nodes = [...first.nodes]
  let after = nextCursor(first)
  while (after) {
    const page = select(graphqlQuery(query, { id, after }))
    nodes.push(...page.nodes)
    after = nextCursor(page)
  }
  return nodes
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
export function readAllPages(query, id, select) {
  return followPages(select(graphqlQuery(query, { id })), query, id, select)
}
