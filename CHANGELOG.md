# Changelog

## 0.1.0 (unreleased)

Initial worker generated from the VGI starter template.

- Added eleven Cloudflare service catalogs with 71 typed SQL functions and independent release exports.
- Added an authenticated Cloudflare Workers entrypoint, deployment configuration and an opt-in deployed HTTPS SQL verification gate.
- Kept Workers concurrency limits request-scoped so canceled requests cannot exhaust another caller's slots.

Targets: @query-farm/vgi 0.52 · VGI protocol 3.4 · Haybarn 2.0.1rc3 · vgi-lint-check 2.x (unpinned)
