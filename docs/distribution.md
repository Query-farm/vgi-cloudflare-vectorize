# Standalone distribution

Run `make package` to build a host-platform `.tar.gz` in `dist/`, with a matching SHA-256 file. Bun is required for building, but the resulting executable contains its runtime. The archive contains:

- `bin/vgi-cloudflare-services-worker`, the combined production executable.
- Eleven service launchers that invoke the adjacent executable with `--service`.
- `manifest.json`, recording version, target platform, architecture, Bun, VGI SDK and service names.
- README, license and service documentation.

The archive excludes source code, `node_modules`, mock APIs and credentials. On Unix, the service launchers use `/bin/sh`; the combined binary runs directly. Extract the archive and use an absolute worker path in SQL:

```sql
ATTACH 'cloudflare_services' (
  TYPE vgi,
  LOCATION '/absolute/path/to/extracted/bin/vgi-cloudflare-services-worker'
);
```

A service launcher exposes only its corresponding schema while keeping the same catalog name:

```sql
ATTACH 'cloudflare_services' (
  TYPE vgi,
  LOCATION '/absolute/path/to/extracted/bin/vgi-cloudflare-kv-worker'
);

CREATE SECRET cloudflare_data (
  TYPE cloudflare_services,
  API_TOKEN 'your-token',
  ACCOUNT_ID 'your-account-id'
);

SELECT key, octet_length(value) AS bytes
FROM cloudflare_services.kv.bytes('namespace-id', 'document');
```

The same executable accepts `--http --host 127.0.0.1 --port 8000` and the VGI launch transport. Production HTTP hosting needs the authentication and network configuration described in the main README.

`make package-check` rebuilds, verifies the checksum, extracts to a temporary directory and runs the complete three Cloudflare service SQL suites through Haybarn/VGI over stdio, launch and HTTP. It also attaches every service launcher and verifies its schema. During these tests the production executable runs with a PATH that excludes Bun, from the extracted directory, against a separate loopback fixture process. The fixture never enters the archive. API credentials are disposable fixture values, and no live Cloudflare account is accessed.

The package check requires Bun for the external fixture and Haybarn test tooling for SQL verification; end users need neither of those to execute the compiled worker. To verify an existing archive without rebuilding:

```sh
make tools
ci/check-package.sh /absolute/path/to/archive.tar.gz
```

Local package builds target the current host. The existing release workflow retains its separate cross-platform standalone release matrix; publishing remains an explicit repository operation. The CI package job validates the host archive on Ubuntu before a change is accepted.

## Independent Orchard connector releases

Orchard currently discovers one connector per public repository. The canonical source therefore supports eleven independent release snapshots, each with a fixed production entrypoint in `src/entries/`. These entrypoints reject `--service`; the selected schema is part of the executable. They share the `cloudflare_services` SQL catalog and credential type. Attach multiple services with catalog aliases when using more than one in a SQL session.

Generate local, unpublished repository candidates into a **new directory outside this repository**:

```sh
bun scripts/export-service-projects.ts /absolute/new-directory
```

The generator refuses to overwrite an existing directory. It creates candidates named `vgi-cloudflare-browser`, `vgi-cloudflare-d1`, `vgi-cloudflare-ai`, `vgi-cloudflare-ai-search`, `vgi-cloudflare-basin`, `vgi-cloudflare-vectorize`, `vgi-cloudflare-kv`, `vgi-cloudflare-queues`, `vgi-cloudflare-k2`, `vgi-cloudflare-agent-memory` and `vgi-cloudflare-artifacts`. It does not create GitHub repositories, push commits, publish packages or change the Orchard registry.

Each candidate retains shared source and regression tests, while its package command, standalone release workflow and Docker entrypoint select one service. Its `make package` produces an archive containing only that service's compiled executable, documentation and matching `vgi-agent-tests.yaml`. The signed cross-platform release includes the same service-specific grader file at the archive root. The release workflow retains the upstream signing, provenance and platform matrix. The Docker publication workflow uses `ghcr.io/query-farm/<repository-name>:<version>`, matching Orchard's default image convention, and container CI checks that selected service. Repository URLs remain the organization URL until actual public repositories exist; proposed names are recorded only as candidates. Update the canonical source URL mapping to the actual published repositories before submitting those public listings.

`source-snapshot.json` records the canonical commit, whether the source tree was dirty and SHA-256 hashes of every copied source file. `release-profile.json` records the service, entrypoint and version. `export-checksums.json` records the generated files. The generator copies only recognized source, configuration, test and documentation paths; caches, Git state, environment files, installed dependencies and existing build outputs are excluded.

Make changes in this canonical repository, validate them, and regenerate snapshots for review. Do not develop eleven divergent implementations. A future publishing workflow should commit each reviewed snapshot to its corresponding repository and tag the same coordinated version only after every candidate passes; publication is a separate authorized step. Source snapshots intentionally include offline regression fixtures, while production standalone archives exclude them.

Verify a fixed source entrypoint with `bun scripts/check-service-project.ts kv`. Verify every exported repository and its extracted archive with:

```sh
make build tools
ci/check-service-exports.sh /absolute/new-validation-directory
```

Omit the directory to use a disposable temporary directory. The gate checks frozen installation without changing dependency locks, package and Docker service selection, typechecking, standalone packaging and actual service SQL over stdio, launch and HTTP. It verifies that each catalog contains exactly its service schema and that the compiled entry rejects attempts to change services. External fixture processes preserve mutation state across worker restarts. The combined suite remains responsible for cross-service counter assertions; each fixed entry runs all applicable service-local fixture assertions. This export gate runs on Unix hosts; cross-platform release compilation remains in the release workflow.
