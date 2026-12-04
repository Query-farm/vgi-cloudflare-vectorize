#!/usr/bin/env bash
# Each isolated catalog has its own public tasks and private grader sidecar.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
cd "$REPO"
uvx --prerelease=allow --from 'vgi-lint-check>=2,<3' vgi-lint lint \
  "$REPO/bin/vgi-cloudflare-services-worker" --no-execute --fail-on info "$@"
while IFS= read -r service; do
  (
    cd "$REPO/profiles/$service"
    uvx --prerelease=allow --from 'vgi-lint-check>=2,<3' vgi-lint lint \
      "$REPO/bin/vgi-cloudflare-${service//_/-}-worker" --no-execute --fail-on info "$@"
  )
done < <(bun -e 'import { SERVICE_NAMES } from "./src/catalog.ts"; process.stdout.write(SERVICE_NAMES.join("\n") + "\n")')
