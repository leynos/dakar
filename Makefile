.PHONY: check fmt check-fmt docs-check lint biome-lint oxlint-lint typecheck markdownlint nixie test spelling \
	workflow-build workflow-freshness workflow-check proofs proofs-if-available review-rules

REVIEW_RULES ?= examples/df12-code-review.yaml

MD_FILES := $(shell git ls-files '*.md')
# Explicit bin/ and scripts/ entries, then every tracked test module via a glob
# so a newly added test cannot silently escape the node --check pre-flight.
NODE_MODULES := bin/dakar-review.mjs bin/dakar-review.bundle.mjs scripts/build-cli.mjs scripts/build-workflow.mjs scripts/check-tested-examples.mjs scripts/instruction-discovery.mjs scripts/live-review-harness.mjs scripts/odw-config.mjs scripts/odw-result-poll.mjs scripts/review-config.mjs scripts/review-state.mjs scripts/tested-examples.mjs $(shell git ls-files 'tests/*.test.mjs' 'tests/helpers/*.mjs')
UV ?= $(if $(wildcard $(HOME)/.local/bin/uv),$(HOME)/.local/bin/uv,uv)
# The spelling builder runs directly, at its release tag, because the spelling
# baseline requires that form and the vendored `scripts/uv_gate.py` helper
# accepts only a full commit. The helper is byte for byte the shared-actions
# copy; the cache locations are uv's own, with no override here.
TYPOS_CONFIG_BUILDER_VERSION ?= v0.1.3
TYPOS_CONFIG_BUILDER = $(UV) tool run --python 3.14 --from \
	"git+https://github.com/leynos/typos-config-builder.git@$(TYPOS_CONFIG_BUILDER_VERSION)" \
	typos-config-builder

# The kernel proof is verified only against this pinned prover. CI installs the
# matching release archive; a host with a different Dafny skips the proof.
DAFNY_VERSION ?= 4.11.0

MDLINT ?= $(shell command -v markdownlint-cli2 2>/dev/null || printf '%s' "$$HOME/.bun/bin/markdownlint-cli2")
# `make fmt` and `make check-fmt` call mdtablefix directly. `--git` selects the
# Markdown files Git tracks and `--include-untracked` adds the untracked files
# Git does not ignore, so a new document is formatted before it is staged.
# Both modes need mdtablefix 0.6.0 or later; CI pins the version at the
# install-mdtablefix step.
MDTABLEFIX ?= mdtablefix
MDTABLEFIX_SELECT = --git --include-untracked
MDTABLEFIX_RULES = --wrap --renumber --breaks --ellipsis --fences

check: check-fmt lint typecheck workflow-check test spelling proofs-if-available

fmt:
	$(MDTABLEFIX) --in-place $(MDTABLEFIX_SELECT) $(MDTABLEFIX_RULES)
	@unset FORCE_COLOR; $(MDLINT) --fix "**/*.md"

check-fmt:
	@printf '%s\n' "Checking whitespace and final newlines..."
	@! git ls-files -z -- bin docs scripts tests workflows AGENTS.md install.sh | \
		xargs -0 -r grep -n '[[:blank:]]$$'
	@git ls-files -z -- bin docs scripts tests workflows AGENTS.md install.sh | \
		xargs -0 -r sh -c 'for file do test "$$(tail -c 1 "$$file")" = "" || { printf "%s: missing final newline\n" "$$file"; exit 1; }; done' sh
	$(MDTABLEFIX) --check $(MDTABLEFIX_SELECT) $(MDTABLEFIX_RULES)

lint: biome-lint oxlint-lint markdownlint nixie docs-check review-rules

review-rules:
	@$(UV_ENV) npm run lint:review-yaml -- "$(REVIEW_RULES)"
	@$(UV_ENV) npm run lint:review-schema -- "$(REVIEW_RULES)"

# Enforce sub-10 cognitive complexity on the authored CLI and SARIF sources.
biome-lint:
	@npm run lint:complexity

oxlint-lint:
	@npm run lint:oxlint

docs-check:
	@npm run docs:check

typecheck:
	@for file in $(NODE_MODULES); do node --check "$$file"; done
	@npm run typecheck
	@npm run odw:dry-run

markdownlint: spelling
	@npm run markdownlint

spelling:
	$(TYPOS_CONFIG_BUILDER) gate --repository .

nixie:
	@npm run nixie

test:
	@npm test

# The LemmaScript toolchain installs into the isolated `proofs/` package, so
# its large dependency tree never reaches the root install or the shipped CLI.
proofs: proofs/node_modules
	@cd proofs && npx lsc check --backend=dafny ../src/workflows/dakar-review/instruction-scope-kernel.ts

proofs/node_modules: proofs/package-lock.json
	@npm ci --ignore-scripts --prefix proofs

proofs-if-available:
	@if command -v dafny >/dev/null 2>&1 && dafny --version | grep -q '^$(DAFNY_VERSION)'; then \
		$(MAKE) proofs; \
	else \
		printf '%s\n' 'proofs skipped: Dafny $(DAFNY_VERSION) not found'; \
	fi

workflow-build:
	@npm run workflow:build
	@npm run cli:build

workflow-freshness:
	@npm run workflow:freshness

workflow-check: workflow-freshness
	@npm run cli:freshness
