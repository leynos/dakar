/**
 * Verify that the CLI's Zod policy validator agrees with the JSON Schema.
 *
 * `make review-schema-fixtures` runs `tests/fixtures/review-policy` through
 * `schemas/dakar-review-policy.schema.json` with check-jsonschema. These tests
 * run the same fixtures through `validatePolicyDocument`, so a change to either
 * validator that is not mirrored in the other fails one of the two gates.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'bun:test'
import fc from 'fast-check'
import { JSON_SCHEMA, load as loadYaml } from 'js-yaml'

import policySchemaDocument from '../schemas/dakar-review-policy.schema.json' with { type: 'json' }
import { validatePolicyDocument } from '../scripts/review-policy-schema.mjs'

const FIXTURES = new URL('fixtures/review-policy/', import.meta.url).pathname

/** Lists fixture documents in one corpus directory, parsed as the CLI parses them. */
function fixtures(kind) {
  const directory = join(FIXTURES, kind)
  return readdirSync(directory).filter((name) => name.endsWith('.yaml')).toSorted().map((name) => ({
    name,
    document: loadYaml(readFileSync(join(directory, name), 'utf8'), { schema: JSON_SCHEMA }),
  }))
}

/** Wraps one custom check in a document at the CodeRabbit v2 location. */
function withCheck(check) {
  return { reviews: { pre_merge_checks: { custom_checks: [check] } } }
}

for (const { name, document } of fixtures('accept')) {
  test(`the validator accepts ${name}`, () => {
    const result = validatePolicyDocument(document)
    assert.equal(result.ok, true, `${name} should validate: ${JSON.stringify(result)}`)
  })
}

for (const { name, document } of fixtures('reject')) {
  test(`the validator rejects ${name}`, () => {
    assert.equal(validatePolicyDocument(document).ok, false, `${name} should be rejected`)
  })
}

test('the only keyword enforced outside Zod is the both-locations rule', () => {
  // The validator re-implements this rule by hand. If the schema's `not`
  // changes, `definesBothCheckLocations` must change with it.
  assert.deepEqual(policySchemaDocument.not, {
    required: ['reviews', 'pre_merge_checks'],
    properties: {
      pre_merge_checks: { type: 'object', required: ['custom_checks'] },
      reviews: {
        type: 'object',
        required: ['pre_merge_checks'],
        properties: { pre_merge_checks: { type: 'object', required: ['custom_checks'] } },
      },
    },
  })
})

test('the both-locations rule depends on presence, not on schema defaults', () => {
  // The v2 `custom_checks` default must not count as a definition.
  const legacyWithV2Siblings = {
    pre_merge_checks: { custom_checks: [{ command: 'make test' }] },
    reviews: { pre_merge_checks: { title: { mode: 'error' } } },
  }
  assert.equal(validatePolicyDocument(legacyWithV2Siblings).ok, true)
})

test('violations name the field and never echo the rejected value', () => {
  const secret = 'sk-policy-secret-must-not-leak'
  for (const [document, field] of [
    [{ language: secret }, 'language'],
    [withCheck({ mode: secret }), 'reviews.pre_merge_checks.custom_checks[0].mode'],
    [withCheck({ name: secret.repeat(3) }), 'reviews.pre_merge_checks.custom_checks[0].name'],
    [withCheck({ [secret]: 'value' }), `reviews.pre_merge_checks.custom_checks[0].${secret}`],
  ]) {
    const result = validatePolicyDocument(document)
    assert.equal(result.ok, false)
    assert.equal(result.field, field)
    assert.ok(!result.detail.includes(secret), `detail for ${field} echoed the value: ${result.detail}`)
  }
})

test('violation details describe the expected shape', () => {
  for (const [document, field, detail] of [
    [[], 'document', 'expected a mapping'],
    [{ reviews: 'wrong' }, 'reviews', 'expected a mapping'],
    [{ reviews: { path_instructions: 'wrong' } }, 'reviews.path_instructions', 'expected a sequence'],
    [withCheck({ mode: 'fatal' }), 'reviews.pre_merge_checks.custom_checks[0].mode', 'expected one of "off", "warning", "error"'],
    [withCheck({ name: '' }), 'reviews.pre_merge_checks.custom_checks[0].name', 'expected at least 1 character'],
    [withCheck({ command: ' ' }), 'reviews.pre_merge_checks.custom_checks[0].command', 'expected a non-blank string'],
    [{ tone_instructions: 'a'.repeat(251) }, 'tone_instructions', 'expected at most 250 characters'],
    [withCheck({ instruction: 'x' }), 'reviews.pre_merge_checks.custom_checks[0].instruction', 'unsupported key'],
  ]) {
    assert.deepEqual(validatePolicyDocument(document), { ok: false, field, detail })
  }
})

test('a command is valid exactly when trimming leaves content', () => {
  // The specification defines blank as what String.prototype.trim removes.
  const unit = fc.constantFrom(' ', '\t', '\n', '\r', '\v', '\f', ' ', ' ', ' ', '﻿', '\u001c', 'a', '😀')
  fc.assert(fc.property(fc.string({ unit, maxLength: 8 }), (command) => {
    assert.equal(validatePolicyDocument(withCheck({ command })).ok, command.trim() !== '')
  }))
})
