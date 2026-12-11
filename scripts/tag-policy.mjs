/**
 * Decide which dakar-eval tags a round needs and whether creating them could
 * run a workflow.
 *
 * This module owns the policy for the `refs/tags/dakar-eval/` tags that keep a
 * round's commits reachable: their names, the plan that creates only the
 * missing ones, and the reading of GitHub Actions `on:` filters that tells
 * whether creating a tag would trigger a workflow. It changes when GitHub's
 * filter rules or the tag scheme change, and is pure so every rule can be
 * tested from fixtures.
 *
 * @module
 */

/** JSON `null`, for absent workflow settings. */
const JSON_NULL = JSON.parse('null')

/**
 * @typedef {object} TagNames The two tags a round needs.
 * @property {string} base The full tag ref name for the round's base commit.
 * @property {string} head The full tag ref name for the round's head commit.
 */

/**
 * Name the tags that keep a round's commits reachable.
 *
 * @param {number} pr - the pull request number.
 * @returns {TagNames} the full tag ref names for the two commits.
 */
export function roundTags(pr) {
  return {
    base: `refs/tags/dakar-eval/pr-${pr}-base`,
    head: `refs/tags/dakar-eval/pr-${pr}-head`,
  }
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
