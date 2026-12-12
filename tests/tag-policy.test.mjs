/**
 * Pin the policy for the dakar-eval tags a round needs.
 *
 * The cases cover the tag names, planning which tags to create and refusing
 * to move one, GitHub Actions filter matching, and deciding whether creating
 * a tag would trigger a workflow through `push` or `create`. The module under
 * test is pure, so nothing here touches Git, the network, or the corpus.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { describe, test } from 'bun:test'
import fc from 'fast-check'
import { load as loadYaml } from 'js-yaml'

import { filterSelects, planTags, roundTags, tagTriggerReasons } from '../scripts/tag-policy.mjs'

describe('tag planning', () => {
  test('names the base and head tags of a round', () => {
    assert.deepEqual(roundTags(12), {
      base: 'refs/tags/dakar-eval/pr-12-base',
      head: 'refs/tags/dakar-eval/pr-12-head',
    })
  })

  test('plans missing tags for creation, keeps matching tags, and refuses a moved tag', () => {
    const wanted = [
      ['refs/tags/dakar-eval/pr-1-base', 'b'],
      ['refs/tags/dakar-eval/pr-1-head', 'h'],
    ]

    assert.deepEqual(planTags(wanted, new Map([['refs/tags/dakar-eval/pr-1-base', 'b']])), [
      { name: 'refs/tags/dakar-eval/pr-1-base', oid: 'b', action: 'exists' },
      { name: 'refs/tags/dakar-eval/pr-1-head', oid: 'h', action: 'create' },
    ])
    assert.throws(
      () => planTags(wanted, new Map([['refs/tags/dakar-eval/pr-1-head', 'x']])),
      /^Error: refs\/tags\/dakar-eval\/pr-1-head already points at x, not h$/u,
    )
  })
})

describe('tag triggers', () => {
  const tag = 'dakar-eval/pr-12-head'

  test.each([
    [['v*.*.*'], false],
    [['*'], false],
    [['**'], true],
    [['dakar-eval/*'], true],
    [['**', '!dakar-eval/**'], false],
    [['**[0-9]+.[0-9]+.[0-9]+*'], false],
    ['dakar-eval/pr-[0-9]+-head', true],
  ])('filter %j selects the tag: %s', (patterns, selected) => {
    assert.equal(filterSelects(patterns, tag), selected)
  })

  test('a literal pattern selects exactly its own name', () => {
    const name = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/u)
    fc.assert(fc.property(name, name, (pattern, ref) => filterSelects([pattern], ref) === (pattern === ref)))
  })

  test.each([
    ['on: create', ['create runs on every tag creation']],
    ['on: [push]', ['push has no branch or tag filter, so every tag triggers it']],
    ['on:\n  push:\n    branches: [main]', []],
    ['on:\n  push:\n    tags: ["v*"]', []],
    ['on:\n  push:\n    tags: ["**"]', [`push tags filter selects ${tag}`]],
    ['on:\n  push:\n    tags-ignore: ["v*"]', [`push tags-ignore does not exclude ${tag}`]],
    ['on:\n  pull_request:\n  workflow_dispatch:', []],
  ])('%s', (yaml, reasons) => {
    assert.deepEqual(tagTriggerReasons(loadYaml(yaml), tag), reasons)
  })
})
