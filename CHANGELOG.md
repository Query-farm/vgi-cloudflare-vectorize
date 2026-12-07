# Changelog

## 0.1.1 (2026-12-07)

- The repository root now carries this service's own agent task grader (`profiles/vectorize/vgi-agent-tests.yaml`) and `vgi-lint.toml` attaches `bin/vgi-cloudflare-vectorize-worker`. The combined files named tasks from all eleven services, so lint and release verification against this worker's own binary failed.

## 0.1.0 (2026-12-04)

Initial release of the Cloudflare service connectors.

- Added eleven Cloudflare service catalogs with 71 typed SQL functions and independent release exports.
- Added an authenticated Cloudflare Workers entrypoint, deployment configuration and an opt-in deployed HTTPS SQL verification gate.
- Kept Workers concurrency limits request-scoped so canceled requests cannot exhaust another caller's slots.
- Added fixed-service standalone binaries and Orchard Pass authenticated containers, with per-caller Cloudflare credentials.
- Verified the service catalogs through real SQL over stdio, launch, HTTP, and deployed Cloudflare Workers HTTPS.

Targets: @query-farm/vgi 0.52 · VGI protocol 3.4 · Haybarn 2.0.1rc3 · vgi-lint-check 2.x (unpinned)
