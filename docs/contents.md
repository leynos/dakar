# Documentation contents

This is the index for Dakar's documentation set. Start here to find the right
document for a task, then follow the inline links.

- [Documentation contents](contents.md) — this index; readers can confirm
  they are at the top of the documentation set.

## Guides

- [User's guide](users-guide.md) — run the `dakar-review` workflow on a branch,
  understand what it reviews, where review history is stored, and how to read
  the results.
- [Developer's guide](developers-guide.md) — build, test, and extend the
  compiled Open Dynamic Workflows (ODW) review workflow as a maintainer.
- [Documentation style guide](documentation-style-guide.md) — conventions for
  authoring documentation across df12 Productions projects.

## Migration

- [0.2.0 behaviour migration guide](v0-2-0-migration-guide.md) — trusted
  instruction loading, instruction-file bounds and warnings, and the
  `--no-context-files` agent change.
- [0.1.0 behaviour migration guide](v0-1-0-migration-guide.md) — changes to
  optional context tools, reasoning defaults, token estimates, and result
  retrieval telemetry.
- [0.1 installation migration guide](migration-0.1.md) — migrate from direct
  Bun global installation to `./install.sh`, including prerequisites and safe
  installer-lock recovery.

## Design documents

- [Dakar review design](dakar-review-design.md) — the living architecture
  reference for the review workflow: constraints, data flow, and intended
  evolution.
- [Distributing related changes across review shards](design/related-change-distribution.md)
  — a proposal for graph-based assignment, shared evidence, and coverage checks.
- [Initial workflow design](design/initial-workflow.md) — the design of the
  first routed divide-and-conquer review pass and the compiled-source boundary.
- [Review skill design](review-skill-design.md) — the pinned evaluation
  fixtures, remote replay tags, recorded live runs, and maintenance guidance
  behind the `dakar-review` skill in `skills/dakar-review/`.

## Decision records

- [ADR 0001: Compile the ODW workflow from TypeScript](adrs/adr-0001-compile-odw-workflow-from-typescript.md)
  — why the workflow is authored as a typed module tree compiled to a single
  artefact.
- [ADR 0002: Deterministic review stages and Flex-tier residual judgement](adrs/adr-0002-deterministic-tiered-review-cost.md)
  — why deterministic host logic runs first and residual judgement uses
  Flex-tier models under a cost budget.
- [ADR 0003: Add Oxlint application rules](adrs/adr-0003-linting-strategy.md) —
  the pinned Unicorn and deslop profiles, application lint scope, and their one
  documented rule conflict.
- [ADR 0004: Scope nested AGENTS.md instructions by directory ancestry](adrs/adr-0004-scope-nested-agents-instructions.md)
  — the applicability rule, precedence order, trust boundary, and diagnostic
  codes for nested instruction files.

## Requests for comments

- [RFC 0001: Dispatch pre-merge custom checks](rfcs/rfc-0001-pre-merge-check-dispatch.md)
  — how instruction-only pre-merge checks should reach the model, the options
  compared, and the CodeRabbit benchmark that will choose between them.

## Reference

- [Repository layout](repository-layout.md) — the shape of the tree and the
  responsibilities of its major paths.
- [Roadmap](roadmap.md) — the outcome-oriented delivery sequence derived from
  the review design.
- [Complexity antipatterns and refactoring strategies](complexity-antipatterns-and-refactoring-strategies.md)
  — reference guidance on recognizing and reducing code complexity.
- [Review policy schema](review-policy-schema.md) — the CodeRabbit v2 subset
  and Dakar extensions accepted in review policy files, as implemented by
  `schemas/dakar-review-policy.schema.json` and validated by the CLI. See
  [changes from the earlier parser](review-policy-schema.md#changes-from-the-earlier-parser)
  for behaviour that changed.

## Execution plans

- [Execution plans](execplans/) — living plans that record scope, progress, and
  lessons for individual pieces of work.
  - [Design the incremental ODW review workflow](execplans/initial-workflow-design.md)
    — plan for the initial workflow design.
  - [Build the incremental ODW review workflow](execplans/initial-workflow-build.md)
    — plan for the initial workflow build.
  - [Implement the routed divide-and-conquer workflow](execplans/divide-and-conquer-workflow.md)
    — plan for the routed finder-and-verifier pass.
  - [Compile the review workflow from typed modules](execplans/compile-dakar-review-workflow.md)
    — plan for moving the workflow to a compiled TypeScript source boundary.
  - [Implement the ADR 0002 deterministic-tiered review route](execplans/api-key-support.md)
    — completed plan for the deterministic-flex route, its live validation,
    and the df12-build gate enablement.
  - [Specify nested `AGENTS.md` discovery and precedence](execplans/2-3-1-specify-nested-agents-md-files.md)
    — plan for roadmap item 2.3.1: instruction scope, precedence, and
    diagnostics for nested `AGENTS.md` files.
