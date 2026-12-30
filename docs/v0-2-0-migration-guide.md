# Migration guide: 0.2.0 trusted instruction scope

Dakar 0.2.0 changes where repository instructions come from and what the pi
agents may read. No command-line option or configuration file changes, and
existing invocations remain valid; no operator action is required to keep
reviewing.

## Root AGENTS.md comes from the trusted base

The root `AGENTS.md` is read from the trusted review base commit (the resolved
`--base` revision, `origin/main` by default), not from the working tree or the
reviewed head. A change can no longer rewrite the instructions used to review
it.

The file is skipped, with one warning on standard error, when the trusted
commit holds a symbolic link, a directory, a submodule, or a blob over 4 MiB
named `AGENTS.md`. Text over 24,000 characters is truncated with a warning on
standard error. A `--repo-root` that points inside a subdirectory now finds the
repository-root file instead of inspecting the subdirectory for it.

## Agents no longer read working-copy context files

Every pi Flex adapter runs with `--no-context-files`. Agents no longer load
`AGENTS.md` or `CLAUDE.md` from the working copy, so a pull request cannot
supply instructions through the agent runtime. CodeGraph context warm-up can
still retrieve changed Markdown, including an added or changed `AGENTS.md`,
until roadmap item 2.3.5 excludes instruction files from warm-up.

## Nested instruction files are specified, not yet applied

[ADR 0004](adrs/adr-0004-scope-nested-agents-instructions.md) defines which
`AGENTS.md` files apply to each changed path, nearest-wins precedence, and the
diagnostic codes for structural anomalies. Feeding that scope to finder and
audit prompts, and reporting its diagnostics in the review result, is roadmap
item 2.3.2; until then only the root file reaches the workflow.

## No operator action required

Installations, command-line options, review budgets, review-history state, and
the workflow result shape are unchanged. The warnings appear only on standard
error, so scripts that parse standard output are unaffected.

## Move from Bun to a standalone command

Keep the checkout and existing command available. Follow the
[standalone instructions](users-guide.md#standalone-installation), then check
`dakar-review --inspect` and PATH ordering before retiring the old Bun link with
`bun remove -g dakar`. Move conflicting commands or skill directories aside
explicitly, including stale links. The installer refuses to overwrite unrelated
entries. Use `./install.sh --linked` for checkout-based development.
