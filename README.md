# Cloudflare Vectorize

Cloudflare Vectorize connector exposing the vectorize SQL schema with caller-provided Cloudflare credentials.

This repository builds one fixed service, `vectorize`, from the shared Cloudflare connector source. Its production command is `vgi-cloudflare-vectorize-worker`; the standalone release and Docker image expose only this service. The SQL catalog remains `cloudflare_services`, and the schema is `vectorize`.

`bun install --frozen-lockfile` installs the build dependencies. Run `bin/vgi-cloudflare-vectorize-worker` for stdio, or append `--http --host 127.0.0.1 --port 8000` for HTTP.

```sql
ATTACH 'cloudflare_services' (TYPE vgi, LOCATION 'github-auto://Query-farm/vgi-cloudflare-vectorize@v0.1.0');
CREATE SECRET cloudflare_data (TYPE cloudflare_services, api_token 'your-token', account_id 'your-account-id');
```

Read the [service documentation](docs/) for functions, permissions, limits and explicit mutation semantics. [Platform and hosted authentication documentation](docs/canonical-platform.md) describes Orchard Pass configuration and credential isolation. The Docker entrypoint always selects `vectorize`; it accepts the same HTTP/stdio transport options and refuses `--service`.

Run `make check` for shared regression coverage, `bun scripts/check-service-project.ts` for the selected compiled entry over all three transports, and `make package-check` for its extracted standalone archive. Release workflows compile `src/entries/vectorize.ts` and publish only `vgi-cloudflare-vectorize-worker`. Local archives exclude mocks and credentials.

`source-snapshot.json` records the canonical source commit, dirty state and source file hashes. `release-profile.json` records this repository candidate's fixed entrypoint. Development fixes belong in the canonical source before regenerating all affected candidates; these are synchronized release snapshots, not independent implementations. See [distribution maintenance](docs/distribution.md).

## Support

Report issues at https://github.com/Query-farm/vgi-cloudflare-vectorize/issues. Include the version, function and sanitized error; never include credentials or private data.
