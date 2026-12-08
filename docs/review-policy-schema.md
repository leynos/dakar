# Dakar review policy schema

Status: draft, tracked in GitHub issue #37.

This specification defines the Dakar review policy file, the YAML document that
Dakar reads to shape a review. It covers the subset of CodeRabbit's v2
configuration format that Dakar honours, plus the Dakar-specific keys that v2
does not define. The primary audience is the implementer of the JSON Schema
that validates the file, and the authors of policy files. Differences between
this contract and the current parser are listed in "Divergences from the
current parser".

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

## Supported CodeRabbit v2 fields

Dakar reads the fields in Table 1. The "Omitted" column states what Dakar does
when a key is absent. Dakar applies none of the v2 default values to these
fields. Table 3 gives the omitted-key behaviour for custom check keys, which
differs from v2.

_Table 1: Supported CodeRabbit v2 fields._

| Field                                    | JSON type | Accepted values and limits                      | Omitted              |
| ---------------------------------------- | --------- | ----------------------------------------------- | -------------------- |
| `language`                               | string    | One of the codes in Appendix A, matched exactly | No language guidance |
| `tone_instructions`                      | string    | Non-blank; at most 250 characters               | No tone guidance     |
| `reviews.profile`                        | string    | `quiet`, `chill`, or `assertive`                | No profile guidance  |
| `reviews.path_instructions`              | array     | Items as in Table 2; no item limit              | Empty list           |
| `reviews.pre_merge_checks.custom_checks` | array     | Items as in Table 3; at most 50 items           | Empty list           |

### Path instruction items

Each item in `reviews.path_instructions` is an object. Both keys are required.

_Table 2: Keys of a path instruction item._

| Key            | JSON type | Required | Accepted values and limits              |
| -------------- | --------- | -------- | --------------------------------------- |
| `path`         | string    | Yes      | Non-blank glob pattern; no length limit |
| `instructions` | string    | Yes      | Non-blank; at most 20000 characters     |

### Custom check items

Each item in `custom_checks` is an object. Table 3 applies in both the v2
location and the legacy location described below.

_Table 3: Keys of a custom check item._

| Key            | JSON type | Required                          | Accepted values and limits          | Dakar behaviour                                                                |
| -------------- | --------- | --------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------ |
| `name`         | string    | No                                | Non-blank; at most 50 characters    | When absent, the check is named `Gate N`, where N is its 1-based list position |
| `mode`         | string    | No                                | `error` or `warning`                | When absent, the check is blocking, as with `error`                            |
| `instructions` | string    | Required if `command` absent      | Non-blank; at most 10000 characters | Natural-language guidance for the review model                                 |
| `command`      | string    | Required if `instructions` absent | Non-blank; no length limit          | Shell command run as a deterministic gate; Dakar extension                     |

## Dakar extensions

### The `command` key

A custom check may set `command`, a shell command that Dakar runs as a
deterministic gate in the reviewed repository. Commands run in list order
before the workflow starts. The user's guide defines result handling,
redaction, and the trust rules for repository-local configuration. This
contract requires only a non-blank string. It sets no length limit and does not
inspect the command. Commands must not embed credentials. The user's guide
states this requirement, and the schema cannot check it.

CodeRabbit v2 defines no executable check key. A file that uses `command` will
therefore fail validation against CodeRabbit's published v2 schema.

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
3.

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
locations share one item definition, so a `mode` value other than `error` or
`warning` fails in either location.

## Value rules

- A string is non-blank when it contains at least one character that is not
  whitespace. Whitespace is the set that `String.prototype.trim` removes. A
  blank string is rejected even when it satisfies its length limit.
- Validation does not alter values. Leading and trailing spaces are kept.
- Length limits count Unicode code points, as JSON Schema `maxLength` does.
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
- A non-blank string can be expressed with the pattern `\S`, unanchored. That
  pattern also rejects the empty string.
- Express the rule that a custom check needs `command`, `instructions`, or both
  with an alternative over required keys.
- Express the rule against defining `custom_checks` in both locations with a
  presence check on each location.
- Set `additionalProperties` to `false` on the path instruction item and the
  custom check item. Omit the keyword, or set it to `true`, on the open levels.
- JSON Schema does not apply defaults. The host applies the omitted-field
  behaviour in Tables 1 and 3.
- The bundled example, `examples/df12-code-review.yaml`, must validate under
  this contract. It uses only the `error` and `warning` modes, and it carries no
  `command` keys.

## Divergences from the current parser

The current parser is `parseReviewPolicy` in `scripts/review-config.mjs`. The
changes below belong to issue #37. This document does not change code.

_Table 5: Divergences between this contract and `parseReviewPolicy`._

| Area                     | Current parser                                                      | Contract                                                                                                                        | Effect of the change                                           |
| ------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| v2 custom-check location | Not read. `reviews.pre_merge_checks` is reported as an ignored key. | `reviews.pre_merge_checks.custom_checks` is read and is the primary form.                                                       | Checks in this location, including commands, do not run today. |
| Both locations present   | Only the legacy location is read. No conflict is detected.          | Rejected.                                                                                                                       | Files that use both locations fail validation.                 |
| Unknown keys in items    | Reported as ignored keys.                                           | Rejected with a field-level error.                                                                                              | Misspelt item keys fail instead of being ignored.              |
| `language`               | Any non-blank string.                                               | One of the codes in Appendix A.                                                                                                 | Unsupported codes fail.                                        |
| `reviews.profile`        | Any non-blank string.                                               | `quiet`, `chill`, or `assertive`.                                                                                               | Other values fail.                                             |
| Length and count limits  | Not enforced.                                                       | `tone_instructions` 250 characters; path `instructions` 20000; custom `name` 50; custom `instructions` 10000; 50 custom checks. | Oversized values fail.                                         |

Table 6 lists differences from CodeRabbit v2 that this contract shares with the
parser. They are not divergences from the parser. An implementer who copies v2
defaults or enumerations would introduce them, so they are recorded here.

_Table 6: CodeRabbit v2 differences that the contract shares with the parser._

| Topic                     | CodeRabbit v2                | Contract and parser                     |
| ------------------------- | ---------------------------- | --------------------------------------- |
| `mode` values             | `off`, `warning`, or `error` | `error` or `warning`; `off` is rejected |
| `mode` default            | `warning`                    | `error`                                 |
| `reviews.profile` default | `chill`                      | None applied                            |
| `language` default        | `en-US`                      | None applied                            |
| Legacy root location      | Not defined                  | Accepted as a deprecated Dakar form     |
| `command` key             | Not defined                  | Accepted as a Dakar extension           |

## Open questions and gaps

- The deterministic runner executes only checks that have `command`. The user's
  guide does not say how a model-judged check with `mode: error` and no
  `command` blocks a merge. The contract records the mode, but this
  specification does not define enforcement for such checks.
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
