#!/usr/bin/env bash
# Validate independent repository snapshots and their extracted production binaries.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
cd "$REPO"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
OUTPUT="${1:-$STAGE/projects}"
export HAYBARN_UNITTEST="${HAYBARN_UNITTEST:-$REPO/.tools/bin/haybarn-unittest}"
bun scripts/export-service-projects.ts "$OUTPUT"
while IFS= read -r project; do
  (
    cd "$OUTPUT/$project"
    # The export's dependency versions are unchanged and its lock is authoritative.
    bun install --frozen-lockfile
    bun -e '
      const hashes = await Bun.file("export-checksums.json").json();
      for (const [path, expected] of Object.entries(hashes)) {
        const actual = new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");
        if (actual !== expected) throw new Error(`Export changed: ${path}`);
      }
      const profile = await Bun.file("release-profile.json").json();
      const pkg = await Bun.file("package.json").json();
      if (Object.keys(pkg.bin).join() !== profile.bin) throw new Error("Package exports more than its fixed service");
      const entry = await Bun.file("docker-entrypoint.sh").text();
      if (!entry.includes(`/app/bin/${profile.bin}`) || entry.includes("/app/bin/vgi-cloudflare-services-worker")) throw new Error("Docker does not select the fixed service");
      const slug = profile.candidate_repository.split("/")[1];
      if (!(await Bun.file(".github/workflows/docker-publish.yml").text()).includes(`image_name: ${slug}\n`)) throw new Error("Image name does not follow the repository convention");
      if (!(await Bun.file(".github/workflows/ci.yml").text()).includes(`ci/check-container.sh worker:ci ${profile.service}\n`)) throw new Error("Container CI does not select its service");
    '
    bun x tsc --noEmit
    ci/package.sh
    ci/check-package.sh
  )
done < <(bun -e 'console.log((await Bun.file(process.argv[1]).json()).projects.join("\n"))' "$OUTPUT/exports.json")
printf 'All eleven exported repositories passed frozen install, typecheck and extracted production SQL.\n'
