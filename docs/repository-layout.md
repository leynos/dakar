# Repository layout

This document explains the shape of the Dakar repository and the
responsibilities of its major paths. It is the canonical location for
repository-layout guidance; the [developer's guide](developers-guide.md) covers
build and contribution workflows instead.

Dakar builds an Open Dynamic Workflows (ODW) code-review workflow and the
installable `dakar-review` command-line interface (CLI). The ODW workflow is
authored as a typed module tree and compiled to a single-file artefact, so the
tree separates authored source from generated output.

## Top-level tree

The following tree is an orientation sketch. It highlights the paths a new
contributor must understand quickly and omits incidental files.

```plaintext
.
├── bin/                  User-facing CLI entry point
├── src/workflows/        Authored ODW workflow source (TypeScript)
├── workflows/            Generated single-file workflow artefact
├── scripts/              Build and support scripts
├── proofs/               Isolated LemmaScript toolchain for the kernel proof
├── tests/                bun:test suite for the CLI, scripts, and workflow
├── examples/             Illustrative configuration samples
├── schemas/              JSON Schemas for Dakar input files
├── evals/                Reference data for evaluating reviews
├── docs/                 Documentation set (see docs/contents.md)
│   ├── adrs/              Architecture decision records
│   ├── design/            Supplementary design notes
│   ├── execplans/         Living execution plans
│   └── rfcs/              Requests for comments
├── adapters/pi/          Dakar-owned pi provider catalogue and Flex extension
├── .github/workflows/    Continuous integration (CI) configuration
├── AGENTS.md             Repository contract for contributors and agents
├── Makefile              Commit-gate targets (formatting, lint, tests)
├── odw.config.json       ODW adapter and runtime configuration
├── package.json          Build and test tooling, pinned exactly
└── typos.toml            Generated spelling configuration
```

## Path responsibilities

The table below describes each major path, its ownership boundary, and any
notable conventions.

| Path                          | Responsibility                                                                                                                                                                                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bin/dakar-review.mjs`        | User-facing CLI. Reserves stdout for the final JSON or Markdown result; progress and diagnostics go to stderr.                                                                                                                                                                                                |
| `src/workflows/dakar-review/` | Authored ODW workflow source. Edit these modules rather than the generated artefact. `meta.js` remains plain JavaScript; sibling modules are erasable-syntax TypeScript using explicit `.ts` imports.                                                                                                         |
| `workflows/dakar-review.js`   | Generated single-file workflow artefact. Never edit by hand; regenerate with `make workflow-build` and commit alongside the source.                                                                                                                                                                           |
| `scripts/`                    | Build and support scripts: workflow build (`build-workflow.mjs`), docstring checks, CodeRabbit-style config and review-history state helpers, and the trusted instruction-discovery Git adapter.                                                                                                              |
| `tests/`                      | `bun:test` suite, run with `bun test`, covering the CLI, scripts, and workflow orchestration, including property and robustness tests. `tests/helpers/node-runtime.mjs` resolves the Node used for child processes.                                                                                           |
| `examples/`                   | Illustrative configuration samples, such as a CodeRabbit-style review configuration.                                                                                                                                                                                                                          |
| `schemas/`                    | Review policy JSON Schema (`dakar-review-policy.schema.json`), specified by the [review policy schema](review-policy-schema.md).                                                                                                                                                                              |
| `evals/coderabbit-rounds/`    | CodeRabbit review rounds pinned for benchmarking: one JSON record per round with its inline findings and pre-merge check results, described in its own `README.md`.                                                                                                                                           |
| `docs/`                       | Documentation set. The [contents file](contents.md) is the index; ADRs and RFCs use the canonical `adrs/adr-nnnn-title-slug.md` and `rfcs/rfc-nnnn-title-slug.md` paths.                                                                                                                                      |
| `adapters/pi/`                | Dakar-owned pi provider catalogue and Flex extension: committed `models.json` (custom `openai-flex` provider) and `extensions/flex-tier.ts` (service-tier injection plus usage reporting, auto-loaded via `PI_CODING_AGENT_DIR` set by the CLI). pi's runtime state files written beside them are gitignored. |
| `docs/design/`                | Supplementary design notes that expand on the primary design document.                                                                                                                                                                                                                                        |
| `docs/adrs/`                  | Accepted and proposed architectural decisions named with four-digit serials.                                                                                                                                                                                                                                  |
| `docs/execplans/`             | Living execution plans that record scope, progress, and lessons for individual pieces of work.                                                                                                                                                                                                                |
| `docs/rfcs/`                  | Proposed changes awaiting technical review, named with four-digit serials.                                                                                                                                                                                                                                    |
| `proofs/`                     | Isolated LemmaScript package with its own exact pin and lockfile, installed only by `make proofs` and CI's proof job.                                                                                                                                                                                         |
| `.github/workflows/`          | CI configuration that runs the commit gates.                                                                                                                                                                                                                                                                  |
| `AGENTS.md`                   | The repository contract that contributors and agents must follow.                                                                                                                                                                                                                                             |
| `Makefile`                    | Commit-gate targets. `make check` runs formatting, linting, type checks, workflow freshness, the ODW dry run, tests, and the kernel proof when the pinned Dafny is available.                                                                                                                                 |

## Generated paths

Some paths hold generated output and must not be edited directly.

- `workflows/dakar-review.js` is compiled from `src/workflows/dakar-review/`.
  `make workflow-freshness` rejects a stale artefact.
- `typos.toml` is regenerated by `make spelling` from the live shared
  dictionary and the `typos.local.toml` overlay. Never edit it by hand.
- `src/workflows/dakar-review/instruction-scope-kernel.dfy.gen` is generated by
  `make proofs` from the annotated kernel. Never edit it; helper lemmas belong
  in `instruction-scope-kernel.dfy`.
