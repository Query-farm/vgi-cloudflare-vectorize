/** Produce reviewable, fixed-service repository candidates from the canonical source. */
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCatalog, SERVICE_NAMES } from "../src/catalog.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (await Bun.file(join(root, "release-profile.json")).exists()) {
  throw new Error("Regenerate release snapshots from the canonical repository, not from an exported candidate.");
}
const output = process.argv[2] ? resolve(process.argv[2]) : undefined;
if (!output || process.argv.length !== 3)
  throw new Error("Usage: bun scripts/export-service-projects.ts /absolute/new-output-directory");
if (output === root || !(relative(root, output) === ".." || relative(root, output).startsWith("../")))
  throw new Error("Export outside the canonical repository.");
try {
  await lstat(output);
  throw new Error(`Refusing to replace an existing path: ${output}`);
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
const git = async (...args: string[]) => {
  const child = Bun.spawn(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [text, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code) throw new Error(error);
  return text;
};
const files = (await git("ls-files", "--cached", "--others", "--exclude-standard", "-z"))
  .split("\0")
  .filter(Boolean)
  .filter((path) =>
    /^(?:src|scripts|ci|tests|test|docs|examples|profiles|bin|\.github)\//.test(path)
      ? /\.(?:ts|py|sh|json|yml|yaml|toml|md|test)$/.test(path) ||
        path.startsWith("bin/") ||
        /(?:^|\/)Dockerfile(?:\.[a-z_]+)?$/.test(path)
      : [
          "package.json",
          "bun.lock",
          "tsconfig.json",
          "biome.json",
          "wrangler.jsonc",
          "Makefile",
          "Dockerfile",
          "docker-entrypoint.sh",
          "README.md",
          "LICENSE",
          "AGENTS.md",
          "CLAUDE.md",
          "CHANGELOG.md",
          ".dockerignore",
          ".gitignore",
          ".vgi-starter.json",
          "vgi-lint.toml",
          "vgi-agent-tests.yaml",
        ].includes(path),
  )
  .sort();
const sourceFiles: Record<string, string> = {};
const sourceContents = new Map<string, { bytes: Uint8Array; mode: number }>();
for (const path of files) {
  const stat = await lstat(join(root, path));
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Export accepts regular source files only: ${path}`);
  const bytes = await readFile(join(root, path));
  sourceContents.set(path, { bytes, mode: stat.mode & 0o777 });
  sourceFiles[path] = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}
const source = {
  canonical_commit: (await git("rev-parse", "HEAD")).trim(),
  canonical_dirty: Boolean((await git("status", "--porcelain")).trim()),
  files_sha256: sourceFiles,
};
const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const workersConfig = JSON.parse((await readFile(join(root, "wrangler.jsonc"), "utf8")).replace(/^\s*\/\/.*$/gm, ""));
const stage = `${output}.tmp-${process.pid}`;
await mkdir(dirname(output), { recursive: true });
await mkdir(stage);
const write = async (dir: string, path: string, text: string, executable = false) => {
  await mkdir(dirname(join(dir, path)), { recursive: true });
  await writeFile(join(dir, path), text);
  if (executable) await chmod(join(dir, path), 0o755);
};
const replaceOnce = (text: string, from: string, to: string) => {
  if (text.split(from).length !== 2) throw new Error(`Expected one template anchor: ${from}`);
  return text.replace(from, to);
};
try {
  for (const service of SERVICE_NAMES) {
    const slug = `vgi-cloudflare-${service.replaceAll("_", "-")}`;
    const bin = `${slug}-worker`;
    const entry = `src/entries/${service}.ts`;
    const directory = join(stage, slug);
    for (const path of files) {
      const content = sourceContents.get(path);
      if (!content) throw new Error(`Missing captured source: ${path}`);
      await mkdir(dirname(join(directory, path)), { recursive: true });
      await writeFile(join(directory, path), content.bytes);
      await chmod(join(directory, path), content.mode);
    }
    const profile = {
      service,
      repository: `Query-farm/${slug}`,
      bin,
      entry,
      version: packageJson.version,
    };
    await write(directory, "release-profile.json", `${JSON.stringify(profile, null, 2)}\n`);
    // The repository root is what vgi-lint, Orchard and release verification read, so it
    // carries this service's own grader and attaches this service's own binary; the
    // combined files would name tasks this worker doesn't publish.
    await write(
      directory,
      "vgi-agent-tests.yaml",
      await readFile(join(root, `profiles/${service}/vgi-agent-tests.yaml`), "utf8"),
    );
    await write(
      directory,
      "vgi-lint.toml",
      replaceOnce(
        await readFile(join(root, "vgi-lint.toml"), "utf8"),
        'location = "bin/vgi-cloudflare-services-worker"',
        `location = "bin/${bin}"`,
      ),
    );
    await write(directory, "source-snapshot.json", `${JSON.stringify(source, null, 2)}\n`);
    await write(
      directory,
      "wrangler.jsonc",
      `${JSON.stringify({ ...workersConfig, name: slug, vars: { ...workersConfig.vars, CLOUDFLARE_SERVICE: service } }, null, 2)}\n`,
    );
    await write(
      directory,
      "package.json",
      `${JSON.stringify({ ...packageJson, name: `@query-farm/${slug}`, description: createCatalog(service).comment, bin: { [bin]: `bin/${bin}` } }, null, 2)}\n`,
    );
    await write(
      directory,
      `bin/${bin}`,
      `#!/bin/sh\nhere="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexec bun run "$here/../${entry}" "$@"\n`,
      true,
    );
    for (const [path, replacements] of [
      [
        ".github/workflows/release.yml",
        [
          ["bin: vgi-cloudflare-services-worker", `bin: ${bin}`],
          ["entry: src/worker.ts", `entry: ${entry}`],
          [
            "version_check_cmd: ci/check-version.sh",
            `version_check_cmd: ci/check-version.sh\n      include: README.md,LICENSE,profiles/${service}/vgi-agent-tests.yaml,release-profile.json,source-snapshot.json`,
          ],
        ],
      ],
      [".github/workflows/docker-publish.yml", [["image_name: vgi-cloudflare-services-worker", `image_name: ${slug}`]]],
      [
        "Dockerfile",
        [
          ['image.title="vgi-cloudflare-services-worker"', `image.title="${bin}"`],
          ['image.source="https://github.com/Query-farm"', `image.source="https://github.com/Query-farm/${slug}"`],
        ],
      ],
      [
        "src/meta.ts",
        [
          [
            'export const SOURCE_URL = "https://github.com/Query-farm";',
            `export const SOURCE_URL = "https://github.com/Query-farm/${slug}";`,
          ],
          [
            "// Source is local until this repository is published.",
            "// Repository identity for this fixed-service release.",
          ],
          [
            '"vgi.support_contact": "https://github.com/Query-farm",',
            `"vgi.support_contact": "https://github.com/Query-farm/${slug}/issues",`,
          ],
          [
            '"vgi.support_policy_url": "https://query.farm",',
            `"vgi.support_policy_url": "https://github.com/Query-farm/${slug}#support",`,
          ],
        ],
      ],
    ] as const) {
      let text = await readFile(join(root, path), "utf8");
      for (const [from, to] of replacements) text = replaceOnce(text, from, to);
      await write(directory, path, text);
    }
    await write(
      directory,
      "docker-entrypoint.sh",
      (await readFile(join(root, "docker-entrypoint.sh"), "utf8")).replaceAll(
        "/app/bin/vgi-cloudflare-services-worker",
        `/app/bin/${bin}`,
      ),
      true,
    );
    await write(
      directory,
      ".github/workflows/ci.yml",
      `${replaceOnce(await readFile(join(root, ".github/workflows/ci.yml"), "utf8"), "ci/check-container.sh worker:ci", `ci/check-container.sh worker:ci ${service}`)}\n  fixed-release:\n    name: Fixed service production SQL\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: oven-sh/setup-bun@v2\n      - uses: astral-sh/setup-uv@v6\n      - run: make build tools\n      - run: bun scripts/check-service-project.ts\n`,
    );
    await write(
      directory,
      "ci/package.sh",
      `#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
cd "$REPO"
VERSION="$(bun -e 'console.log((await Bun.file("package.json").json()).version)')"
PLATFORM="$(bun -e 'console.log(process.platform)')"
ARCH="$(bun -e 'console.log(process.arch)')"
NAME="${slug}-v$VERSION-$PLATFORM-$ARCH"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/$NAME/bin" dist
SUFFIX=""
if [ "$PLATFORM" = win32 ]; then SUFFIX=.exe; fi
bun build ${entry} --compile --outfile "$STAGE/$NAME/bin/${bin}$SUFFIX"
cp LICENSE README.md release-profile.json source-snapshot.json "$STAGE/$NAME/"
cp profiles/${service}/vgi-agent-tests.yaml "$STAGE/$NAME/vgi-agent-tests.yaml"
cp -R docs "$STAGE/$NAME/docs"
COPYFILE_DISABLE=1 tar -czf "dist/$NAME.tar.gz" -C "$STAGE" "$NAME"
bun -e 'const p=process.argv[1]; console.log(new Bun.CryptoHasher("sha256").update(await Bun.file(p).arrayBuffer()).digest("hex")+"  "+p.split("/").at(-1))' "dist/$NAME.tar.gz" > "dist/$NAME.tar.gz.sha256"
printf '%s\\n' "$REPO/dist/$NAME.tar.gz" > dist/package-path.txt
`,
      true,
    );
    await write(
      directory,
      "ci/check-package.sh",
      `#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
cd "$REPO"
ARCHIVE="\${1:-$(cat dist/package-path.txt)}"
bun -e 'const p=process.argv[1]; const want=(await Bun.file(p+".sha256").text()).trim().split(/\\s+/)[0]; const got=new Bun.CryptoHasher("sha256").update(await Bun.file(p).arrayBuffer()).digest("hex"); if(want!==got) throw new Error("SHA-256 mismatch")' "$ARCHIVE"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
tar -xzf "$ARCHIVE" -C "$STAGE" --strip-components=1
test ! -e "$STAGE/tests"
test ! -e "$STAGE/src"
test ! -e "$STAGE/node_modules"
cmp "$STAGE/vgi-agent-tests.yaml" profiles/${service}/vgi-agent-tests.yaml
bun scripts/check-service-project.ts ${service} "$STAGE/bin/${bin}"
`,
      true,
    );
    const title = createCatalog(service).tags?.["vgi.title"] ?? service;
    await write(directory, "docs/canonical-platform.md", await readFile(join(root, "README.md"), "utf8"));
    await write(
      directory,
      "README.md",
      `# ${title}\n\n${createCatalog(service).comment}\n\nThis repository builds one fixed service, \`${service}\`, from the shared Cloudflare connector source. Its production command is \`${bin}\`; the standalone release and Docker image expose only this service. The SQL catalog remains \`cloudflare_services\`, and the schema is \`${service}\`.\n\n\`bun install --frozen-lockfile\` installs the build dependencies. Run \`bin/${bin}\` for stdio, or append \`--http --host 127.0.0.1 --port 8000\` for HTTP.\n\n\`\`\`sql\nATTACH 'cloudflare_services' (TYPE vgi, LOCATION 'github-auto://Query-farm/${slug}@v${packageJson.version}');\nCREATE SECRET cloudflare_data (TYPE cloudflare_services, api_token 'your-token', account_id 'your-account-id');\n\`\`\`\n\nRead the [service documentation](docs/) for functions, permissions, limits and explicit mutation semantics. [Platform and hosted authentication documentation](docs/canonical-platform.md) describes Orchard Pass configuration and credential isolation. The Docker entrypoint always selects \`${service}\`; it accepts the same HTTP/stdio transport options and refuses \`--service\`.\n\nRun \`make check\` for shared regression coverage, \`bun scripts/check-service-project.ts\` for the selected compiled entry over all three transports, and \`make package-check\` for its extracted standalone archive. Release workflows compile \`${entry}\` and publish only \`${bin}\`. Local archives exclude mocks and credentials.\n\n\`source-snapshot.json\` records the canonical source commit, dirty state and source file hashes. \`release-profile.json\` records this repository candidate's fixed entrypoint. Development fixes belong in the canonical source before regenerating all affected candidates; these are synchronized release snapshots, not independent implementations. See [distribution maintenance](docs/distribution.md).\n\n## Support\n\nReport issues at https://github.com/Query-farm/${slug}/issues. Include the version, function and sanitized error; never include credentials or private data.\n`,
    );
    const hashes: Record<string, string> = {};
    const walk = async (path: string) => {
      for (const item of await readdir(path, { withFileTypes: true })) {
        const child = join(path, item.name);
        if (item.isDirectory()) await walk(child);
        else
          hashes[relative(directory, child)] = new Bun.CryptoHasher("sha256")
            .update(await readFile(child))
            .digest("hex");
      }
    };
    await walk(directory);
    await write(directory, "export-checksums.json", `${JSON.stringify(hashes, null, 2)}\n`);
  }
  await write(
    stage,
    "exports.json",
    `${JSON.stringify({ version: packageJson.version, canonical_commit: source.canonical_commit, canonical_dirty: source.canonical_dirty, published: false, projects: SERVICE_NAMES.map((service) => `vgi-cloudflare-${service.replaceAll("_", "-")}`) }, null, 2)}\n`,
  );
  await rename(stage, output);
  process.stdout.write(`Exported ${SERVICE_NAMES.length} unpublished service repository candidates to ${output}\n`);
} catch (error) {
  await rm(stage, { recursive: true, force: true });
  throw error;
}
