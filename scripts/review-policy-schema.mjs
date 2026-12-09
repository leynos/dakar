/**
 * Validate review policy documents against Dakar's published JSON Schema.
 *
 * `schemas/dakar-review-policy.schema.json` is the single source of truth for
 * the policy file format, and it is a superset of the CodeRabbit v2 schema.
 * This module converts it into a Zod validator with `z.fromJSONSchema`, so
 * the host validates exactly what editors and `make review-rules` validate.
 * Zod cannot convert the schema's root `not` keyword, which forbids custom
 * checks in both supported locations; that one rule is enforced here instead.
 * `tests/review-policy-schema.test.mjs` runs a shared fixture corpus through
 * this validator, and `make review-schema-fixtures` runs the same corpus
 * through the JSON Schema, to keep the two in step.
 *
 * Diagnostics name the offending field and the expected shape. They never
 * echo the rejected value, which may contain credentials.
 *
 * @module
 */

import * as z from 'zod'
import policySchemaDocument from '../schemas/dakar-review-policy.schema.json' with { type: 'json' }

/** Root keywords Zod cannot convert; each is enforced by this module. */
const HOST_ENFORCED_KEYWORDS = new Set(['not'])

const policyDocumentSchema = z.fromJSONSchema(Object.fromEntries(
  Object.entries(policySchemaDocument).filter(([keyword]) => !HOST_ENFORCED_KEYWORDS.has(keyword)),
))

const reviewsProperties = policySchemaDocument.properties.reviews.properties
const customCheckProperties = policySchemaDocument.$defs.customCheck.properties

/**
 * Defaults that the schema records for omitted fields.
 *
 * The host applies them during normalization, because a JSON Schema
 * `default` is only an annotation and a parent mapping may itself be absent.
 */
export const POLICY_DEFAULTS = Object.freeze({
  /** Review language applied when `language` is omitted. */
  language: policySchemaDocument.properties.language.default,
  /** Review profile applied when `reviews.profile` is omitted. */
  profile: reviewsProperties.profile.default,
  /** Enforcement mode applied when a custom check omits `mode`. */
  mode: customCheckProperties.mode.default,
})

/** Lists the keys a schema node declares under `properties`. */
function declaredKeys(node) {
  return new Set(Object.keys(node.properties))
}

/**
 * Supported keys at each open level of the document, keyed by dotted path.
 *
 * Keys outside these sets are valid but unsupported, and are reported as
 * ignored. Item shapes are closed by the schema, so they need no entry.
 */
export const SUPPORTED_KEYS = new Map([
  ['', declaredKeys(policySchemaDocument)],
  ['reviews', declaredKeys(policySchemaDocument.properties.reviews)],
  ['reviews.pre_merge_checks', declaredKeys(reviewsProperties.pre_merge_checks)],
  ['pre_merge_checks', declaredKeys(policySchemaDocument.properties.pre_merge_checks)],
])

const mappingSchema = z.record(z.string(), z.unknown())

/**
 * Return the mapping at a dotted path, or an empty mapping when any step is
 * absent or not a mapping.
 *
 * @param {unknown} document - parsed YAML document.
 * @param {string} dottedPath - path of keys, or `''` for the document itself.
 * @returns {Record<string, unknown>} the mapping found at the path.
 */
export function mappingAt(document, dottedPath) {
  let value = document
  for (const key of dottedPath === '' ? [] : dottedPath.split('.')) {
    const step = mappingSchema.safeParse(value)
    value = step.success ? step.data[key] : undefined
  }
  const found = mappingSchema.safeParse(value)
  return found.success ? found.data : {}
}

/** Tests whether the mapping at a dotted path defines `custom_checks`. */
function definesCustomChecks(document, dottedPath) {
  return Object.hasOwn(mappingAt(document, dottedPath), 'custom_checks')
}

/**
 * Report whether the raw document defines custom checks in both locations.
 *
 * The rule is presence-based on the file as written, so it inspects the raw
 * document rather than parsed output, which gains schema defaults.
 */
function definesBothCheckLocations(document) {
  return definesCustomChecks(document, 'pre_merge_checks') && definesCustomChecks(document, 'reviews.pre_merge_checks')
}

/** Formats a Zod issue path as a dotted field path with indexed sequences. */
function fieldPath(segments) {
  let field = ''
  for (const segment of segments) {
    if (Number.isInteger(segment)) field += `[${String(segment)}]`
    else field += field === '' ? String(segment) : `.${String(segment)}`
  }
  return field
}

/** Names the JSON type expected by an `invalid_type` issue in YAML terms. */
function expectedTypeDetail(issue) {
  const yamlNames = { object: 'a mapping', array: 'a sequence', string: 'a string' }
  return `expected ${yamlNames[issue.expected] ?? issue.expected}`
}

/** Describes an enumeration without listing very long value sets in full. */
function expectedValueDetail(issue) {
  return issue.values.length <= 10
    ? `expected one of ${issue.values.map((value) => JSON.stringify(value)).join(', ')}`
    : 'expected a supported value'
}

/** Describes a size bound for strings (code points) or sequences (items). */
function boundDetail(issue, comparison, limit) {
  const unit = issue.origin === 'array' ? 'item' : 'character'
  return `expected ${comparison} ${limit} ${unit}${limit === 1 ? '' : 's'}`
}

/**
 * Describes a pattern failure. Zod reports the pattern as a regular
 * expression literal; `/\S/` is the schema's non-blank rule.
 */
function formatDetail(issue) {
  return issue.pattern === String.raw`/\S/` ? 'expected a non-blank string' : `expected text matching ${issue.pattern}`
}

const ISSUE_DETAILS = Object.freeze({
  invalid_type: expectedTypeDetail,
  invalid_value: expectedValueDetail,
  too_small: (issue) => boundDetail(issue, 'at least', issue.minimum),
  too_big: (issue) => boundDetail(issue, 'at most', issue.maximum),
  invalid_format: formatDetail,
  unrecognized_keys: () => 'unsupported key',
})

/**
 * Translate a Zod issue into a field path and a value-free detail.
 *
 * @param {object} issue - first issue reported by the validator.
 * @returns {{ field: string, detail: string }} actionable diagnostic parts.
 */
function describeIssue(issue) {
  const segments = issue.code === 'unrecognized_keys' ? [...issue.path, issue.keys[0]] : issue.path
  const describe = ISSUE_DETAILS[issue.code]
  return {
    field: fieldPath(segments) || 'document',
    detail: describe ? describe(issue) : 'invalid value',
  }
}

/**
 * @typedef {object} ValidPolicyDocument A document that satisfies the schema.
 * @property {true} ok Marks a successful validation.
 * @property {object} value The validated document, with schema defaults applied.
 */
/**
 * @typedef {object} PolicyViolation The first schema violation in a document.
 * @property {false} ok Marks a failed validation.
 * @property {string} field Dotted path of the offending field, or `document` for the root.
 * @property {string} detail Expected shape, without the rejected value.
 */
/**
 * @typedef {ValidPolicyDocument | PolicyViolation} PolicyValidation Outcome
 * of validating a parsed policy document.
 */

/**
 * Validate a parsed YAML policy document against the published schema.
 *
 * @param {unknown} document - document produced by the safe YAML loader.
 * @returns {PolicyValidation} validated document or the first violation.
 */
export function validatePolicyDocument(document) {
  const parsed = policyDocumentSchema.safeParse(document)
  if (!parsed.success) return { ok: false, ...describeIssue(parsed.error.issues[0]) }
  if (definesBothCheckLocations(document)) {
    return {
      ok: false,
      field: 'pre_merge_checks.custom_checks',
      detail: 'cannot be combined with reviews.pre_merge_checks.custom_checks',
    }
  }
  return { ok: true, value: parsed.data }
}
