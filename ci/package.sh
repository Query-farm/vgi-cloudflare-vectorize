#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
cd "$REPO"
VERSION="$(bun -e 'console.log((await Bun.file("package.json").json()).version)')"
PLATFORM="$(bun -e 'console.log(process.platform)')"
ARCH="$(bun -e 'console.log(process.arch)')"
NAME="vgi-cloudflare-vectorize-v$VERSION-$PLATFORM-$ARCH"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/$NAME/bin" dist
SUFFIX=""
if [ "$PLATFORM" = win32 ]; then SUFFIX=.exe; fi
bun build src/entries/vectorize.ts --compile --outfile "$STAGE/$NAME/bin/vgi-cloudflare-vectorize-worker$SUFFIX"
cp LICENSE README.md release-profile.json source-snapshot.json "$STAGE/$NAME/"
cp profiles/vectorize/vgi-agent-tests.yaml "$STAGE/$NAME/vgi-agent-tests.yaml"
cp -R docs "$STAGE/$NAME/docs"
COPYFILE_DISABLE=1 tar -czf "dist/$NAME.tar.gz" -C "$STAGE" "$NAME"
bun -e 'const p=process.argv[1]; console.log(new Bun.CryptoHasher("sha256").update(await Bun.file(p).arrayBuffer()).digest("hex")+"  "+p.split("/").at(-1))' "dist/$NAME.tar.gz" > "dist/$NAME.tar.gz.sha256"
printf '%s\n' "$REPO/dist/$NAME.tar.gz" > dist/package-path.txt
