# Cloudflare application services for VGI

Cloudflare's application APIs as typed DuckDB SQL functions. The combined worker exposes **71 functions across 11 service schemas**. Eleven smaller catalog launchers use the same implementation, transport and credentials.

This repository covers service data access and execution. Administrative provisioning remains in `vgi-cloudflare`. Cloudflare Web Search is a provider in `vgi-search`; Workers AI chat is also available through `vgi-llm`. Cloudflare Analytics SQL and Workers Analytics Engine extend the existing `vgi-cloudflare` worker.

## Services

| Schema / launcher suffix | Functions | Capabilities | Details |
| --- | ---: | --- | --- |
| `browser` | 12 | HTML, Markdown, links, CSS extraction, JSON extraction, screenshot, PDF, snapshot, async crawl lifecycle | [Browser and AI](docs/browser-ai.md) |
| `d1` | 5 | Schema discovery, typed scans, parameterized queries, explicit write batches | [D1](docs/d1.md) |
| `ai` | 7 | Model execution, binary output, chat, batched embeddings, reranking, async batches | [Workers AI](docs/browser-ai.md#workers-ai) |
| `ai_search` / `ai-search` | 4 | Instance and cross-instance retrieval, multimodal search, grounded chat | [AI Search](docs/browser-ai.md#ai-search) |
| `basin` | 5 | Remote SQL, schema/catalog discovery, validated Pipelines ingestion | [Basin](docs/basin.md) |
| `vectorize` | 7 | Vector search, values, ID pagination, insert, upsert, delete, index information | [Storage and events](docs/storage-services.md) |
| `kv` | 5 | Key pagination, raw bytes, bulk values, put, delete | [Storage and events](docs/storage-services.md) |
| `queues` | 4 | Publish, leased pull, acknowledge, extend visibility | [Storage and events](docs/storage-services.md) |
| `k2` | 7 | Produce, consume, ack, nack, lease extension, subscriptions | [Storage and events](docs/storage-services.md) |
| `agent_memory` / `agent-memory` | 9 | Remember, ingest, recall, memory retrieval, summaries, explicit deletion | [Agent Memory](docs/browser-ai.md#agent-memory) |
| `artifacts` | 6 | Repositories, pinned commit history, commit, tree, file and blob content | [Storage and events](docs/storage-services.md) |

Basin is Cloudflare's current name for the former R2 SQL, R2 Data Catalog and Pipelines family. Use DuckDB's native S3/R2 and Iceberg REST support for direct object/table scans; [Basin documentation](docs/basin.md) explains that boundary. Artifacts writes use Git/ArtifactFS upstream; this worker exposes the documented REST content-read surface.

## Start locally

Requires Bun 1.3 and a VGI-enabled DuckDB distribution. Development checks also use `uv`. Dependencies are pinned by `bun.lock`; keep the VGI SDK and extension protocol compatible.

```sh
make build
# Combined catalog
bin/vgi-cloudflare-services-worker
# An independent catalog exposing only D1:
bin/vgi-cloudflare-d1-worker
# HTTP, bound to loopback by default:
bin/vgi-cloudflare-services-worker --http --port 8000
```

Every launcher accepts stdio (default), `--unix PATH`, `--http`, `--host`, `--port`, and `--debug`. The combined binary also accepts `--service SCHEMA`. HTTP exposes `/health` and reports its selected port as `PORT:<n>`. Credentials are supplied per SQL request, not by a shared server environment.

```sql
INSTALL vgi FROM community;
LOAD vgi;
ATTACH 'cloudflare_services' (
    TYPE vgi,
    LOCATION '/absolute/path/to/bin/vgi-cloudflare-services-worker'
);
CREATE SECRET cf_services (
    TYPE cloudflare_services,
    api_token 'YOUR_API_TOKEN',
    account_id 'YOUR_ACCOUNT_ID'
);

SELECT text, item_key, score
FROM cloudflare_services.ai_search.search('knowledge-base', 'reset a password')
ORDER BY score DESC;

SELECT id, name
FROM cloudflare_services.d1.read_table('DATABASE_ID', 'customers')
WHERE name IS NOT NULL;

SELECT schema_name, function_name, parameters, parameter_types
FROM duckdb_functions()
WHERE database_name = 'cloudflare_services'
ORDER BY schema_name, function_name;
```

Exactly one resolved `cloudflare_services` secret is required. Arbitrary secret names work; selection is by secret type. Use one appropriately scoped token per attached workload. `account_id := '...'` overrides the secret's default account for a call, subject to that token's permissions. The worker does not implicitly choose among multiple secrets of the same type, or read credential files/environment variables. Secret values never enter serialized cursors or error messages.

Create tokens with the service permissions documented in the linked guides. Resources must already exist; account entitlements and upstream availability apply, especially for newer services such as K2 and Agent Memory.

## Execution guarantees and limits

- Typed Arrow results preserve NULL, binary data and integer precision where the API permits it. Dynamic SQL results require an explicit schema; D1 table scans discover declared types.
- Reads stream pages with explicit cursor state. D1 offset scans require stable source data; they do not create cross-request snapshots. Artifacts history pins its starting revision.
- Mutations are explicitly named SQL functions. A `SELECT` that calls a mutation changes remote state. Binding does not execute mutations; DuckDB rollback cannot undo them. Re-running a query submits another operation.
- Queue/K2 reads acquire leases. Acknowledgement is explicit. Saving or consuming returned rows does not acknowledge messages. Cloudflare's delivery and lease guarantees still apply.
- Paid inference, rendering and mutations are never automatically replayed by the HTTP client. A timeout or failed response can leave an operation committed. Reconcile using application identifiers before retrying. The connector does not promise exactly-once execution.
- Safe reads retry at most three attempts, with bounded backoff. Both forms of `Retry-After` are respected; delays over ten seconds are returned as errors for the caller to schedule.
- Each HTTP attempt defaults to a 60-second deadline, including response reads. Set process variable `CLOUDFLARE_REQUEST_TIMEOUT_MS` between 1000 and 600000 for slow rendering or inference. Upstream service timeouts still apply.
- A process allows eight concurrent HTTP requests, with a bounded pending queue. Browser/AI row transforms additionally bound input batches and concurrency. Responses are limited to 64 MiB; individual services impose tighter request/result limits.
- Credential-bearing requests use approved Cloudflare HTTPS origins and do not follow redirects. `CLOUDFLARE_API_BASE` is an explicit operator/test override; it also permits a loopback mock server. It is not a SQL argument.

HTTP binding defaults to loopback. Put a remotely exposed worker behind your authenticated deployment boundary. The worker contains no shared Cloudflare token and does not grant access to resources independently of a caller's resolved secret.

For Cloudflare's hosted Workers runtime, use the authenticated `fetch` entrypoint and deployment instructions in [Cloudflare Workers](docs/cloudflare-workers.md). Each deployment selects one service through `CLOUDFLARE_SERVICE`.

## Checks and packaging

```sh
make check           # static checks, unit tests, SQL, all catalog metadata, hosted Pass checks
make package         # standalone executable and service launchers
make package-check   # verify the extracted production artifact through SQL
make test-hosted     # actual launchers, Orchard Passes, Haybarn SQL, caller isolation
```

The SQL suites run a real VGI-enabled engine against stateful local HTTP fixtures. They cover every service function, types, NULLs, lateral correlation, pagination, explicit writes and failure behavior. Starter examples and recipes remain separate regression fixtures, and are absent from the production catalog.

Metadata checks cover the combined catalog and all eleven independent catalogs, failing on any error, warning or informational finding. They are structural (`--no-execute`) because ordinary examples require credentials and can incur charges or mutate resources. Every function has an analytical example and an optional L3 agent task; SQL fixtures provide the execution gate. Each `profiles/<service>/` directory has the matching linter configuration and private agent graders. The catalog also includes a credential-free `LIMIT 0` binding example. Optional agent checks require explicitly configured resources or fixtures.

Orchard hosted mode uses `VGI_ORCHARD_HOSTED=1`, a persistent 32-byte signing key encoded as 64 hexadecimal characters in `VGI_SIGNING_KEY`, and the deployment's `VGI_JWT_ISSUER`, `VGI_JWT_AUDIENCE` and `VGI_JWT_JWKS_URI`. The HTTP server requires a valid Orchard Pass; `HEAD /health` remains available for health checks. Hosted mode rejects stdio and alternate bearer credentials. Cloudflare API credentials always come from the caller's DuckDB secret. The container serves HTTP on `PORT` (default 8000) as an unprivileged user.

`ci/check-container.sh IMAGE [SERVICE]` runs the Pass and real SQL checks against a production Linux container. It builds a separate test harness and uses the local Docker socket and an isolated fixture, including on Docker Desktop or Colima. The worker image contains no test fixtures.

Tests do not establish live account entitlement, current model availability, billing, or real-world latency. Validate with a scoped test account before deployment. Local checks do not provision cloud resources. The separate, opt-in `make test-cloudflare-workers` target creates temporary authenticated Workers, exercises real SQL over HTTPS against external fixtures, and deletes the deployments afterward; it requires Wrangler account access.

Generated from the official [TypeScript VGI starter](https://github.com/Query-farm/vgi-starter-typescript), revision `0df9d374915bde9ed9608b9cce1952443a203676`. The baseline starter check passed before adaptation. SDK minor versions are preserved, with hosted compatibility patches locked at `@query-farm/vgi 0.52.4` and `@query-farm/vgi-rpc 0.30.3`. The SQL runner and hosted SQL client use Haybarn `2.0.1rc3`. See [AGENTS.md](AGENTS.md) for development requirements.

## Support

Source and artifacts are local until published. Report issues through the repository's issue tracker when one is assigned. Include the worker version, transport, function name and sanitized HTTP status/request ID; never include tokens or private input data.

License: [0BSD](LICENSE).
