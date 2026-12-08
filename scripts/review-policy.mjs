/**
 * Parse and normalize Dakar review policy files.
 *
 * A policy file is CodeRabbit v2 YAML, optionally with Dakar extensions (see
 * `docs/review-policy-schema.md`). This module loads the YAML safely,
 * validates it through `review-policy-schema.mjs`, and reduces it to the
 * serializable normalized policy that the CLI passes to the ODW workflow and
 * to `deterministic-gates.mjs`. Configuration discovery and precedence belong
 * to `review-config.mjs`.
 *
 * Normalization follows CodeRabbit's semantics: an omitted `mode` means
 * `warning`, `mode: off` disables a check, and a check with neither
 * `instructions` nor `command` has no effect. Unsupported keys are retained
 * only as auditable ignored-key paths and cannot influence routing or
 * execution.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { JSON_SCHEMA, load as loadYaml } from 'js-yaml'
import * as z from 'zod'
import { mappingAt, POLICY_DEFAULTS, SUPPORTED_KEYS, validatePolicyDocument } from './review-policy-schema.mjs'

const V2_CHECKS_FIELD = 'reviews.pre_merge_checks.custom_checks'
const LEGACY_CHECKS_FIELD = 'pre_merge_checks.custom_checks'
const yamlErrorSchema = z.looseObject({
  mark: z.looseObject({ line: z.number(), column: z.number() }).optional(),
})

/** Builds an actionable configuration error naming both file and field. */
function policyError(configPath, field, detail) {
  return new Error(`${configPath}: invalid ${field}: ${detail}`)
}

/**
 * Describe malformed YAML without echoing source text into logs.
 *
 * js-yaml messages include the offending line, which may contain credentials.
 * Retain only one-based line and column coordinates when the parser supplies
 * them.
 */
function yamlErrorDetail(error) {
  const parsed = yamlErrorSchema.safeParse(error)
  const mark = parsed.success ? parsed.data.mark : undefined
  return mark !== undefined && Number.isInteger(mark.line) && Number.isInteger(mark.column)
    ? `could not parse at line ${mark.line + 1}, column ${mark.column + 1}`
    : 'could not parse'
}

/** Loads YAML with the JSON schema so no custom tags or timestamps are built. */
function loadPolicyDocument(source, configPath) {
  try {
    const document = loadYaml(source, { schema: JSON_SCHEMA })
    return document === undefined ? {} : document
  } catch (error) {
    throw policyError(configPath, 'YAML', yamlErrorDetail(error))
  }
}

/** Converts a human gate name into a stable identifier segment. */
function slug(value) {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('und')
    .replaceAll(/[^\p{L}\p{N}]+/gu, '-')
    .replaceAll(/^-|-$/gu, '') || 'check'
}

/** Tests whether a string carries content beyond whitespace. */
function hasContent(value) {
  return value !== undefined && value.trim() !== ''
}

/**
 * Lists unsupported keys at every open level of the raw document.
 *
 * @param {object} document - validated raw document, before schema defaults.
 * @returns {string[]} sorted, de-duplicated dotted key paths.
 */
function ignoredKeyPaths(document) {
  const ignored = []
  for (const [prefix, supported] of SUPPORTED_KEYS) {
    for (const key of Object.keys(mappingAt(document, prefix))) {
      if (!supported.has(key)) ignored.push(prefix ? `${prefix}.${key}` : key)
    }
  }
  return [...new Set(ignored)].toSorted()
}

/**
 * Selects the custom-check list and the field it came from.
 *
 * The location is chosen from the raw document, because schema defaults give
 * the validated document an empty v2 list whenever `reviews.pre_merge_checks`
 * exists. The items are read from the validated document so that schema
 * defaults, such as `mode`, are applied. Validation has already rejected files
 * that define both locations.
 *
 * @param {object} document - raw document as written.
 * @param {object} validated - the same document after schema validation.
 * @returns {{ field: string, checks: object[] }} configured checks and their field.
 */
function customCheckSource(document, validated) {
  if (document.pre_merge_checks?.custom_checks !== undefined) {
    return { field: LEGACY_CHECKS_FIELD, checks: validated.pre_merge_checks.custom_checks }
  }
  return { field: V2_CHECKS_FIELD, checks: validated.reviews?.pre_merge_checks?.custom_checks ?? [] }
}

/** Tests whether a validated check can affect a review. */
function isActiveCheck(check) {
  const enabled = (check.mode ?? POLICY_DEFAULTS.mode) !== 'off'
  return enabled && (check.command !== undefined || check.instructions !== undefined)
}

/**
 * Normalizes one validated custom check, keeping its list position in the id.
 *
 * @param {object} check - validated custom-check item.
 * @param {number} index - zero-based position in the configured list.
 * @returns {object} normalized check for the workflow and gate runner.
 */
function normalizeCustomCheck(check, index) {
  const name = check.name ?? `Gate ${index + 1}`
  return Object.fromEntries([
    ['gateId', `gate-${String(index + 1).padStart(3, '0')}-${slug(name)}`],
    ['name', name],
    ['blocking', (check.mode ?? POLICY_DEFAULTS.mode) === 'error'],
    ['command', check.command],
    ['instructions', check.instructions],
  ].filter(([, value]) => value !== undefined))
}

/** Normalizes path instructions, dropping items that carry no guidance. */
function normalizePathInstructions(items) {
  return items.flatMap((item, index) => hasContent(item.instructions)
    ? [{ policyRef: `reviews.path_instructions[${index}]`, path: item.path, instructions: item.instructions }]
    : [])
}

/**
 * @typedef {object} ReviewPolicyReading Result of reading a policy file: the
 * normalized policy together with any non-fatal operator warnings.
 * @property {object} policy Normalized, serializable policy contract.
 * @property {string[]} warnings Non-fatal advice for the operator, such as use of a deprecated location.
 */

/**
 * Parse, validate, and normalize a policy file, reporting non-fatal warnings.
 *
 * @param {string} source - YAML source selected by configuration precedence.
 * @param {object} options - parse context.
 * @param {string} options.configPath - resolved path used in diagnostics.
 * @returns {ReviewPolicyReading} normalized policy and operator warnings.
 * @throws {Error} malformed YAML or a schema violation, naming the field.
 */
export function readReviewPolicy(source, { configPath }) {
  const document = loadPolicyDocument(source, configPath)
  const validation = validatePolicyDocument(document)
  if (!validation.ok) throw policyError(configPath, validation.field, validation.detail)
  const validated = validation.value
  const { field, checks } = customCheckSource(document, validated)
  const policy = Object.fromEntries([
    ['version', 1],
    ['language', validated.language ?? POLICY_DEFAULTS.language],
    ['toneInstructions', hasContent(validated.tone_instructions) ? validated.tone_instructions : undefined],
    ['profile', validated.reviews?.profile ?? POLICY_DEFAULTS.profile],
    ['pathInstructions', normalizePathInstructions(validated.reviews?.path_instructions ?? [])],
    ['customChecks', checks.flatMap((check, index) => isActiveCheck(check) ? [normalizeCustomCheck(check, index)] : [])],
    ['ignoredKeys', ignoredKeyPaths(document)],
  ].filter(([, value]) => value !== undefined))
  const warnings = field === LEGACY_CHECKS_FIELD
    ? [`${configPath}: ${LEGACY_CHECKS_FIELD} is deprecated; CodeRabbit v2 places custom checks under ${V2_CHECKS_FIELD}`]
    : []
  return { policy, warnings }
}

/**
 * Parse, validate, and normalize a policy file.
 *
 * @param {string} source - YAML source selected by configuration precedence.
 * @param {object} options - parse context.
 * @param {string} options.configPath - resolved path used in diagnostics.
 * @returns {object} normalized, serializable policy contract.
 * @throws {Error} malformed YAML or a schema violation, naming the field.
 */
export function parseReviewPolicy(source, options) {
  return readReviewPolicy(source, options).policy
}

/**
 * Read and normalize one resolved policy file.
 *
 * @param {string} configPath - resolved YAML path.
 * @returns {object} normalized, serializable policy contract.
 * @throws {Error} file I/O, malformed YAML, or a schema violation.
 */
export function loadReviewPolicy(configPath) {
  return parseReviewPolicy(readFileSync(configPath, 'utf8'), { configPath })
}
