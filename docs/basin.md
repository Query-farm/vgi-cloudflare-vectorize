# Basin SQL and Pipelines

The `basin` worker exposes remote `query`, `query_schema`, namespace/table `discover`, `stream_schema`, and `ingest`. Basin is Cloudflare's current name for the former R2 SQL, R2 Data Catalog and Pipelines services. Use the `cloudflare_services` secret with the required Basin/R2 read permissions; ingestion additionally needs stream metadata read and **Basin Pipelines Send** permission.

```sql
SELECT name FROM cloudflare_services.basin.discover('warehouse');
SELECT name FROM cloudflare_services.basin.discover('warehouse', namespace := 'events');
SELECT * FROM cloudflare_services.basin.query_schema(
  'warehouse', 'SELECT customer_id,total FROM events.orders');
SELECT * FROM cloudflare_services.basin.query(
  'warehouse', 'SELECT customer_id,count(*) AS n FROM events.orders GROUP BY customer_id',
  '[{"name":"customer_id","type":"VARCHAR"},{"name":"n","type":"BIGINT"}]');
SELECT * FROM cloudflare_services.basin.stream_schema('0123456789abcdef0123456789abcdef');
SELECT submitted,accepted FROM cloudflare_services.basin.ingest(
  '0123456789abcdef0123456789abcdef', '[{"customer_id":"customer-42","total":29.99}]');
```

`query` runs one read-only SELECT/WITH in [Basin SQL's dialect](https://developers.cloudflare.com/basin-sql/sql-reference/). Joins, predicates and aggregations execute remotely. Its explicit `schema_json` binds columns without executing a data query and supports VARCHAR, BIGINT, DOUBLE, BOOLEAN, BLOB and JSON. Wide integers are cast to text before JSON decoding. Use VARCHAR for decimals, timestamps and unsigned integers outside signed BIGINT; JSON for individual complex columns; BLOB expects a remote hex string. The connector does not invent types for empty results.

`query_schema` executes a zero-row read query and returns primitive types or recursive descriptors, preserving the remote schema. This call can incur query charges. Basin defaults to 500 result rows. The connector overrides that limit and requests one extra row to detect overflow. `max_rows` is 1–9999, default 9999; an oversized result fails instead of silently truncating. Add a deliberate inner SQL LIMIT or aggregate when a bounded result is intended.

For full table scans, preserve DuckDB's existing native R2 S3 and Iceberg REST catalog access. That path supports local joins and larger distributed table reads without shuttling every row through a remote SQL JSON API. Use the [Cloudflare DuckDB integration](https://developers.cloudflare.com/basin-catalog/integrations/duckdb/) for native Iceberg catalog configuration. The VGI worker adds Cloudflare-side SQL and ingestion rather than duplicating DuckDB's storage engine.

`ingest` fetches the current stream schema before every submission, recursively validates required fields/types, rejects undeclared fields and unsafe JSON integers, and enforces the 5 MB request bound. Invalid [structured stream events can otherwise be accepted and dropped](https://developers.cloudflare.com/basin-pipelines/streams/writing-to-streams/). Stream schema validation cannot prove downstream transformation or sink delivery. `accepted=true` means the HTTP request was accepted, not that data has reached its final table. Requests are submitted once with no automatic retry or exactly-once claim. The stream's own HTTP endpoint must be enabled; bearer credentials are restricted to that stream's Cloudflare ingestion origin.
