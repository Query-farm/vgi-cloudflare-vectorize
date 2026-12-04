#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
cd "$REPO"
ARCHIVE="${1:-$(cat dist/package-path.txt)}"
bun -e 'const p=process.argv[1]; const want=(await Bun.file(p+".sha256").text()).trim().split(/\s+/)[0]; const got=new Bun.CryptoHasher("sha256").update(await Bun.file(p).arrayBuffer()).digest("hex"); if(want!==got) throw new Error("SHA-256 mismatch")' "$ARCHIVE"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
tar -xzf "$ARCHIVE" -C "$STAGE" --strip-components=1
test ! -e "$STAGE/tests"
test ! -e "$STAGE/src"
test ! -e "$STAGE/node_modules"
cmp "$STAGE/vgi-agent-tests.yaml" profiles/vectorize/vgi-agent-tests.yaml
bun scripts/check-service-project.ts vectorize "$STAGE/bin/vgi-cloudflare-vectorize-worker"
