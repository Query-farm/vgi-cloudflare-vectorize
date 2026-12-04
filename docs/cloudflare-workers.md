# Cloudflare Workers

`src/worker-cf.ts` exports a Workers `fetch` handler. One deployment exposes one fixed service: `browser`, `d1`, `ai`, `ai_search`, `basin`, `vectorize`, `kv`, `queues`, `k2`, `agent_memory`, or `artifacts`. The Bun launchers and standalone executables remain available for other hosts.

The handler uses the SDK's Workers facade, web timers and per-request upstream configuration. Each HTTP invocation admits up to eight concurrent upstream requests, so cancellation cannot strand slots belonging to another invocation. Authentication and cursor signing survive isolate restarts when deployments share a stable signing key. Cloudflare API credentials are always supplied through the caller's `cloudflare_services` SQL secret; Workers environment variables cannot supply those API credentials.

## Deploy

Install dependencies with `bun install --frozen-lockfile` and authenticate using `bun x wrangler login`. The repository pins Wrangler in `bun.lock`. Copy `wrangler.jsonc` to an operator-managed configuration, choose a unique Worker name, and set these string variables for Orchard:

```json
{
  "CLOUDFLARE_SERVICE": "d1",
  "VGI_ORCHARD_HOSTED": "1",
  "VGI_JWT_ISSUER": "<configured Orchard issuer>",
  "VGI_JWT_AUDIENCE": "<this deployment's audience>",
  "VGI_JWT_JWKS_URI": "<configured HTTPS JWKS endpoint>"
}
```

Store `VGI_SIGNING_KEY` as a Wrangler secret containing 64 hexadecimal characters from a securely generated 32-byte key. Preserve it across deployments and replicas. Include it in the initial deployment using Wrangler's `--secrets-file` option with an operator-managed JSON file kept outside version control, or provision it through your secret manager. Never put it in Wrangler `vars` or a checked-in configuration.

For a standalone deployment outside Orchard, omit `VGI_ORCHARD_HOSTED` and provide a `VGI_BEARER_TOKEN` secret of at least 32 bytes alongside the signing key. Orchard mode rejects this alternate bearer mode. `HEAD /health` and CORS preflight are available without a token; other routes require authentication. The default configuration intentionally has no authentication secrets or selected service and must be configured before serving requests.

Use `bun x wrangler deploy --config <configuration>` to deploy. Runtime compatibility is fixed in the supplied configuration. It includes `global_fetch_strictly_public` so HTTPS calls to another Worker in the same account, including a hosted JWKS endpoint, use its public route. See Cloudflare's [fetch routing documentation](https://developers.cloudflare.com/workers/runtime-apis/fetch/). `CLOUDFLARE_REQUEST_TIMEOUT_MS` may be set to a string from `1000` to `600000`; it defaults to `60000`. Cloudflare's own runtime and upstream limits still apply.

Attach through a VGI-enabled SQL engine using the deployment URL and a valid Pass (or the standalone bearer token):

```sql
LOAD vgi;
ATTACH 'cloudflare_services' (
  TYPE vgi,
  LOCATION 'https://<worker>.<account>.workers.dev',
  bearer_token '<token>'
);
SELECT function_name
FROM duckdb_functions()
WHERE database_name = 'cloudflare_services';
```

Create the caller's Cloudflare secret as documented in the main README before executing service functions.

## Verify deployed Workers

The opt-in gate requires Wrangler access to the intended account, Bun, and uv:

```sh
make test-cloudflare-workers
# Select a single service while debugging:
make test-cloudflare-workers WORKERS_CHECK_ARGS="--service browser"
```

The gate deploys temporary Workers with random `vgi-cfcheck-` names. It checks each production entrypoint's catalog and credential gate through Haybarn/VGI over HTTPS, and checks valid, missing, malformed, expired, wrong-issuer, wrong-audience and wrong-type Passes. It then deploys a test adapter using the same production functions and runs the corresponding SQL suite against a separate authenticated fixture Worker with SQLite Durable Object storage. Fixture routes accept only synthetic credentials and a disposable verification token. Fixture code is absent from the production bundle.

Results, sanitized logs and deployment version IDs are written under `.workers-check/`. Token-bearing SQL and secret files are removed in cleanup. Temporary Workers and their fixture storage are deleted even when checks fail. Inspect `report.json` for any cleanup failure that requires operator attention. The target is separate from `make check` and ordinary CI because it changes the authenticated Cloudflare account.

This establishes deployed Workers runtime, transport, authentication and SQL behavior against fixtures. It does not verify live service entitlement, models, billing or upstream API behavior in a real account. The Python `vgi-search`, `vgi-llm` and administrative `vgi-cloudflare` candidates are separate Linux services and are not covered by this TypeScript Workers target.
