# Common tasks. `make help` lists them. Requires Bun (https://bun.sh) and uv (https://docs.astral.sh/uv/).
# managed-by: vgi-starters (language section below is typescript-specific)

HAYBARN_VERSION ?= 2.0.1rc3
# vgi-lint is deliberately not pinned: the gate tracks the current quality bar.
VGI_LINT        := uvx --prerelease=allow --from 'vgi-lint-check>=2,<3' vgi-lint lint --no-execute
LINT_ARGS       ?=
WORKER          := $(CURDIR)/bin/vgi-cloudflare-services-worker
TOOLS           := $(CURDIR)/.tools
HAYBARN_UNITTEST := $(TOOLS)/bin/haybarn-unittest
TRANSPORT       ?= stdio

.DEFAULT_GOAL := help
.PHONY: help build test test-unit test-sql test-sql-all lint lint-explain lint-ai fmt check run run-http debug tools template-diff clean
.PHONY: package package-check lint-catalogs test-hosted test-service-exports test-cloudflare-workers

WORKERS_CHECK_OUTPUT ?= .workers-check/run-$(shell date +%Y%m%d-%H%M%S)
WORKERS_CHECK_ARGS ?=

help: ## List the targets
	@awk 'BEGIN{FS=":.*## "} /^[a-zA-Z_-]+:.*## /{printf "  %-14s %s\n",$$1,$$2}' $(MAKEFILE_LIST)


build: ## Install the worker's dependencies into node_modules
	bun install --frozen-lockfile

package: build ## Build a standalone host-platform archive with all service launchers
	ci/package.sh

package-check: package tools ## Test the extracted production archive through SQL on all three transports
	HAYBARN_UNITTEST=$(HAYBARN_UNITTEST) ci/check-package.sh

test-service-exports: build tools ## Verify all eleven independent release packages through real SQL
	HAYBARN_UNITTEST=$(HAYBARN_UNITTEST) ci/check-service-exports.sh

tools: ## Install the pinned SQL test runner into .tools
	@test -x $(HAYBARN_UNITTEST) || { uv venv -q $(TOOLS) && uv pip install -q -p $(TOOLS) haybarn-unittest==$(HAYBARN_VERSION); }

fmt: ## Format the code
	bun x biome check --write .

lint: build ## Static checks: biome (format + lint), tsc --noEmit
	bun x biome ci .
	bun x tsc --noEmit

test-unit: build ## Unit tests (bun test)
	bun test

test-sql: build tools ## SQL tests through DuckDB: make test-sql TRANSPORT=stdio|launch|http
	WORKER="$(CURDIR)/bin/test-cloudflare-worker" RECIPES_WORKER="$(CURDIR)/bin/run-recipe" HAYBARN_UNITTEST=$(HAYBARN_UNITTEST) TRANSPORT=$(TRANSPORT) PYTHON="uv run --no-project python" ci/run-integration.sh

test-sql-all: ## SQL tests over every transport
	$(MAKE) test-sql TRANSPORT=stdio
	$(MAKE) test-sql TRANSPORT=launch
	$(MAKE) test-sql TRANSPORT=http

test-hosted: build tools ## Orchard Pass authentication, real SQL and caller credential isolation
	uv pip install -q -p $(TOOLS) haybarn==$(HAYBARN_VERSION) cryptography
	$(TOOLS)/bin/python ci/check-hosted.py

test-cloudflare-workers: build tools ## Opt-in: deploy temporary Cloudflare Workers, test HTTPS SQL, then delete them
	uv pip install -q -p $(TOOLS) haybarn==$(HAYBARN_VERSION) cryptography
	$(TOOLS)/bin/python ci/check-cloudflare-workers.py --runner $(HAYBARN_UNITTEST) --output $(WORKERS_CHECK_OUTPUT) $(WORKERS_CHECK_ARGS)

test: test-unit test-sql ## Unit + SQL tests

lint-explain: build ## Metadata quality report (vgi-lint, settings in vgi-lint.toml). LINT_ARGS="--format agent" for agents
	$(VGI_LINT) "$(WORKER)" $(LINT_ARGS)

lint-catalogs: build ## Strict metadata checks for the combined catalog and every independent worker
	bun run scripts/generate-agent-tasks.ts
	ci/lint-catalogs.sh $(LINT_ARGS)

lint-ai: ## Opt-in L3 check: an agent runs vgi-agent-tests.yaml and docs are reviewed (needs the claude CLI)
	@$(MAKE) --no-print-directory lint-explain LINT_ARGS="--ai $(LINT_ARGS)"

check: lint test-unit test-sql-all lint-catalogs test-hosted ## Core CI checks; release packaging also requires package-check and test-service-exports.

run: build ## Serve over stdio (what DuckDB launches)
	$(WORKER)

run-http: build ## Serve over HTTP on port 8000
	$(WORKER) --http --host 127.0.0.1 --port 8000

debug: build tools ## Run one query against the worker with debug logging on stderr
	@printf "LOAD vgi;\nATTACH 'cloudflare_services' (TYPE vgi, LOCATION '$(WORKER) --debug');\nSELECT cloudflare_services.main.greet('debug');\n" \
	  | uvx --from haybarn-cli==$(HAYBARN_VERSION) haybarn -no-agent

template-diff: ## Show upstream template changes since this project was created
	uv run --no-project python scripts/vgi_template.py template-diff --stat

clean: ## Remove build outputs and tool caches
	rm -rf node_modules .tools dist
