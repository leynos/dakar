# Dakar review policy schema

Status: implemented (GitHub issue #37).

This specification defines the Dakar review policy file, the YAML document that
Dakar reads to shape a review. It covers the subset of CodeRabbit's v2
configuration format that Dakar honours, plus the Dakar-specific keys that v2
does not define. The primary audience is the implementer of the JSON Schema
that validates the file, and the authors of policy files. "Changes from the
earlier parser" records how adopting this contract changed Dakar's behaviour.

## Scope

- The schema validates the document after YAML parsing. Dakar parses with the
  JSON schema of js-yaml, so parsed values are mappings, sequences, strings,
  numbers, booleans, or null. YAML tags are not constructed.
- The schema validates the file, not the normalized policy that Dakar passes to
  the workflow.
- File discovery, precedence, and execution semantics belong to the user's guide
  (`docs/users-guide.md`). This document does not repeat them.

## Document-level rules

- An empty document is treated as an empty mapping.
- The document root must be a mapping.
- A key whose value is null counts as present. Null is rejected for every
  supported field.
- Keys are matched exactly, including case.

## CodeRabbit compatibility

CodeRabbit's v2 format is the reference for every field in this contract. A
policy file maintained for CodeRabbit must be usable by Dakar unchanged until
the repository cuts over to Dakar. The contract therefore follows two rules:

- Within the supported subset, the contract accepts every value that
  CodeRabbit v2 accepts and gives it the meaning CodeRabbit gives it, including
  CodeRabbit's defaults. Where Dakar's parser is stricter or behaves
  differently, the parser changes; Table 5 lists those changes.
- Dakar extensions are additions only. They never change the meaning of a v2
  field. A file that uses an extension is valid under this contract but invalid
  under CodeRabbit's published v2 schema, so a file shared with CodeRabbit must
  not use extensions. `make review-rules` validates the bundled policy against
  CodeRabbit's schema and so enforces this rule for it.

## Supported CodeRabbit v2 fields

Dakar reads the fields in Table 1. The "Omitted" column states what Dakar does
when a key is absent; it matches the CodeRabbit v2 default.

_Table 1: Supported CodeRabbit v2 fields._

| Field                                    | JSON type | Accepted values and limits                      | Omitted          |
| ---------------------------------------- | --------- | ----------------------------------------------- | ---------------- |
| `language`                               | string    | One of the codes in Appendix A, matched exactly | `en-US`          |
| `tone_instructions`                      | string    | At most 250 characters; may be empty            | No tone guidance |
| `reviews.profile`                        | string    | `quiet`, `chill`, or `assertive`                | `chill`          |
| `reviews.path_instructions`              | array     | Items as in Table 2; no item limit              | Empty list       |
| `reviews.pre_merge_checks.custom_checks` | array     | Items as in Table 3; at most 50 items           | Empty list       |

An empty `tone_instructions` string gives no tone guidance, as when the key is
omitted.

### Path instruction items

Each item in `reviews.path_instructions` is an object. Both keys are required.

_Table 2: Keys of a path instruction item._

| Key            | JSON type | Required | Accepted values and limits    |
| -------------- | --------- | -------- | ----------------------------- |
| `path`         | string    | Yes      | Glob pattern; no length limit |
| `instructions` | string    | Yes      | At most 20000 characters      |

An item whose `instructions` value is empty or blank contributes no guidance.

### Custom check items

Each item in `custom_checks` is an object. Table 3 applies in both the v2
location and the legacy location described below. Every key is optional.

_Table 3: Keys of a custom check item._

| Key            | JSON type | Accepted values and limits   | Dakar behaviour                                                                |
| -------------- | --------- | ---------------------------- | ------------------------------------------------------------------------------ |
| `name`         | string    | 1 to 50 characters           | When absent, the check is named `Gate N`, where N is its 1-based list position |
| `mode`         | string    | `off`, `warning`, or `error` | When absent, `warning`. `off` disables the check; `error` marks it as blocking |
| `instructions` | string    | 1 to 10000 characters        | Natural-language guidance for the review model                                 |
| `command`      | string    | Non-blank; no length limit   | Shell command run as a deterministic gate; Dakar extension                     |

A check with `mode: off` is neither run nor shown to a review model. A check
with neither `instructions` nor `command` is valid, as in CodeRabbit v2, and
has no effect.

## Dakar extensions

### The `command` key

A custom check may set `command`, a shell command that Dakar runs as a
deterministic gate in the reviewed repository. Commands run in list order
before the workflow starts. The user's guide defines result handling,
redaction, and the trust rules for repository-local configuration. This
contract requires only a non-blank string. It sets no length limit and does not
inspect the command. Commands must not embed credentials. The user's guide
states this requirement, and the schema cannot check it.

CodeRabbit v2 defines no executable check key. A file that uses `command`
therefore fails validation against CodeRabbit's published v2 schema. While a
policy file is still shared with CodeRabbit, executable gates need a home
outside that file; issue #37 tracks the choice.

```yaml
reviews:
  pre_merge_checks:
    custom_checks:
      - name: Test
        mode: error
        command: make test
      - name: Advisory analysis
        mode: warning
        command: make advisory
```

### The legacy root location

Dakar's parser currently reads custom checks from a root-level
`pre_merge_checks` mapping. CodeRabbit v2 defines this block only under
`reviews`, so the root location is a deprecated Dakar form. It remains accepted
so that existing files keep working. It uses the item shape and limits in Table
3, and it is invalid under CodeRabbit's schema.

- A file must not define `custom_checks` in both locations. The rule applies to
  the presence of the key, so a file that sets it in both places is invalid
  even when one list is empty.
- New policy files should use `reviews.pre_merge_checks.custom_checks`.
- This specification sets no removal date for the legacy location.

## Openness

Dakar ignores many CodeRabbit settings, such as `chat`, `knowledge_base`,
`reviews.tools`, and `reviews.pre_merge_checks.title`. The contract therefore
leaves unspecified keys unconstrained at the levels that hold them, and closes
the item shapes so that a misspelt key fails rather than passing silently.
CodeRabbit v2 closes the same item shapes, so closing them rejects nothing that
CodeRabbit accepts.

_Table 4: Openness by level._

| Level                              | Unspecified keys         | Specified keys                                                        |
| ---------------------------------- | ------------------------ | --------------------------------------------------------------------- |
| Root                               | Allowed, not constrained | `language`, `tone_instructions`, `reviews`, legacy `pre_merge_checks` |
| `reviews`                          | Allowed, not constrained | `profile`, `path_instructions`, `pre_merge_checks`                    |
| `reviews.pre_merge_checks`         | Allowed, not constrained | `custom_checks`                                                       |
| Root `pre_merge_checks` (legacy)   | Allowed, not constrained | `custom_checks`                                                       |
| Path instruction item              | Rejected                 | `path`, `instructions`                                                |
| Custom check item, either location | Rejected                 | `name`, `mode`, `instructions`, `command`                             |

Unspecified keys at open levels are not validated. Dakar reports them in the
ignored-keys list by dotted path, as it does today, for example
`reviews.pre_merge_checks.title`. A rejected key in a closed item produces an
error that names the configuration path and the field, as the user's guide
requires for other invalid fields.

Specified keys keep their types wherever they appear. The legacy and v2
locations share one item definition, so a `mode` value outside `off`,
`warning`, and `error` fails in either location.

## Value rules

- Length limits count Unicode code points, as JSON Schema `minLength` and
  `maxLength` do. Apart from `command`, no field is checked for blank content.
- A `command` is non-blank when it contains at least one character that is not
  whitespace. Whitespace is the set that `String.prototype.trim` removes.
- Validation does not alter values. Leading and trailing spaces are kept.
- Enumerated values match exactly and are case-sensitive.
- Duplicate `name` values are not rejected. Gate identifiers include the list
  position, so duplicates do not collide.

## Implementation notes

- Target JSON Schema draft 2020-12, with `$schema` set to
  `https://json-schema.org/draft/2020-12/schema`.
- Write the schema to `schemas/dakar-review-policy.schema.json`. This
  specification defines no public `$id`.
- Every property must carry a `description` written from this specification.
  Each description states what Dakar does with the field.
- Record the defaults in the "Omitted" column of Table 1 and the `mode` default
  in Table 3 as `default` annotations. JSON Schema does not apply them; the
  host does.
- Express the non-blank `command` rule with the pattern `\S`, unanchored. That
  pattern also rejects the empty string.
- Express the rule against defining `custom_checks` in both locations with a
  presence check on each location.
- Set `additionalProperties` to `false` on the path instruction item and the
  custom check item. Omit the keyword, or set it to `true`, on the open levels.
- The bundled example, `examples/df12-code-review.yaml`, must validate under
  this contract and under CodeRabbit's v2 schema.

## Changes from the earlier parser

`scripts/review-policy.mjs` implements this contract, validating through
`scripts/review-policy-schema.mjs`, which builds its validator from the JSON
Schema. Before issue #37, `parseReviewPolicy` lived in
`scripts/review-config.mjs` and diverged from the contract as Table 5 shows.
The table is kept as a record of the behaviour change.

_Table 5: Behaviour of the earlier parser and of this contract._

| Area                     | Earlier parser                                                      | Contract                                                                                                                        | Effect of the change                                               |
| ------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| v2 custom-check location | Not read. `reviews.pre_merge_checks` is reported as an ignored key. | `reviews.pre_merge_checks.custom_checks` is read and is the primary form.                                                       | Checks in this location, including commands, did not run before.   |
| Both locations present   | Only the legacy location is read. No conflict is detected.          | Rejected.                                                                                                                       | Files that use both locations fail validation.                     |
| `mode: off`              | Rejected as an invalid value.                                       | Accepted; the check is disabled.                                                                                                | CodeRabbit files that disable a check load.                        |
| `mode` default           | `error`.                                                            | `warning`.                                                                                                                      | Checks without a mode stop blocking.                               |
| Checks with no content   | Rejected unless `command` or `instructions` is set.                 | Accepted and inert.                                                                                                             | CodeRabbit files with placeholder checks load.                     |
| Blank strings            | Rejected for every supported string field.                          | Only `command` must be non-blank; other fields follow the v2 length limits.                                                     | CodeRabbit files with empty tone or path instructions load.        |
| `language` and `profile` | No default; any non-blank string.                                   | Enumerated values; defaults `en-US` and `chill`.                                                                                | Unsupported values fail; omitted values get CodeRabbit's defaults. |
| Unknown keys in items    | Reported as ignored keys.                                           | Rejected with a field-level error.                                                                                              | Misspelt item keys fail instead of being ignored.                  |
| Length and count limits  | Not enforced.                                                       | `tone_instructions` 250 characters; path `instructions` 20000; custom `name` 50; custom `instructions` 10000; 50 custom checks. | Oversized values fail.                                             |

The contract differs from CodeRabbit v2 only through the extensions: the
`command` key and the legacy root location.

## Open questions and gaps

- The deterministic runner executes only checks that have `command`. The user's
  guide does not say how a model-judged check with `mode: error` and no
  `command` blocks a merge. The contract records the mode, but this
  specification does not define enforcement for such checks.
- While a policy file is shared with CodeRabbit, it cannot carry `command`
  gates. Where those gates live until cut-over is undecided (issue #37).
- The schema does not validate `path` values as glob patterns. The user's guide
  states only that matching runs against normalized changed paths.
- No length limit is defined for `command`.

## Appendix A: Accepted `language` codes

Codes are matched exactly. The table lists them in the order of the accepted
set.

_Table 7: Accepted `language` codes, in order._

| 1st     | 2nd                          | 3rd            | 4th     |
| ------- | ---------------------------- | -------------- | ------- |
| `de`    | `de-DE`                      | `de-AT`        | `de-CH` |
| `en`    | `en-US`                      | `en-AU`        | `en-GB` |
| `en-CA` | `en-NZ`                      | `en-ZA`        | `es`    |
| `es-AR` | `fr`                         | `fr-CA`        | `fr-CH` |
| `fr-BE` | `nl`                         | `nl-BE`        | `pt-AO` |
| `pt`    | `pt-BR`                      | `pt-MZ`        | `pt-PT` |
| `ar`    | `ast-ES`                     | `ast`          | `be-BY` |
| `be`    | `br-FR`                      | `br`           | `ca-ES` |
| `ca`    | `ca-ES-valencia`             | `ca-ES-balear` | `da-DK` |
| `da`    | `de-DE-x-simple-language`    | `el-GR`        | `el`    |
| `eo`    | `fa`                         | `ga-IE`        | `ga`    |
| `gl-ES` | `gl`                         | `it`           | `ja-JP` |
| `ja`    | `km-KH`                      | `km`           | `ko-KR` |
| `ko`    | `pl-PL`                      | `pl`           | `ro-RO` |
| `ro`    | `ru-RU`                      | `ru`           | `sk-SK` |
| `sk`    | `sl-SI`                      | `sl`           | `sv`    |
| `ta-IN` | `ta`                         | `tl-PH`        | `tl`    |
| `tr`    | `uk-UA`                      | `uk`           | `zh-CN` |
| `zh`    | `zh-TW`                      | `crh-UA`       | `crh`   |
| `cs-CZ` | `cs`                         | `nb`           | `no`    |
| `nl-NL` | `de-DE-x-simple-language-DE` | `es-ES`        | `it-IT` |
| `fa-IR` | `sv-SE`                      | `de-LU`        | `fr-FR` |
| `bg-BG` | `bg`                         | `he-IL`        | `he`    |
| `hi-IN` | `hi`                         | `vi-VN`        | `vi`    |
| `th-TH` | `th`                         | `bn-BD`        | `bn`    |
