# Storage and event services

These services expose Cloudflare data operations through Arrow tables. Use the combined worker or its service launcher, then create a `cloudflare_services` DuckDB secret with `api_token` and `account_id`. Every function also accepts an optional named `account_id` override. Tokens belong in DuckDB secrets, never in SQL function arguments.

```sql
ATTACH 'cloudflare_services'
  (TYPE vgi, LOCATION '/absolute/path/bin/vgi-cloudflare-services-worker');

CREATE SECRET cloudflare_data (
  TYPE cloudflare_services,
  API_TOKEN 'your-token',
  ACCOUNT_ID 'your-account-id'
);
```

All functions are volatile. Read scans fetch one bounded page per VGI process call, and continuation state contains positions rather than fetched datasets. Projection works in every transport. Local SQL filters run after retrieval unless a function explicitly provides an API filter argument. Mutations are explicit functions; SQL rollback does not undo Cloudflare changes. Submit mutation statements once and retain their receipts before deciding whether to retry.

## Vectorize

| Function | Result and behavior |
| --- | --- |
| `query(index_name, vector, top_k := 10, metadata_mode := 'all', return_values := false, filter_json := '{}')` | Nearest neighbors with `id`, `score DOUBLE`, `values FLOAT[]`, metadata JSON text and namespace. |
| `vectors(index_name, ids)` | Stored vectors for requested IDs; absent IDs are omitted and scores are NULL. |
| `vector_ids(index_name, page_size := 1000)` | Cursor scan of all IDs. |
| `insert(index_name, vectors_json)` | Insert previously absent IDs; return asynchronous mutation receipt. |
| `upsert(index_name, vectors_json)` | Create or replace IDs; return asynchronous mutation receipt. |
| `delete_vectors(index_name, ids)` | Submit ID deletions and return the receipt. |
| `index_info(index_name)` | Dimensions, indexed count and processed mutation watermark. |

Mutation input is a JSON array such as `[{"id":"doc-1","values":[0.1,0.2,0.3],"metadata":{"topic":"guide"}}]`; the worker validates it and sends strict raw NDJSON. It limits requests to 5000 vectors, checks dimensions and finite Float32 values, and does not replay a failed mutation. An accepted mutation can take time to appear in query results. `top_k` is capped at 50 when returning metadata or values, and 100 otherwise. Query dimensions must match the existing index. Metadata filters use `filter_json` and the index's configured metadata indexes.

```sql
SELECT id, score, metadata
FROM cloudflare_services.vectorize.query(
  'documents', [0.1, 0.2, 0.3], top_k := 5,
  filter_json := '{"topic":{"$eq":"guide"}}'
)
ORDER BY score DESC;
```

Contracts: [Vectorize client API](https://developers.cloudflare.com/vectorize/reference/client-api/), [insertion](https://developers.cloudflare.com/vectorize/best-practices/insert-vectors/), [limits](https://developers.cloudflare.com/vectorize/platform/limits/), [cursor listing](https://developers.cloudflare.com/vectorize/best-practices/list-vectors/).

## Workers KV

| Function | Result and behavior |
| --- | --- |
| `keys(namespace_id, prefix := '', page_size := 1000)` | Cursor scan of key names, metadata and expiration. |
| `bytes(namespace_id, key)` | Exact BLOB, including empty and non-UTF8 values. Missing keys raise HTTP 404. |
| `values(namespace_id, keys, value_type := 'text')` | Ordered key lookups with `found`, value, metadata and expiry; up to 10000 inputs, fetched 100 at a time. |
| `put_values(namespace_id, entries_json)` | Up to 10000 entries with key, string value, optional base64, metadata and expiry. |
| `delete_values(namespace_id, keys)` | Delete up to 10000 distinct keys. |

`values` distinguishes missing keys (`found = false`, NULL value), stored JSON null (`found = true`, text `null` with `value_type := 'json'`) and empty strings. Duplicates remain in input order. Write receipts include the submitted count, successful count and unsuccessful keys; partial failures are visible. TTL values must be at least 60 seconds, and each entry selects either absolute expiration or TTL. KV is eventually consistent, so a successful write does not guarantee an immediate fresh read in another region. Writes are not replayed automatically.

```sql
SELECT key, value
FROM cloudflare_services.kv.values('namespace-id', ['site:name', 'site:theme'])
WHERE found
ORDER BY key;
```

Contracts: [KV API](https://developers.cloudflare.com/api/resources/kv/), [read behavior](https://developers.cloudflare.com/kv/api/read-key-value-pairs/), [limits](https://developers.cloudflare.com/kv/platform/limits/).

## Queues

| Function | Result and behavior |
| --- | --- |
| `pull(queue_id, batch_size := 100, visibility_timeout_ms := 30000)` | Lease one batch; return unmodified body, metadata, lease receipt and delivery attempts. |
| `publish(queue_id, messages_json, delay_seconds := 0)` | Publish text or JSON messages in one bounded batch. |
| `acknowledge(queue_id, ack_lease_ids, retry_lease_ids := [], retry_delay_seconds := 0)` | Explicit acknowledgment and/or release for redelivery, with server counts and warnings. |
| `extend(queue_id, lease_ids, visibility_timeout_ms := 30000)` | Extend outstanding leases; inspect warnings. |

The queue must have an HTTP pull consumer, and its token needs Queues read and write permissions. Pull changes lease state and is not retried automatically. The worker never acknowledges messages on scan completion, SQL cancellation or filtering. Materialize the full batch, durably process it, then acknowledge only completed work. Expiry causes redelivery. Delivery is at least once, so use application event IDs for deduplication. Body text remains exactly as returned; the worker does not guess whether it is base64. Publish retries after an ambiguous failure can duplicate messages.

```sql
CREATE TEMP TABLE leased_messages AS
SELECT * FROM cloudflare_services.queues.pull('queue-id', batch_size := 10);

-- After durable processing, use the saved receipt values explicitly:
SELECT acknowledged, retried, warnings
FROM cloudflare_services.queues.acknowledge('queue-id', ['saved-lease-id']);
```

Contracts: [HTTP pull consumers](https://developers.cloudflare.com/queues/configuration/pull-consumers/), [HTTP publishing](https://developers.cloudflare.com/queues/examples/publish-to-a-queue-via-http/), [limits](https://developers.cloudflare.com/queues/platform/limits/).

## K2

| Function | Result and behavior |
| --- | --- |
| `produce(stream_id, records_json)` | Atomically append a batch of standard padded base64 payloads and optional string headers. |
| `consume(stream_id, subscription_id, worker_id, max_records := 100)` | Lease one batch, decoding content to BLOB and preserving the batch receipt. |
| `ack(stream_id, subscription_id, worker_id, batch_id)` | Explicitly acknowledge the complete batch. |
| `nack(stream_id, subscription_id, worker_id, batch_id)` | Release the complete batch for redelivery. |
| `extend(stream_id, subscription_id, worker_id, batch_id)` | Renew the lease and return its expiration. |
| `subscriptions(stream_id, name_filter := '')` | Inspect independent consumer positions. |
| `create_subscription(stream_id, subscription_name, start_at := 'earliest')` | Create a consumer position or return the matching existing one. |

K2 uses a validated stream hostname and Cloudflare token permissions for the selected operation. Producer requests are atomic, but ambiguous transport failures still require caller deduplication. They are never automatically replayed. `worker_id` must remain stable while processing a batch: repeated consume calls recover the same outstanding batch, so these calls can be safely retried. Acknowledgment covers the entire batch, even if SQL selected only some rows. Materialize the whole batch before processing. The five-minute lease can be extended; HTTP 409 indicates that it is no longer held. Ack succeeds for unknown or previously acknowledged batches and therefore does not prove exactly-once processing. Neither an empty nor a short read establishes permanent end of stream.

```sql
CREATE TEMP TABLE leased_records AS
SELECT * FROM cloudflare_services.k2.consume(
  '0123456789abcdef0123456789abcdef', 'subscription-id', 'sql-consumer-1'
);

SELECT batch_id, record_index, octet_length(content) AS bytes
FROM leased_records ORDER BY record_index;
```

Contracts: [produce](https://developers.cloudflare.com/k2/features/produce/), [consume and leases](https://developers.cloudflare.com/k2/features/consume/), [limits](https://developers.cloudflare.com/k2/platform/limits/), [delivery guarantees](https://developers.cloudflare.com/k2/reference/delivery-guarantees/).

## Artifacts

| Function | Result and behavior |
| --- | --- |
| `repositories(namespace, page_size := 100)` | Cursor scan of repository metadata, excluding tokens. |
| `history(namespace, repo, ref := 'HEAD', page_size := 100)` | First-parent commit history with authors, timestamps and parents; later pages pin the initial commit hash. |
| `commit(namespace, repo, commit_hash)` | One immutable commit. |
| `tree(namespace, repo, tree_hash)` | One directory level, retaining Git modes and object kinds. |
| `file(namespace, repo, file_path, ref := 'HEAD')` | Exact BLOB at a supplied revision. |
| `blob(namespace, repo, blob_hash)` | Exact immutable BLOB by SHA-1. |

Use commit hashes for repeatable reads across multiple queries. File paths and revision expressions are encoded as query parameters, so slash-containing branches and paths work. Raw content is not interpreted as a Cloudflare JSON envelope. Missing objects remain API errors. Repository content writes use Git or ArtifactFS; this worker currently implements the documented versioned-content REST read surface. Cloudflare API tokens authenticate these REST requests. Git uses a separate repository token and remote; those credentials are not exposed by these functions. See the [Artifacts REST contract](https://developers.cloudflare.com/artifacts/api/rest-api/).

```sql
SELECT author_email, count(*) AS changes
FROM cloudflare_services.artifacts.history('default', 'agent-session', ref := 'main')
GROUP BY author_email ORDER BY changes DESC;
```

## Verification and limits

`tests/storage.test.ts` exercises payload validation, byte limits, binary/null handling, vector numeric constraints and cursor failures. `test/sql/storage.test` runs against stateful local wire fixtures through real VGI SQL engines in stdio, launch and HTTP modes. It covers multi-page scans, projection, filters, mutation effects, explicit leases, partial KV failures and counters that detect replayed queue/K2 writes. These checks do not claim live-account validation.

The shared HTTP client caps a response at 64 MiB and uses bounded requests and timeouts. Individual Artifacts content reads larger than this connector limit fail explicitly. No scan claims transactional snapshot isolation for mutable KV or Vectorize resources. Artifacts history pins its revision; K2 and Queues expose leases instead of pretending to be ordinary repeatable tables.
