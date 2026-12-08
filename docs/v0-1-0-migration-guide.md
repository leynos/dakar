# Migration guide: 0.1.0 review behaviour

Dakar 0.1.0 changes the default review effort, adds optional repository
context, and reads review policy files in CodeRabbit's v2 format. Existing
invocations and explicit token-limit overrides remain valid. Review effort and
context tools need no operator action; some review policy files do, as
described in "Review policy files". Installation changes remain covered by the
[0.1 installation migration guide](migration-0.1.md).

## Optional context tools

When the operator's `mcp` CLI is available on `PATH`, finder prompts can use
CodeGraph for indexed code and documentation lookups. The CLI warms that index
before dispatch. For repositories with a GitHub `origin`, finder prompts can
also use DeepWiki for repository-level questions. DeepWiki is not realtime and
must not be used as evidence about the head under review.

These tools are optional. If `mcp` is missing or a warmup call fails, Dakar
warns on standard error and continues with Git and direct file inspection. To
skip CodeGraph warmup explicitly, set `DAKAR_SKIP_CONTEXT_WARMUP` in the
environment. There is no required MCP installation or configuration change.

## Reasoning defaults and token estimates

Both the Luna finder lane and Terra audit lane now default to high reasoning.
Use `--luna-reasoning medium` or `--luna-reasoning low` to select a cheaper
Luna de-escalation adapter; the Terra audit remains high reasoning.

The default output-token estimates are now 2,000 per finder pack and 5,000 for
the audit call. These estimates account for reasoning tokens being billed as
output. Existing explicit token-limit options continue to override the defaults.

## Result retrieval and telemetry

`--telemetry` now follows the ODW log stream and then polls `odw result` until
the review result is available. The CLI retries at most once per second until
`--timeout` expires, performs a final fetch at the deadline, and gives a hung
log stream a five-second result-recovery polling deadline before giving up.
That deadline bounds the polling loop only: each `odw result` attempt is
spawned without a process timeout, so an individual fetch can outlast it.

Each retrieval reports one bounded `odw_result_poll` event on standard error
with the run id, attempt and failure counts, elapsed time, terminal state, and
one fixed failure category: `spawn_error`, `terminated`, `nonzero_exit`, or
`invalid_output` (`none` on success). A `result` invocation that exits zero but
returns malformed or unusable JSON is a failed retrieval with category
`invalid_output`, not a completed poll. When no result is available, the CLI
exits non-zero with a JSON error carrying `stage: "odw-result"` and the same
poll metrics; a hung log stream whose recovery fetch also fails reports
`stage: "odw-logs"`.

No invocation needs to change: standard output still carries only the final
JSON or Markdown result, and the new events stay on standard error.

## Review policy files

Dakar now validates review policy files against
`schemas/dakar-review-policy.schema.json`, a superset of CodeRabbit's v2 schema
(see the [review policy schema](review-policy-schema.md)). A file that
CodeRabbit accepts now works with Dakar unchanged. Check existing files for
these changes:

- **Custom checks under `reviews.pre_merge_checks` now apply.** Earlier
  releases read custom checks only from a top-level `pre_merge_checks` and
  ignored the CodeRabbit location, so checks written for CodeRabbit had no
  effect. They are now applied, including any `command` gates, which can block
  a review. Review them before upgrading.
- **An omitted `mode` now means `warning`.** Earlier releases treated a check
  without a `mode` as blocking. Add `mode: error` to every check that must
  still block.
- **`mode: off` is accepted** and disables the check. Checks with neither
  `instructions` nor `command` are accepted and have no effect.
- **The top-level `pre_merge_checks` is deprecated.** It still works and
  prints a warning on standard error. Move its `custom_checks` under
  `reviews.pre_merge_checks`. A file must not define `custom_checks` in both
  places.
- **Supported fields are validated strictly.** `language` must be one of
  CodeRabbit's language codes and `reviews.profile` one of `quiet`, `chill`, or
  `assertive`. Length and count limits apply, and a misspelt key inside a path
  instruction or custom check is an error rather than an ignored key. The error
  names the file and the field.
- **Omitted `language` and `profile` take CodeRabbit's defaults**, `en-US`
  and `chill`, and are passed to the review models.

A file that uses `command` gates, or the top-level location, is valid for Dakar
but not for CodeRabbit. While a file is still shared with CodeRabbit, keep
`command` gates in a Dakar-only file passed with `--config`.
