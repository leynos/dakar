# Developer's guide

This guide is for maintainers working on Dakar's local ODW review workflow. The
primary architecture reference is
[`docs/dakar-review-design.md`](dakar-review-design.md). The initial design
record remains at
[`docs/design/initial-workflow.md`](design/initial-workflow.md), the accepted
compilation boundary is recorded in
[`docs/adrs/adr-0001-compile-odw-workflow-from-typescript.md`](adrs/adr-0001-compile-odw-workflow-from-typescript.md),
the deterministic and Flex routing decision is recorded in
[`docs/adrs/adr-0002-deterministic-tiered-review-cost.md`](adrs/adr-0002-deterministic-tiered-review-cost.md),
the application lint strategy is recorded in
[`docs/adrs/adr-0003-linting-strategy.md`](adrs/adr-0003-linting-strategy.md),
and delivery plans live under [`docs/execplans/`](execplans/).

The tested-example gate's scope and parser decision are recorded in the
[Dakar review design](dakar-review-design.md#tested-user-facing-documentation-examples).

## 1. Local validation

Run the full local gate before committing changes:

```bash
make check
```

This gate checks formatting, Biome and Oxlint, Markdown lint, TypeScript and
JavaScript syntax, documentation, workflow and CLI freshness, ODW dry-run, the
`bun test` suite, spelling, and Mermaid diagrams.

Mermaid diagram validation (`make nixie`, which runs `npm run nixie`) needs
`nixie` 1.1.0 and `merman-cli` 0.7.0 on `PATH`. The script passes
`--renderer merman`, so no browser is needed and a missing `merman-cli` fails
the gate; CI installs both with the shared `install-nixie` action.

Tests run with Bun 1.4.4, the version CI pins. `make test` runs `npm test`,
whose script is `bun test --timeout=120000 tests/`. Every suite imports its
runner API (`describe`, `test`, `onTestFinished`, `test.skipIf`) from
`bun:test`; assertions use `node:assert/strict` or `expect`. Do not use
`node:test` or `node --test`: `tests/test-runtime.test.mjs` rejects both and
checks the package scripts. The explicit timeout replaces Bun's 5,000 ms
default, which the bundle, installer, and telemetry tests exceed.

Two Bun behaviours shape new tests. First, `process.execPath` is Bun under
`bun test`, but the CLI, repository scripts, and Node-based tools ship for
Node. Launch them with `NODE_BIN` from `tests/helpers/node-runtime.mjs`, which
uses `DAKAR_TEST_NODE` when set and otherwise the first `node` on `PATH`.
Second, `bun test` runs every file in one process, so a test must undo any
change it makes to process-wide state such as `process.env` or the working
directory. Register cleanup with `onTestFinished()`; helpers that create
temporary repositories call it themselves.

The lint stage runs `make docs-check`, which invokes `npm run docs:check`. That
script runs `npm run docs:examples:check` before TypeDoc. The example gate
covers the published user-facing documents in `scripts/tested-examples.mjs`:
`README.md`, `docs/users-guide.md`, and `docs/migration-0.1.md`. Maintainer
documents, including this guide, stay outside that scope. The gate parses
CommonMark with `markdown-it` 14.3.0, pinned as a development dependency in
`package.json` and installed by `npm ci`.

Put a marker such as `<!-- tested-example: install-cli -->` immediately before
each fenced code block in those documents. Identifiers use lower-case
kebab-case and must be unique. The gate rejects unmarked or unterminated
fences, malformed or orphan markers, and duplicate identifiers. The shared
loader extracts the fenced content for the examples in
`tests/tested-examples.test.mjs` and for the CLI, installer, and workflow
behaviour tests. The parser and gate wiring are also covered by
`tests/makefile-docs-gate.test.mjs`, `tests/docs-gate.test.mjs`, and
`tests/ci-workflow-gate.test.mjs`.

### Tested-example helper API

Tests use `getTestedExample` from `scripts/tested-examples.mjs` to consume
published examples. `parseTestedExamples(markdown, source = '<markdown>')`
parses one document and returns a `Map` keyed by example identifier. It throws
when a marker or fence violates the example contract, including malformed,
missing, duplicate, or orphan markers, unmarked fences, and unterminated fences.
`loadTestedExamples(rootDirectory = REPOSITORY_ROOT)` reads the three
published documents and combines their examples into one `Map`; it propagates
file-read errors and throws for invalid markers or duplicate identifiers across
documents. Call it explicitly before using
`getTestedExample(identifier, examples)`, which reads only from the supplied
`Map`, returns the matching example record and throws when the identifier is
absent. The lookup rejects a missing or non-`Map` index with a `TypeError`.

The `typecheck` target runs `node --check` over the modules listed by the
Makefile's `NODE_MODULES`, including `scripts/tested-examples.mjs` and
`scripts/check-tested-examples.mjs`.

Use focused commands while iterating:

```bash
npm run test:cli
bun test --timeout=120000 tests/review-state.test.mjs
bun test --timeout=120000 tests/workflow-dry-run.test.mjs
npm run odw:dry-run
```

The CLI suite groups review, recording, preparation, context-warmup, and
telemetry cases in `tests/cli.test.mjs`, `tests/cli-recording.test.mjs`,
`tests/cli-preparation.test.mjs`, `tests/cli-context-warmup.test.mjs`,
`tests/cli-context-warmup-boundaries.test.mjs`, and
`tests/cli-telemetry.test.mjs`. The boundary suite uses an injected clock to
verify the cumulative timeout without wall-clock sleeps. Shared CLI subprocess
and repository-fixture helpers live in `tests/cli-test-support.mjs`;
`npm run test:cli` also runs the bundle and installer tests.

The `make lint` gate runs pinned Biome 1.9.4 and Oxlint. Biome enforces a
maximum cognitive complexity of 9 on the authored CLI (`bin/dakar-review.mjs`)
and SARIF (`src/workflows/dakar-review/sarif.ts`) sources. Oxlint applies the
recommended Unicorn and deslop rules to `adapters`, `bin/dakar-review.mjs`,
`scripts`, and `src`. The native TypeScript plugin hosts deslop's type-aware
rules; built-in categories remain off. The
`adapters/pi/extensions/flex-tier.ts` file is linted but lies outside
`tsconfig.json`. Pinned versions and the sole plugin-rule exception are
recorded in [ADR 0003](adrs/adr-0003-linting-strategy.md), whose dated addendum
records the TypeScript plugin configuration. Generated bundles and tests are
outside the Oxlint application target. The generated bundles are checked
through their source gates and freshness checks, while tests run under
`make test`.

`make check` also runs `make proofs` when Dafny 4.11.0 is on `PATH`, and prints
`proofs skipped: Dafny 4.11.0 not found` otherwise. The LemmaScript toolchain
installs on demand into the isolated `proofs/` package, so it never enters the
root install or the shipped CLI. CI's `proofs` job downloads the pinned Dafny
archive, verifies its SHA-256, and rejects a stale generated model.

The `make lint` gate also runs `make review-rules` against
`examples/df12-code-review.yaml`. Pinned yamllint checks YAML syntax, duplicate
keys, indentation, and whitespace. Pinned check-jsonschema then validates the
file twice: against the upstream
[CodeRabbit schema](https://www.coderabbit.ai/integrations/schema.v2.json), so
the file stays importable by CodeRabbit, and against Dakar's own
`schemas/dakar-review-policy.schema.json`. Both tool versions are pinned in the
`package.json` scripts, which run the `uv` that the Makefile selects. Long
lines inside review prompts are allowed by `.yamllint.yaml`.

Every run of these gates needs network access, not only the first. The
check-jsonschema tool caches the CodeRabbit schema but still contacts the
server on each run to confirm the cached copy is current, so `make lint` fails
offline even after a previous run succeeded.

`make review-rules` also validates the file against Dakar's own schema, so the
bundled rules stay usable by both CodeRabbit and Dakar.

Validate another rules file with
`make review-rules REVIEW_RULES=/path/to/rules.yaml`. The path reaches the
validators through the environment, so it may contain spaces or quotes; a `$`
must be written as `$$`, because Make expands command-line variables.

`make review-schema-fixtures`, also part of `make lint`, holds the schemas to
the shared policy fixtures in `tests/fixtures/review-policy/`: `accept/`
fixtures must validate against Dakar's schema, `reject/` fixtures must not, and
`accept/coderabbit-*` fixtures must also satisfy CodeRabbit's schema, which
keeps Dakar's schema a superset of it. When the policy format changes, add a
fixture for the new case. `tests/makefile-review-rules-gate.test.mjs` pins the
wiring of both targets with a fake `uv`.

`make review-schema-fixtures`, also part of `make lint`, runs the shared policy
fixtures in `tests/fixtures/review-policy/` through the JSON Schemas: `accept/`
fixtures must validate, `reject/` fixtures must not, and `accept/coderabbit-*`
fixtures must also satisfy CodeRabbit's schema, which keeps Dakar's schema a
superset. `tests/review-policy-schema.test.mjs` runs the same fixtures through
the Zod validator. When the policy format changes, add a fixture for the new
case rather than a one-off assertion, so both validators are held to it.

Do not use `node --check workflows/dakar-review.js` as a workflow syntax gate.
ODW files permit top-level `return`, which ordinary Node syntax checking
rejects. Use `odw run ... --args '{"dryRun":true}'` instead.

Markdown linting and the docstring gate run under Node, and their tooling
requires a recent runtime: `markdownlint-cli2@0.23.2` declares `node >= 22` in
its own package metadata, so contributors must use Node.js 22 or later for
`make lint` and Markdown linting. Dakar's `package.json` declares no `engines`
field, so npm does not enforce this requirement for you.

### Spelling policy

Run `make spelling` to enforce en-GB-oxendict spelling. The single gate
regenerates the tracked `typos.toml` from the live shared dictionary and the
`typos.local.toml` overlay, scans the tracked Markdown with the pinned Typos
release, and enforces the shared phrase corrections that Typos cannot express.

`TYPOS_CONFIG_BUILDER_VERSION` in the `Makefile` pins the
`typos-config-builder` release the gate runs (currently `v0.1.3`). Raise it
together with the regenerated `typos.toml`, never on its own. The builder
requires Python 3.14 or newer, so the target passes `--python 3.14` and `uv`
fetches that interpreter when the host lacks one.

The builder refreshes the untracked `.typos-oxendict-base.toml` cache and its
metadata only when the shared dictionary is newer, so the last fetched base
remains usable in a network-restricted checkout. Because the dictionary is live,
`typos.toml` must never be drift checked in continuous integration.

Keep repository-specific formal names and machine interfaces in
`typos.local.toml`, and add only narrow repository terminology there. Never
edit generated entries in `typos.toml` by hand.

## 2. Workflow implementation conventions

`workflows/dakar-review.js` must remain a pure ODW runtime artefact:

- keep a literal `meta` export;
- do not add Node imports;
- use injected ODW primitives such as `agent`, `parallel`, `pipeline`,
  `sleep`, and `phase`;
- use JSON Schemas for every agent output consumed by workflow JavaScript;
- filter null or failed slots after `parallel()` and `pipeline()`;
- keep reductions deterministic and independent of completion order.

The maintainable workflow source lives in `src/workflows/dakar-review/`; the
compiler preserves the runtime contract in the committed artefact. Never
hand-edit `workflows/dakar-review.js`. Edit the source tree, run
`make workflow-build`, and commit source and artefact together. Run
`make workflow-freshness` to prove that the committed artefact matches its
inputs without rewriting it.

`scripts/build-workflow.mjs` also exports `findLastNode` and
`findModuleWrapperName` for the depth-first traversal property tests only; they
are test seams over the bundle's AST checks, not a supported build API.
`scripts/odw-result-poll.mjs` is listed in the `Makefile`'s `NODE_MODULES`
target so that the ordinary Node syntax check covers it alongside the other
CLI-side modules.

The source tree has these responsibilities:

- `meta.js`: one literal metadata export, concatenated verbatim;
- `main.ts`: the composition root, phase transitions (Plan, Review, Audit),
  admission dispatch, retry orchestration, metrics, record input, and final
  result;
- `odw-globals.d.ts`: ambient declarations for every injected ODW primitive;
- `types.ts` and `schemas.ts`: erased cross-module types and runtime JSON
  Schemas, including `AUDIT_SCHEMA` and the ledger, admission-refusal, and
  Luna-downgrade shapes;
- `config.ts` and `model-routing.ts`: argument defaults, the Flex lane roles
  (`luna`, `luna-medium`, `luna-low`, `terra`), and adapter/model selection;
- `pricing.ts`: the versioned pricing table and `estimateWorstCaseUsd()`,
  which prices uncached input at the cache-write band (ADR 0002's worst case);
- `admission.ts`: the reserve-first budget controller (`admit()`) that
  enforces `budgetGbp` before any Flex call is dispatched;
- `retry.ts`: the pure Flex retry schedule — deterministic FNV-1a jitter,
  exponential backoff, the conservative retryable classifier, and
  `worstCaseReviewSeconds()`;
- `sarif.ts`: canonical SARIF 2.1.0 assembly plus the compatibility findings,
  discard, and Markdown projections;
- `shell.ts`: the shared shell-word quoting authority;
- `task-graph.ts`: path classification, finder-pack bounding
  (`buildFlexFinderPlan()`), and task creation;
- `candidates.ts`: candidate containment, normalization, audit compaction
  (`compactForAudit()`: dedup, severity ranking, `over_audit_cap` discards),
  and verdict reduction; and
- `prompts.ts`: stable prompt prefixes and dynamic prompt tails, including
  `auditPrompt()`; and
- `policy.ts`: deterministic CodeRabbit path-glob matching and prompt guidance
  slicing over the normalized policy hand-off.

`scripts/review-config.mjs` owns configuration discovery and precedence.
`scripts/review-policy.mjs` owns safe YAML parsing, normalization, and the
auditable ignored-key list, and `scripts/review-policy-schema.mjs` owns
validation. The policy format is defined by
`schemas/dakar-review-policy.schema.json`, specified in the
[review policy schema](review-policy-schema.md) as a superset of CodeRabbit's
v2 schema. The validator is built from that file at load time with Zod's
`z.fromJSONSchema`, so the CLI enforces exactly what editors and
`make review-rules` enforce. Zod cannot convert the schema's root `not`, the
rule against defining custom checks in both locations, so that one rule is
implemented by hand; a test pins the `not` so the two cannot diverge silently.
Enumerations, limits, defaults, and the supported-key sets used for the
ignored-key report are all read from the schema file rather than restated. The
CLI passes the serializable policy alongside its resolved path, and prints any
policy warnings, such as use of the deprecated top-level `pre_merge_checks`, on
standard error. It runs `scripts/deterministic-gates.mjs` after `prepare()` and
before creating an ODW run. Blocking failures return canonical SARIF directly
with no workflow, agent, reservation, ledger, or recording side effect. The
workflow validates the normalized hand-off and repeats the gate guard before
`phase("Plan")` for callers that invoke the artefact directly. Repository-local
executable policy is read with `git show` from the prepared trusted base; never
execute a gate command introduced by the head under review.

The internally facing interfaces follow the same ownership boundaries.
`resolveWorkflowConfig()` returns the frozen `WorkflowConfig` passed into
routing and planning; it validates and freezes the normalized policy hand-off
and carries the ADR 0002 Flex knobs (budget, Flex limits, retry schedule)
alongside the existing task and candidate limits. `modelForRole()`,
`flexLaneRole()`, and the other model-routing helpers map that configuration to
model, adapter, and service-tier selections. The host selects each Flex lane;
agents may not promote themselves to a costlier model or service tier.
`buildTaskGraph()` and `buildFlexFinderPlan()` consume `TaskGraphConfig`; they
return `ReviewTask` objects without calling ODW. Candidate processing flows
through `normalizeCandidates()`, `candidatesForVerification()`,
`compactForAudit()`, `acceptedFromVerdicts()`, and `discardedFromVerdicts()`.
Prompt functions take an explicit `PromptContext`, and `shellWord()` is the
only shell-word quoting interface. Runtime JSON Schemas are exported from
`schemas.ts`, while shared compile-time shapes are exported from `types.ts`.
These modules are pure; `main.ts` alone calls the ambient ODW primitives, the
`sleep()` retry helper, and owns phase sequencing.

The host-to-workflow argument boundary lives in `config.ts`.
`workflowArgsSchema` validates the JSON argument object the CLI passes to the
compiled workflow, and `preparedReviewSchema` validates its `prepared` member,
which carries the resolved review range and the deterministic gate results.
Both are `z.looseObject()` schemas, so unknown keys at those two boundaries
survive parsing and reach the workflow, keeping the hand-off forward
compatible. Nested values keep their own schemas' rules rather than inheriting
the boundary's: `agentInstructionsSchema` uses `z.object()` and so strips
unknown keys, while `modelSpecSchema`, reached through `modelCandidateSchema`,
uses `z.strictObject()` and rejects them, which lets `optionalParsed()` discard
that model entry. Individual fields are wrapped in `optionalParsed()`, which
drops a value that fails its field schema; an omitted or invalid value
therefore falls back to the documented default rather than failing the run.
`resolveWorkflowConfig()` applies the same contract to the payload as a whole:
a parse failure yields an empty argument object, so a malformed hand-off
degrades to defaults instead of aborting. Both schemas are `@internal`, because
they describe the internal host boundary rather than the workflow result
contract.

The live Flex lane registry is `model-routing.ts::FLEX_LANE_ROLES`. The
`isReasoning()` guard accepts `low`, `medium`, or `high` values;
`lunaFlexLaneRole()` maps the validated Luna setting to `luna`, `luna-medium`,
or `luna-low`; and `flexLaneRole()` resolves that role to its frozen model,
adapter, service-tier, and reasoning specification. `workflowMain()` selects
the Luna role before dispatch, `buildFlexFinderPlan()` applies it to every
finder pack, and the Terra audit uses the host-selected `terra` role. The
current registry is:

| Role          | Model           | Adapter               | Reasoning | Use                  |
| ------------- | --------------- | --------------------- | --------- | -------------------- |
| `luna`        | `gpt-5.6-luna`  | `pi-luna-flex-high`   | high      | Default finder lane  |
| `luna-medium` | `gpt-5.6-luna`  | `pi-luna-flex-medium` | medium    | Finder de-escalation |
| `luna-low`    | `gpt-5.6-luna`  | `pi-luna-flex`        | low       | Finder de-escalation |
| `terra`       | `gpt-5.6-terra` | `pi-terra-flex-high`  | high      | Issue-set audit      |

The host owns this selection; prompts cannot promote an agent to another model
or service tier. `modelForRole()` and `adapterForReasoning()` remain available
for the legacy task graph and synthesis configuration, but the live
`deterministic-flex-v1` route uses the Flex registry above.

Document each module with a top-of-file `/** … @module */` block, and document
exported functions plus non-obvious trust, loader, and state boundaries with
JSDoc. The generated `workflows/dakar-review.js` artefact and ambient
declarations are outputs or contracts rather than authoring surfaces; assess
docstring coverage against their source modules instead of duplicating comments
in generated output or declaration signatures.

Keep the graph acyclic ESM. Relative imports use explicit `.ts` extensions,
type-only dependencies use `import type`, and TypeScript remains restricted to
erasable syntax. ODW primitives are ambient and must never be imported.

Use pure functions with explicit configuration parameters by default. Introduce
a factory only when a dependency is genuinely bound once and record the reason
in the design or ExecPlan decision log. Never bind a value that changes between
phases: prompt construction must receive the policy path the CLI resolved
host-side rather than capture the initial `auto` placeholder. Internal bundle
names are not interfaces; only the exact `workflowMain` entry is load-bearing.
Declare every source runtime module in `RUNTIME_MODULES` and wire it from
`main.ts` so the compiler can compare the manifest with esbuild's metafile.
Keep third-party runtime inputs in the separate `RUNTIME_PACKAGES` allowlist;
the pinned Zod package is currently the only entry.

Source tests should import the narrow module they exercise. Do not slice the
generated artefact to recover helpers: esbuild may normalize quotes, remove
comments, and reorder declarations. Artefact tests remain responsible for the
ODW loader shape, dry-run contract, CLI integration, and installed behaviour.

Configuration resolution and range preparation are deterministic host code that
runs entirely in the CLI, before `odw run` is invoked; the workflow consumes
the CLI's result as the `prepared` argument and never re-resolves either. The
workflow should keep any remaining deterministic git and filesystem work in
`scripts/review-state.mjs`; the workflow file itself should not reimplement
those operations.

Assume ODW copy workspace mode unless a run has explicitly chosen another mode.
Copied agent workspaces may not contain `.git`, so live workflow runs should
pass `repoRoot` as an absolute path to the real checkout. Any prompt that asks
an agent to inspect diffs should use `git -C <repoRoot>` rather than plain
`git diff`.

## 3. CLI conventions

`package.json` exposes `bin/dakar-review.bundle.mjs` as the installable
`dakar-review` command. The bundle is generated from `bin/dakar-review.mjs`; do
not edit it by hand. After changing the CLI source, run `npm run cli:build`,
and use `npm run cli:freshness` to verify that the committed bundle is current.
`install.sh` is the canonical installation method. Before asking Bun to install
Dakar from the absolute checkout path, it installs the locked dependencies into
that checkout. This is required because Bun links a local package's executable
back to its source, from which Node cannot resolve Bun's separate global
dependency tree. Keep the clean-checkout installation test in
`tests/install.test.mjs` representative of this layout. The installer owns an
`.dakar-install.lock` directory under Bun's configured global installation root
and acquires it before `npm ci`; the lock remains held through
`bun remove -g dakar` and `bun install -g "$script_dir"` so concurrent runs
cannot interleave checkout or global-install mutations. While waiting for the
lock, the installer emits stable operation, lock-state, and elapsed-time
diagnostics on stderr, including an immediate diagnostic and periodic updates,
and reports acquisition failures there. The default lock wait is 300 seconds.
Automation and tests may set `DAKAR_INSTALL_LOCK_WAIT_SECONDS` to a positive
base-10 integer without a leading zero; invalid values are rejected before lock
acquisition. When the limit expires, the installer exits non-zero and emits a
stable diagnostic containing `operation=global-install`, `lock=timeout`, the
elapsed time, the exact lock path, and manual-recovery guidance. Shell exit
traps remove the lock on successful, failed, and handled HUP, INT, or TERM
exits.

An existing lock is not automatically reclaimed. If the diagnostics indicate
that a wait may be stale, an operator must first confirm that no installer
process remains active and inspect the reported lock path. A timeout alone does
not establish that a lock is stale. Remove only the exact lock directory
reported by the diagnostic after confirming that no installer process is active
and the owning installation has stopped, then retry; never remove it while
another installation may still be mutating the checkout or Bun's global state.

The CLI should run the workflow from Dakar's package root as ODW `--source` and
pass the reviewed repository as the workflow `repoRoot` argument. This is
intentional: globally installed agents need Dakar's workflow, state helper, and
`odw.config.json` to be available even when they review another checkout.

The packaged `odw.config.json` is an immutable installation input, not the
configuration passed directly to a CLI-started run. Before spawning ODW, the
CLI calls `deriveOdwConfig()` from `scripts/odw-config.mjs`, clamps
`--per-call-timeout` to the workflow's supported bounds, stamps that timeout
onto every pi Flex adapter, and writes a temporary per-run config. The workflow
receives the same clamped value in its arguments so adapter-level termination
and retry budgeting cannot disagree. Every pi Flex adapter command must include
`--no-context-files`; without it pi loads the working copy's `AGENTS.md` and
`CLAUDE.md`, letting a change instruct its own reviewer through the agent
runtime. CodeGraph context warm-up remains a separate retrieval path until
roadmap item 2.3.5. `tests/adapter-config.test.mjs` guards the flag and the
pinned provider, model, and thinking arguments. Direct ODW users remain
responsible for supplying equivalent adapter timeouts in their own config.

When the reviewed repository has a root `AGENTS.md`, the CLI reads it from the
trusted base commit through `scripts/instruction-discovery.mjs` and passes its
content as `agentInstructions`; the working tree and the reviewed head never
contribute instruction text. Keep this as context for review agents, not as an
override for Dakar's schema, output, or safety rules. Nested instruction files
are resolved by the policy but are not yet fed to prompts; roadmap item 2.3.2
owns that transport.

### Instruction discovery modules

Instruction scope is split across three owners:

- `src/workflows/dakar-review/instruction-scope-kernel.ts` is the pure,
  LemmaScript-proved kernel: the segment prefix test, applicable indices, and
  budget selection. It imports nothing and performs no I/O.
- `src/workflows/dakar-review/instruction-scope.ts` is the pure policy: path
  validation, tree-entry classification, content decoding, chain resolution,
  and the diagnostic table. It imports only the kernel.
- `scripts/instruction-discovery.mjs` is the Git adapter: bounded `spawnSync`
  calls using `-z`, `--literal-pathspecs`, and `--full-tree`, plus
  `loadRootInstructions()` and `discoverInstructionScope()`. It translates each
  `ls-tree` entry into a domain kind (`regular-file`, `symlink`, `directory`, or
  `other`), so the policy classifies domain values rather than Git's
  representation. It imports the policy and is bundled into
  `bin/dakar-review.bundle.mjs`; do not add it to `EXTERNAL_MODULES`, because
  the installed CLI cannot load TypeScript from `node_modules`.

To add a diagnostic code, change the ADR 0004 table and the policy's severity
table in the same commit, then extend `tests/instruction-scope.test.mjs` and,
when the code becomes user-visible, the user's guide. Codes are a contract:
keep the `dakar/instruction/<code>` rule identifier and never rename a
published code.

The proof workflow: annotate the kernel with `//@` specifications, run
`make proofs`, and edit helper lemmas only in `instruction-scope-kernel.dfy`.
`instruction-scope-kernel.dfy.gen` is generated and never edited; regenerating
it must leave the committed file unchanged. Use `lsc regen`, never a fresh
`lsc gen`, once a `.dfy` exists, so proof work is preserved.

### MCP context and repository identity

For a live review, after trusted range preparation and deterministic gates,
`prepareLiveReview()` calls `warmReviewedContextIndex()` before `launchOdw()`
can dispatch a finder. That helper verifies the checkout and delegates eligible
warmups to `warmContextIndex()`, which probes the `mcp` CLI, indexes the
reviewed checkout with CodeGraph, and then indexes at most 20 existing Markdown
context files: the root `AGENTS.md`, `README.md`, and changed Markdown files.
It runs only when the immutable reviewed head is currently checked out cleanly;
otherwise it skips with a warning on stderr. All warmup calls share a 30-second
deadline. It is advisory: `DAKAR_SKIP_CONTEXT_WARMUP` skips it, an unavailable
CLI, indexing failure, or deadline exhaustion writes a warning to stderr, and
the review continues with the prompt's git/direct-inspection fallback. Each
warmup operation emits a bounded span with trace ID, span ID, parent ID,
duration, outcome, and fixed failure category. The summary carries the root
span and bounded failure counts. The CLI passes W3C `TRACEPARENT` context to
MCP calls and the ODW child process, so downstream calls can correlate when
they inherit that environment. It links the ODW run ID to the trace on stderr.
These diagnostics avoid repository paths and MCP payloads and do not change
final result or review-history schemas. The ODW workflow does not own this
warmup, so direct ODW invocations do not receive this host-side preflight
automatically. Instruction files remain eligible for warm-up until roadmap item
2.3.5 excludes them, so an added or changed `AGENTS.md` can still reach agents
through CodeGraph retrieval in the meantime.

The CLI resolves a GitHub `owner/name` from the reviewed checkout's `origin`
and constructs optional context guidance at its host-side adapter boundary.
Only that translated guidance crosses into the workflow; repository identity
and MCP command details are not workflow arguments. Without a matching GitHub
origin, the guidance marks DeepWiki as unavailable. DeepWiki is supplementary,
potentially stale context, never evidence for the current diff; CodeGraph, git,
and command output remain untrusted prompt data.

`scripts/review-config.mjs` owns CodeRabbit configuration resolution. The CLI
is now the sole caller: it resolves configuration and prepares the review range
(`scripts/review-state.mjs prepare`) in-process before `odw run`, and passes
the result to the workflow as `config` and the additive
`prepared: PreparedReview` argument. The workflow no longer re-resolves either;
it only validates `args.prepared` fail-closed. Keep the configuration
precedence stable unless the user-facing contract changes: explicit `--config`,
repository-local CodeRabbit YAML, `$XDG_CONFIG_HOME/dakar/config.yaml` or
`~/.config/dakar/config.yaml`, then the bundled example config.

The default output is one JSON object on standard output. Do not add progress
text around it. On CLI or ODW process failures, write a JSON error object to
standard error and exit non-zero. A successful review with accepted findings is
still a successful CLI invocation; callers should inspect `findings` rather
than rely on exit status for review verdicts.

Recording is CLI-owned, not workflow-owned: after ODW returns a successful,
non-skipped result, the CLI calls `appendReview` from
`scripts/review-state.mjs` in-process (`recordReview()` in
`bin/dakar-review.mjs`) and stamps
`recorded: { ok, stateFile, headCommit, recordedBy: "dakar-review" }` onto the
result. On append failure the CLI sets `ok: false` and `stage: "record"`,
preserving the workflow's `recordInput` for a manual retry, and exits non-zero.
The workflow itself no longer performs an agent-mediated record phase and has no
`recordAttempts`/`stateFile`/`recorded` fields of its own; the CLI derives the
destination from its trusted `repo-root`/`state-root` and ignores any
state-file path in workflow output.

Planning, admission and shard failures leave the head unrecorded. Require a
completed result for every shard before auditing or emitting `recordInput`.

`--telemetry` is the only supported live-progress mode. It starts ODW in the
background, follows `odw logs <run-id> --follow`, writes that stream to
standard error, then fetches `odw result <run-id>` for the final output. Keep
all progress, run ids, and log-follow warnings on standard error so standard
output remains reserved for JSON or Markdown result data.

### ODW result polling

Result retrieval is split across two units with an explicit boundary.
`pollOdwResult()` in `scripts/odw-result-poll.mjs` is the read-only polling
kernel: it receives the result fetcher, a millisecond clock and a sleeper as
injected dependencies, so it spawns no process, reads no wall clock, emits no
telemetry and builds no failure envelope. It always performs one immediate
fetch, retries at most once a second while the fetch fails, and clamps the
final delay to the remaining time so the last attempt starts at the deadline.
The injected fetcher can then continue beyond that deadline, because the CLI
spawns `odw result` without a process timeout. It returns the final fetch
alongside bounded metrics (`attempts`, `failures`, `startedAt`) and
`elapsedMs`, which it measures with the same injected clock that enforces the
deadline, so the command unit never mixes a wall-clock reading into injected
time.

`waitForOdwResult()` in `bin/dakar-review.mjs` is the command unit. It supplies
the `odw result` fetcher and the real clock and sleeper, finalizes the payload,
and owns everything the kernel must not do: it builds one metrics object per
terminal outcome from the poller's counters and elapsed time, emits the single
`odw_result_poll` event from it, and reuses the same object in the failure
envelope so the event and the envelope cannot disagree about `elapsedMs`. A
zero exit status with an unusable payload fails the retrieval with
`category: "invalid_output"` rather than reporting a completed poll.

Keep the seam testable: polling regressions belong in
`tests/odw-result-poll.test.mjs`, which combines boundary tables with a bounded
`fast-check` property over the injected clock and sleeper, while command
recording and telemetry regressions belong in `tests/cli-telemetry.test.mjs`.

A CLI test that exercises a review must run against its own fixture repository,
never the checkout under test. `setUpRecordRepo` in
`tests/cli-test-support.mjs` builds one: a base commit, a second commit ahead
of it, and the base revision to pass as `--base`. Pointed at its own checkout,
the CLI resolves the review base to the current head, finds no unreviewed
commits, and short-circuits with `skipped: true` before ODW is ever spawned, so
the case passes or fails according to what the developer happens to have
committed. Set `XDG_CONFIG_HOME` to an empty temporary directory in the same
breath, or the run reads the developer's own `dakar/config.yaml`.

When changing CLI arguments or output, update these places together:

- `bin/dakar-review.mjs`;
- the relevant module under `tests/cli*.test.mjs`;
- `docs/users-guide.md`;
- the workflow contract section in `docs/dakar-review-design.md` when the
  underlying ODW result changes.

### Live review harness

`scripts/live-review-harness.mjs` is the maintainer-facing driver for live,
provider-billed reviews against the pinned corpus in
`scripts/live-corpus.json`. It is evaluation tooling, not part of the
installable CLI: it clones (or reuses) a corpus repository, guards a scratch
state root, and spawns `bin/dakar-review.mjs` as a child process. It requires
`--repo`, `--pr`, `--work`, and `--out`, and also accepts `--key-file`,
`--skip-review`, and `--dakar-args`.

The harness's own argument parser is distinct from the child CLI's parser, and
the boundary matters. `--dakar-args` takes one string of child `dakar-review`
arguments, so its value may itself begin with `--`: it forwards child CLI flags
such as `--budget-gbp 0.2`, and the harness must not mistake the child flag for
a missing harness value. Ordinary value-taking harness options keep the strict
rule and reject a following token that begins with `--` as a missing value;
unknown options and positional arguments fail closed. When extending either
parser, preserve the distinction between harness options and child
`dakar-review` arguments.

`parseCliArgs(argv)` is exported only so `tests/live-harness.test.mjs` can test
the parser directly; it is not part of the public `dakar-review` CLI API, and
nothing outside the harness and its tests should import it. Parser and
forwarding regressions for the harness belong in that same test file.

### CodeRabbit round harvester

`scripts/coderabbit-rounds-cli.mjs` maintains the CodeRabbit review rounds in
`evals/coderabbit-rounds/` and their `cr-round-*` entries in
`scripts/live-corpus.json`. Its `candidates`, `record`, `tag`, and `table`
commands, and the method behind them, are described in that directory's
`README.md`. The harvester is split by reason to change, and each module has
one responsibility:

- `scripts/coderabbit-rounds-cli.mjs` is the command layer. It sequences the
  adapters, refuses a record file that belongs to another repository, and
  prints results.
- `scripts/coderabbit-record-store.mjs` owns the file writes. Each file is
  replaced atomically; `writeRecord` writes the record then the corpus, and
  documents the one partial-failure state (record written, corpus not) that a
  rerun of `record` repairs.
- `scripts/coderabbit-github.mjs` is the GitHub adapter, over
  `scripts/github-graphql.mjs`, which owns the `gh api graphql` process, cursor
  following, and the read and mutation entry points. The adapter only
  translates: it reads every page of the reviews, discussion comments, commits
  (at most 100 per page), force-push events, the review's inline comments, and
  the summary comment's edit history before a rule decides from them, and it
  sends the one mutation, `createRef`, through a separately named function. The
  `gh` executable is not injected: the process boundary is the seam, and tests
  put a fake `gh` first on `PATH` so the real argument construction is
  exercised.
- `scripts/coderabbit-clone.mjs` is the Git adapter over blobless bare clones.
  Only `ensureClone` (which takes the remote base URL, so tests can clone from
  a local remote), `fetchCommits`, `fetchDiffBlobs`, `fetchWorkflowBlobs` and
  `refreshDefaultBranch` contact the remote. `commitsAfter`, `describeDiff` and
  `triggeringWorkflows` run with lazy fetching disabled and every Git transport
  refused (`GIT_ALLOW_PROTOCOL=none`, because some Git releases prefetch diff
  blobs through a path that ignores `GIT_NO_LAZY_FETCH`), so the fetch is a set
  of named steps in the command layer and a later question can never fetch by
  surprise, or succeed only because the network was there.
- `scripts/git-process.mjs` starts every Git process. It removes
  `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and the other
  repository-selecting variables from the child environment, so the working
  directory alone picks the repository, and the test fixtures use the same
  helper.
- `scripts/coderabbit-comments.mjs` is pure and owns parsing CodeRabbit's text:
  the pre-merge table and its "Full details" sections, finding headers, and
  recognizing the summary comment.
- `scripts/coderabbit-round-record.mjs` is pure and owns round selection: the
  first review, the summary revision that holds a round's final table, the
  commits pushed later, and the findings of the selected review (each carrying
  its `reviewId`).
- `scripts/coderabbit-candidates.mjs` is pure and owns candidate selection: the
  summary of a search result that is eligible and has a CodeRabbit review.
- `scripts/coderabbit-record-builder.mjs` is pure and owns record construction
  and the record format version.
- `scripts/coderabbit-corpus.mjs` is pure and owns the corpus: which pull
  requests qualify, how a diff is classified into the size tier that names the
  corpus tier, and how an entry is pinned.
- `scripts/tag-policy.mjs` is pure and owns the `dakar-eval` tag names, the
  plan that creates only missing tags, and GitHub Actions filter matching, so a
  change to GitHub's filter rules never touches the comment parser.
- `scripts/rounds-table.mjs` is pure and owns how records are ordered and
  rendered into the README table.

The command layer and the adapters only sequence and translate: the rules that
decide which pull requests qualify (`isCorpusEligible`,
`assertEligiblePullRequest`, `candidateRound`), which review and summary make
the round (`selectCoderabbitRound`), which comments are findings
(`roundFindings`), which commits came later (`pushedCommits`), how the corpus
is pinned (`pinCorpusEntry`), and which tags to create (`planTags`) are pure
functions.

`tag --dry-run` withholds only the tag creation. It sends one read-only GitHub
query (the round's existing tags), contacts the repository's remote, and
updates the clone cache (the default branch ref and any missing commits or
workflow blobs); `tests/coderabbit-tag-cli.test.mjs` asserts exactly those
requests and clone writes.

Every Git call fails closed in the sense that a failing command throws an error
naming the command with Git's own diagnostic; none can pass for an empty result.
`ls-tree`, `show`, `fetch`, `diff`, `rev-list` and `merge-base` go through
`git` or `gitRaw` in `git-process.mjs`, which throw on any non-zero exit. The
one yes-or-no probe, `hasCommit` (`git rev-parse --verify --quiet`), goes
through `gitAnswers`, which accepts only status 0 (yes) and 1 (no): a missing
object reads as "no" and is what lets `commitsAfter` keep a commit the clone
does not hold, while any other status, such as a directory that is not a
repository, throws. `tag` also fails closed on staleness: it fetches the
remote's current default branch into `refs/dakar-eval/default-branch` before
reading its workflows, then reads the tree at each tag's target commit as well,
and refuses both tags if either would trigger a workflow. A failed refresh
refuses the tag instead of falling back to the cached `HEAD`.

Selecting a round's window needs every commit pushed after its head, including
commits that exist only on a branch a later force push replaced. The GitHub
adapter therefore returns the current commits and both ends of each later force
push, `commitsAfter` lists everything those tips reach beyond the head, and the
summary revisions that name any of them end the window.

The tests follow the same boundaries and none contacts GitHub:

- `tests/coderabbit-comment-parsing.test.mjs` pins window selection (with
  property tests derived independently from generated histories), the pre-merge
  table, and the finding header formats, and reads no committed file.
- `tests/coderabbit-rounds.test.mjs` pins the corpus rules, round selection,
  finding provenance, diff classification, and record building.
- `tests/coderabbit-pagination.test.mjs` pins that every connection is read to
  its last page, selected by cursor, and the original line coordinates of
  findings.
- `tests/coderabbit-record-store.test.mjs` pins atomic replacement and the
  record and corpus writes.
- `tests/tag-policy.test.mjs` pins tag planning and workflow trigger rules.
- `tests/coderabbit-clone.test.mjs` pins the Git adapter against throwaway
  repositories, including that history questions answer without a remote and a
  genuinely blob-filtered clone needs the named blob fetches.
- `tests/git-process.test.mjs` pins the sanitized Git environment.
- `tests/coderabbit-corpus.test.mjs` checks that the committed records, the
  corpus entries, and the README table agree.
- `tests/coderabbit-rounds-cli.test.mjs` and `tests/coderabbit-tag-cli.test.mjs`
  run the command module as a child process against a local source repository
  and a fake `gh` placed first on `PATH` (`tests/helpers/rounds-sandbox.mjs`),
  which answers from fixture data and logs every request and each mutation's
  variables. They cover each command and refusal, and prove that
  `tag --dry-run` and refused tags send no mutation and that each created tag
  points at its own commit.

When CodeRabbit changes its comment format, add the new format as a fixture
before changing a parser, then rerun `record` over the existing rounds and
confirm that the records change only where the new format applies.

## 4. Routed review conventions

The default `deterministic-flex-v1` route uses deterministic file-class
planning to build bounded Flex evidence packs, not per-kind model routing.
`buildFlexFinderPlan()` in `task-graph.ts` groups changed files by coarse kind
(`source`, `tests`, `config`, `docs`, in that fixed order for determinism),
chunks each group into homogeneous packs of at most `transactionMaxFiles`
files, and counts the resulting shards. The smaller of `maxLunaFlexCalls`
(default 16) and `maxTasks` (default 64) sets the effective cap. Each pack is
dispatched to the same host-selected Luna Flex lane (`gpt-5.6-luna`, high
reasoning by default; `luna-medium` and `luna-low` are pre-registered
de-escalation roles); there is no per-kind model assignment on this route. The
workflow returns `metrics.requiredShards` and `metrics.shardCap`. It rejects
overflow at planning with `metrics.truncatedFiles`, and rejects insufficient
budgets at admission, both before dispatch. Deterministic host code
(`candidates.ts::compactForAudit()`) then deduplicates, severity-orders, and
caps the resulting candidates at `maxAuditCandidates` before the single Terra
Flex audit call (`gpt-5.6-terra`, high reasoning) returns one verdict per
candidate.

The CLI resolves `DAKAR_LANGUAGE_SKILLS_DIR` before the installed XDG data
catalogue in `scripts/language-skills.mjs`. An empty override disables
discovery. Both paths use the same router validation before dispatch. The
workflow accepts the text as `languageSkills` and selects each router once by
assigned basename in `prompts.ts`. The same prompt builder serves admission and
dispatch, so router text contributes to the existing input estimate. When
updating the supported patterns, compare them with the three upstream routers'
front matter and test a mixed assignment and an unrelated file. The workflow
performs no skill discovery on the reviewed checkout.

In `taskPrompt()`, the assignment controls which paths can receive findings. A
finder can consult other files as evidence. It counts only distinct assigned
files examined in `filesInspected`. Supporting reads cannot satisfy a missing
inspection. Keep the scoped diff and path checks in place when changing the
investigation instructions.

After reconciliation, `assembleSarif()` copies immutable Luna evidence and
attaches Terra decisions by stable candidate identifier. It also records gate
outcomes, lane/tier provenance, the complete estimated ledger, reported usage
when the CLI enriches the result, and the pricing-table version.
`projectFindingsFromSarif()`, `projectDiscardedFromSarif()`, and
`renderSarifMarkdown()` are the only final projection paths.

The Flex lanes are pinned in `model-routing.ts::FLEX_LANE_ROLES` and selected
only by host code (`flexLaneRole()`); ADR 0002 forbids an agent promoting
itself to a costlier model or service tier, so lane choice never appears in a
prompt. `adapters/pi/` is the Dakar-owned adapter contract for these lanes:

- `adapters/pi/extensions/flex-tier.ts`: the pi extension that stamps
  `service_tier: "flex"` from the `before_provider_request` hook and logs the
  assistant message's usage object to stderr with a `DAKAR-USAGE:` marker from
  the `message_end` hook, so the harness can recover per-call token counts that
  pi's print mode does not otherwise surface. pi auto-loads every extension
  under `PI_CODING_AGENT_DIR/extensions/`, so the adapter commands do not need
  an explicit `-e` flag to load it.
- `adapters/pi/models.json`: the Dakar-owned `openai-flex` provider
  catalogue (`baseUrl https://api.openai.com/v1`, `api openai-responses`,
  `apiKey: "$OPENAI_API_KEY"`), declaring `gpt-5.6-luna` and `gpt-5.6-terra`. A
  model missing from the selected provider's catalogue makes pi hang rather
  than fail, so the pinned provider and declared models are load-bearing.
- `odw.config.json`'s live `pi-luna-flex-high`, `pi-luna-flex-medium`,
  `pi-luna-flex`, and `pi-terra-flex-high` adapters invoke
  `pi -p --no-session --provider openai-flex` with the lane's `--model` and
  `--thinking` pinned and `{prompt}` on stdin. The packaged `pi-terra-flex`
  adapter remains for legacy/reference compatibility; the live route selects
  `pi-terra-flex-high`. The committed configuration deliberately omits a `-e`
  flag for the extension: a relative `-e` path resolves against the invoking
  process's working directory rather than the package root, so it would break
  under any other cwd; auto-load from `PI_CODING_AGENT_DIR` is the portable
  path.
- The CLI sets `PI_CODING_AGENT_DIR` to `adapters/pi/` (and
  `PI_SKIP_VERSION_CHECK=1`) so pi resolves its provider catalogue and
  extensions from Dakar's own config directory rather than any ambient pi
  configuration.

The legacy per-kind Codex routing (`gpt-5.5` high for source, medium for tests,
`gpt-5.4-mini` for docs/config, `gpt-5.3-codex-spark` for a cross-cutting
summary, via the `codex-low`/`codex-medium`/`codex-high` adapters) is retained
in `taskSpec()`, `buildTaskGraph()`, and `defaultTaskGraph()`, and still shapes
the illustrative task graph shown by `--dry-run`, but no live review dispatches
through it: the `deterministic-flex-v1` route uses `buildFlexFinderPlan()`
exclusively. The Codex adapters remain in `odw.config.json` for reference and
for the `legacy-route-final` git tag, which preserves a runnable pre-Flex arm
at the last commit before the deterministic host takeover.

Finder agents return candidates, not final conclusions. The Terra audit must
attempt to refute every candidate before it reaches the final result. Final
reports include only accepted findings.

When adding a new task kind, update these places together:

- the `taskKinds` configuration in `src/workflows/dakar-review/config.ts`,
  `flexPackKind()` and `buildFlexFinderPlan()` in
  `src/workflows/dakar-review/task-graph.ts` for the live route, and
  `buildTaskGraph()`/`taskSpec()` for the illustrative dry-run graph;
- the dry-run contract test in `tests/workflow-dry-run.test.mjs` and the
  finder-pack tests in `tests/workflow-task-graph.test.mjs`;
- the workflow contract section in `docs/design/initial-workflow.md`;
- user-facing behaviour in `docs/users-guide.md` if the change affects
  operators.

## 5. State helper conventions

`scripts/review-state.mjs` owns review-history behaviour. It computes the
unreviewed range and appends completed `[[reviews]]` TOML entries. Keep its
public commands stable:

```bash
node scripts/review-state.mjs prepare \
  --repo-root /path/to/repo \
  --base origin/main \
  --head HEAD
node scripts/review-state.mjs record < review.json
```

Tests that change range or state behaviour belong in
`tests/review-state.test.mjs` (plus its property and robustness suites). Tests
that change ODW dry-run or routed workflow contracts belong in
`tests/workflow-dry-run.test.mjs`. The remaining pure-module test files map
onto the source modules they exercise:

- `tests/workflow-pricing.test.mjs`: `pricing.ts` worked examples;
- `tests/workflow-admission.test.mjs`: `admission.ts` reserve-first
  inequalities;
- `tests/workflow-retry.test.mjs`: `retry.ts` jitter, backoff, and
  `worstCaseReviewSeconds()`;
- `tests/workflow-compact-audit.test.mjs`: `candidates.ts::compactForAudit()`
  dedup, ordering, and the `over_audit_cap` boundary;
- `tests/workflow-model-routing.test.mjs`: `model-routing.ts`, including the
  Flex lane roles;
- `tests/workflow-task-graph.test.mjs`: `task-graph.ts`, including
  `buildFlexFinderPlan()`;
- `tests/workflow-rendering.test.mjs`: the deterministic report's
  byte-stability across repeated runs of the same consolidated input;
- `tests/adapter-config.test.mjs`: the `adapters/pi/` extension, catalogue,
  and `odw.config.json` Flex adapter command shapes;
- `tests/workflow-orchestration.test.mjs`: end-to-end phase sequencing
  through the mock-agent-sequence helper in `tests/helpers/mock-agents.mjs`.

## 6. Documentation expectations

Update `docs/users-guide.md` for user-visible command, argument, result, or
state-path changes. Update this developer's guide for maintainer-facing
conventions. Update `docs/design/initial-workflow.md` for architecture and
component contract changes. Update `docs/dakar-review-design.md` when system
boundaries or verification invariants change. Use an Architecture Decision
Record when a narrow architectural choice is important to preserve
independently of the living design; proposed records must remain visibly
proposed until approved.

Run `npm run docs:check` (or `make docs-check`) when adding or changing
authored workflow or CLI symbols. `npm run docs:check` validates the published
example contract before running TypeDoc. The documentation scope and marker
convention are described in Section 1. The symbol gate is TypeDoc's
`notDocumented` validation, configured by `typedoc.json` over `bin`, `scripts`,
and `src/workflows/dakar-review`: every module must open with a
`/** … @module */` block and every exported declaration must carry a JSDoc
block. It requires 100% documentation of that surface, treats warnings as
errors, emits no documentation artefacts, and reports the qualified name of
each undocumented declaration. It excludes the generated
`workflows/dakar-review.js` artefact, ambient `*.d.ts` declarations, and tests;
JSON Schema constants are tagged `@internal` so their `description` fields
remain the per-field documentation. `make lint` and therefore `make check` run
it automatically.

The gate also validates the references inside those comments. `invalidLink`
rejects a `{@link …}` that names no symbol, and also one that resolves to a
symbol the documentation does not include, which is what a link to a
module-private constant does. `invalidPath` rejects a relative link in a
comment that names no file. When the target is deliberately internal, write the
reference as prose in backticks rather than as an `{@link}`.

Two settings promote findings to failures and they are not interchangeable.
`treatValidationWarningsAsErrors` promotes the `validation` findings only;
`treatWarningsAsErrors` promotes every other warning, most importantly an
unknown block tag, such as a `/** @file … */` header, which TypeDoc reports
while still exiting 0. Both are set. The broader flag currently subsumes the
narrower one, which is kept so that removing it later still leaves validation
findings fatal. `tests/docs-gate.test.mjs` holds a behavioural case for each of
the three validations and for `treatWarningsAsErrors`; each fails when its
setting is cleared. `treatValidationWarningsAsErrors` has no behavioural case
and cannot have one while the broader flag is set, precisely because the
broader flag subsumes it, so the configuration case is what holds it in place.
The suite's module comment records the mutation run behind each.

Three suites hold the chain together, and each covers a link the others cannot
see. `tests/docs-gate.test.mjs` proves the gate decides.
`tests/makefile-docs-gate.test.mjs` proves `make check` reaches it and that the
recipe does not ignore its exit status. `tests/ci-workflow-gate.test.mjs`
proves CI still invokes `make check`: it parses the workflow rather than
searching its text, requires a step whose whole run value is the command, and
requires neither that step nor its job to carry a condition. A condition is how
a gate is disarmed without the command changing, so the assertion is that the
`if` key is absent rather than that it holds any particular value.

Configuration resolution and range preparation no longer make agent calls at
all: both run as deterministic host code in the CLI before `odw run`, and a
failure there is reported by the CLI with stage `config` or `prepare`, never by
the workflow. Within the workflow, the two remaining phases are Review (the
Luna Flex finder fan-out) and Audit (the single Terra Flex call). An admission
refusal for the audit's own reservation returns `stage: "admission"` before any
model call. A finder call that exhausts its Flex retries downgrades that pack
(`lunaDowngrades`) rather than failing the review; the audit exhausting its
retries defers instead (`stage: "deferred"`, no `recordInput`). An audit that
returns without a valid verdict for every candidate fails closed with
`stage: "audit"` so nothing is recorded. Preserve the original error or refusal
text in each case. Fan-out review calls retain their separate null-slot
handling; the audit call retains its separate verdict-completeness handling.

## Checkpoint protocol

The CLI requests a planning pass from ODW. The host fingerprints semantic
arguments, schema, generated workflow, adapter configuration and the ordered
prompts. An invocation-local socket bridges the same ODW graph to a single
journal writer. It validates schema and assignment, flushes a replacement
journal before dispatch and after validation, and checks the exact audit
request and verdict IDs. Only ODW reconciles and compacts the candidate union.
A checksum detects accidental corruption within the trusted host.

The 25-pack synthetic Ishiban replay in `tests/checkpoint.test.mjs` forces
three timeouts and an audit timeout. Recovery needs 28 finder dispatches across
three invocations, avoiding 47 of 75 naive dispatches. The two audit attempts
are charged separately. Each entry records elapsed milliseconds and estimated
USD. The fake provider bills nothing.

## Optional change graph

The [related-change design](design/related-change-distribution.md) describes
the exchange algorithm. The helper is a separately locked Node package. Install
it with `npm ci --prefix adapters/codegraph --ignore-scripts` in the Dakar
checkout. The lock includes `smol-toml`, used by the indexer at runtime. The
Linux launcher requires `/usr/bin/bwrap`, `/usr/bin/prlimit`, `/lib`, `/lib64`,
and `/usr/lib`. It exposes the runtime, adapter and private snapshots
read-only, clears credentials, and isolates networking. It never installs a
dependency during review. The workflow still has no runtime dependencies.

Run
`bun test tests/change-distribution.test.mjs tests/change-graph-host.test.mjs`
for planner properties and host fixtures. For an end-to-end check, run a pinned
review with `--change-distribution graph`, then confirm that
`metrics.distribution.effective` is `graph` and that every task reports
`metrics.inspectedIndices` covering its zero-based assignment. The default path
route keeps the original response schema. Direct ODW callers must supply a
matching prepared packet to opt in. Rebuild both generated artefacts after
changing shared relation scores.

## Contract regression cases

`evals/contracts.json` pins source ranges, corrective parents, the SHA-256 of
each binary Git diff and a sanitized witness. Compare the old and new heads
against the same PR base. Confirm the failure before counting a hit and reject
the same claim on the corrected head. For Ishiban #204 the recommended removal
itself is the negative control. For Ghost Nyan #27 the later history rewrote
the feedback head. The pair starts at the corresponding metadata commit on the
reader-test lineage. For Velocetty #390 compare both parents before attributing
documentation changes.

Run baseline, finder only, then both switches. Replay the identical candidate
list for audit comparisons. Keep the policy, assignments and model settings
constant. Score behavioural findings, coverage, policy, duplicates and false
positives separately. Check exact anchors, severity, time, usage and admission
independently of reference overlap. A separate integration finder would require
another reservation and independent evidence of improved recall. It is excluded
from the default plan.

## Offline worker experiment

Run `bash tests/prepare-tools.sh` with the prerequisites in the
[user's guide](users-guide.md#offline-tooling-preparation). The test exercises
cold and repeated mixed builds, two simultaneous read-only workers, a corrupted
generated file, a changed head and a missing lock. Required failure must
precede adapter invocation. Git evidence remains in the original repository.
The isolated build reads raw committed blobs. The build namespace gets its own
network, temporary home, private source tree and toolchain. The probes remount
that tree read-only. The normal adapter sees the absolute snapshot as a
supporting path. This option does not sandbox arbitrary commands subsequently
chosen by a reviewer.

A four-shard offline comparison on Ibara used deterministic providers.
Unprepared, cold and warm wall times were 3.96, 6.70 and 3.59 seconds. User
plus system CPU was 1.21, 5.32 and 4.63 seconds, with peak RSS 107024, 180736
and 179488 KiB respectively. No model charges occurred. Admission estimates
were USD 0.015631, 0.015670 and 0.015670. The 9652 KiB tree took 3279 ms to
prepare and 510 ms to recheck with zero measured lock wait. A private target
copy requested with automatic reflinks took 10 ms and reported 9540 KiB, equal
to the original. Cargo reported a fresh build at the original source path in
100 ms. This does not establish physical block sharing or portability after
source relocation. Prefer one stable inspection tree and no worker rebuilds.
Never share a global writable target. Repeat on larger real projects before
enabling by default.
