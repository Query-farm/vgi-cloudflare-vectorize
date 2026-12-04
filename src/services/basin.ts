/** Basin remote SQL and schema-validated Pipelines ingestion. */

import { accountPath, asArray, asObject, CloudflareClient, jsonString, SECRET_TYPE, segment } from "../cloudflare.ts";
import { column } from "../meta.ts";
import { serviceTags } from "../service.ts";
import { bool } from "../types.ts";
import { batchFromColumns, defineTableFunction, FunctionStability, int64, schema, utf8 } from "../vgi.ts";
import { arrowSchema, quoteIdentifier, readSql, rowsToColumns, type SqlColumn, sqlColumns } from "./d1_types.ts";
import { integer, storageTable } from "./storage_helpers.ts";

const DOC = "https://developers.cloudflare.com/basin-sql/query-data/";
interface BasinArgs {
  account_id: string;
  bucket_name: string;
}
interface QueryArgs extends BasinArgs {
  sql: string;
  schema_json: string;
  max_rows: bigint;
}
export async function basinSql(
  client: CloudflareClient,
  args: BasinArgs,
  query: string,
): Promise<Record<string, unknown>> {
  const account = client.accountId(args.account_id);
  return asObject(
    await client.result(`/api/v1/accounts/${segment(account)}/basin-sql/query/${segment(args.bucket_name)}`, {
      baseUrl: "https://api.sql.cloudflarestorage.com",
      method: "POST",
      retry: "safe",
      json: { warehouse: `${account}_${args.bucket_name}`, query },
    }),
  );
}

export function basinSelect(c: SqlColumn): string {
  const name = quoteIdentifier(c.name);
  // Wide integers and decimal/date/time values reach JS as strings without rounding.
  return c.type === "BIGINT" || c.type === "VARCHAR" ? `CAST(${name} AS VARCHAR) AS ${name}` : name;
}

export const basinQuery = defineTableFunction<QueryArgs, { done: boolean }>({
  name: "query",
  description:
    "Execute typed read-only Basin SQL over Iceberg tables, pushing joins, filters and aggregates to Cloudflare. Reject result overflow instead of silently truncating.",
  args: { bucket_name: utf8(), sql: utf8(), schema_json: utf8(), max_rows: int64(), account_id: utf8() },
  argDefaults: { max_rows: 9999, account_id: "" },
  argDocs: {
    bucket_name: "Basin-enabled R2 bucket name.",
    sql: "One SELECT/WITH query in the Basin SQL dialect.",
    schema_json: "Output column names and their remote result contract; see function documentation.",
    max_rows:
      "Maximum complete result size, 1–9999. One extra row detects overflow; use explicit SQL LIMIT, aggregates, or native Iceberg scans for larger results.",
    account_id: "Account ID; defaults to the DuckDB secret.",
  },
  argConstraints: { max_rows: { ge: 1, le: 9999 } },
  stability: FunctionStability.VOLATILE,
  maxWorkers: 1,
  projectionPushdown: true,
  onBind: (params) => {
    readSql(params.args.sql);
    return {
      outputSchema: arrowSchema(sqlColumns(params.args.schema_json)),
      ...(!params.resolvedSecretsProvided ? { lookupSecretTypes: [SECRET_TYPE] } : {}),
    };
  },
  initialState: () => ({ done: false }),
  process: async (params, state, out) => {
    if (state.done) {
      out.finish();
      return;
    }
    const columns = sqlColumns(params.args.schema_json);
    const selected = columns.filter((c) => params.outputSchema.fields.some((f) => f.name === c.name));
    const max = integer(params.args.max_rows, "max_rows", 1, 9999);
    const sql = `SELECT ${(selected.length ? selected : columns.slice(0, 1)).map(basinSelect).join(", ")} FROM (${readSql(params.args.sql)}) AS vgi_result LIMIT ${max + 1}`;
    const result = await basinSql(new CloudflareClient(params.secrets), params.args, sql);
    const rows = asArray(result.rows).map(asObject);
    if (rows.length > max)
      throw new Error(
        `Basin result exceeds max_rows=${max}; add a deliberate SQL LIMIT, aggregate remotely, or use DuckDB's native Iceberg scan`,
      );
    state.done = true;
    out.emit(batchFromColumns(rowsToColumns(rows, columns, params.outputSchema), params.outputSchema));
  },
  tags: serviceTags(
    "basin",
    "Query Basin SQL",
    "Remote read-only SQL with an explicit typed result contract; binding never executes queries. `VARCHAR` preserves decimal/time text, `BIGINT` is transferred losslessly, and complex values may be selected as individual JSON columns. The API default LIMIT is overridden and overflow is detected. Native DuckDB Iceberg/R2 access remains appropriate for complete large scans.",
    schema([]),
    DOC,
  ),
  examples: [
    {
      sql: `SELECT customer_id, n FROM cloudflare_services.basin.query('warehouse', 'SELECT customer_id, count(*) AS n FROM events.orders GROUP BY customer_id', '[{"name":"customer_id","type":"VARCHAR"},{"name":"n","type":"BIGINT"}]')`,
      description: "Run an aggregate in Basin and join its typed result locally.",
    },
  ],
});

export const basinSchema = storageTable<BasinArgs & { sql: string }>({
  service: "basin",
  name: "query_schema",
  docsUrl: DOC,
  description: "Inspect the typed result metadata of a read-only Basin SELECT by running a zero-row schema probe.",
  args: { bucket_name: utf8(), sql: utf8() },
  argDocs: {
    bucket_name: "Basin-enabled R2 bucket.",
    sql: "Read-only SELECT/WITH query to inspect; schema discovery may incur query charges.",
  },
  outputSchema: schema([
    column("position", int64(), "Zero-based output column ordinal."),
    column("name", utf8(), "Output column name."),
    column("remote_type", utf8(), "Cloudflare primitive type or recursive descriptor encoded as JSON."),
    column("nullable", bool(), "Nullability when supplied by the remote descriptor."),
  ]),
  examples: [
    {
      sql: "SELECT name, remote_type FROM cloudflare_services.basin.query_schema('warehouse', 'SELECT customer_id, total FROM events.orders') ORDER BY position",
      description: "Discover result types before binding a typed query.",
    },
  ],
  run: async (client, args) => {
    const result = await basinSql(client, args, `SELECT * FROM (${readSql(args.sql)}) AS vgi_schema LIMIT 0`);
    return {
      rows: asArray(result.schema).map((v, i) => {
        const c = asObject(v);
        const descriptor = c.descriptor === undefined ? undefined : asObject(c.descriptor);
        if (typeof c.name !== "string") throw new Error("Invalid Basin schema column name");
        return {
          position: BigInt(i),
          name: c.name,
          remote_type: typeof c.type === "string" ? c.type : jsonString(descriptor?.type ?? c.type),
          nullable: typeof descriptor?.nullable === "boolean" ? descriptor.nullable : null,
        };
      }),
    };
  },
});

/** Discovery rows are returned individually; service-specific field names remain visible. */
export const basinDiscover = storageTable<BasinArgs & { namespace: string }>({
  service: "basin",
  name: "discover",
  docsUrl: "https://developers.cloudflare.com/basin-sql/sql-reference/",
  description: "Discover Basin namespaces, or list the tables in one namespace.",
  args: { bucket_name: utf8(), namespace: utf8() },
  defaults: { namespace: "" },
  argDocs: {
    bucket_name: "Basin-enabled R2 bucket.",
    namespace: "Namespace to list tables in; empty lists namespaces.",
  },
  outputSchema: schema([
    column("name", utf8(), "Namespace or table name (first discovery column)."),
    column("details_json", utf8(), "Full discovery row including additional remote metadata."),
  ]),
  examples: [
    {
      sql: "SELECT name FROM cloudflare_services.basin.discover('warehouse', namespace := 'events') ORDER BY name",
      description: "List the events namespace's tables.",
    },
  ],
  run: async (client, args) => {
    const result = await basinSql(
      client,
      args,
      args.namespace ? `SHOW TABLES IN ${quoteIdentifier(args.namespace)}` : "SHOW NAMESPACES",
    );
    const fields = asArray(result.schema).map((v) => asObject(v).name);
    return {
      rows: asArray(result.rows).map((v) => {
        const row = asObject(v);
        const name = row[String(fields[0])];
        if (typeof name !== "string") throw new Error("Invalid Basin discovery response");
        return { name, details_json: jsonString(row) };
      }),
    };
  },
});

interface StreamArgs {
  stream_id: string;
  account_id: string;
}
async function streamInfo(client: CloudflareClient, args: StreamArgs) {
  if (!/^[a-f0-9]{32}$/i.test(args.stream_id))
    throw new Error("stream_id must be a 32-character hexadecimal identifier");
  return asObject(
    await client.result(accountPath(client.accountId(args.account_id), "pipelines", "v1", "streams", args.stream_id)),
  );
}

function validTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= (days[month - 1] ?? 0) &&
    Number(match[4]) < 24 &&
    Number(match[5]) < 60 &&
    Number(match[6]) < 60
  );
}

export function validateStreamValue(value: unknown, field: Record<string, unknown>, path: string, depth = 0): void {
  if (depth > 32) throw new Error("Stream schema exceeds 32 nesting levels");
  if (value === undefined || value === null) {
    if (field.required === true) throw new Error(`${path} is required and cannot be NULL`);
    return;
  }
  let valid = false;
  switch (field.type) {
    case "string":
      valid = typeof value === "string";
      break;
    case "bool":
      valid = typeof value === "boolean";
      break;
    case "int32":
      valid = typeof value === "number" && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
      break;
    case "int64":
      valid = typeof value === "number" && Number.isSafeInteger(value);
      break;
    case "float32":
      valid = typeof value === "number" && Number.isFinite(value) && Number.isFinite(Math.fround(value));
      break;
    case "float64":
      valid = typeof value === "number" && Number.isFinite(value);
      break;
    case "timestamp":
      valid =
        (typeof value === "number" && Number.isSafeInteger(value)) ||
        (typeof value === "string" && validTimestamp(value));
      break;
    case "binary":
      valid =
        typeof value === "string" && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value);
      break;
    case "json":
      valid = typeof value === "object" && !Array.isArray(value);
      break;
    case "list": {
      valid = Array.isArray(value);
      if (valid)
        for (const [i, item] of (value as unknown[]).entries())
          validateStreamValue(item, asObject(field.items), `${path}[${i}]`, depth + 1);
      break;
    }
    case "struct": {
      valid = typeof value === "object" && !Array.isArray(value);
      if (valid) validateStreamRecord(asObject(value), asArray(field.fields), path, depth + 1);
      break;
    }
    default:
      throw new Error(`Unsupported stream schema type at ${path}: ${String(field.type)}`);
  }
  if (!valid)
    throw new Error(
      `${path} does not match stream type ${String(field.type)}; int64 JSON values must be safely representable`,
    );
}

export function validateStreamRecord(
  record: Record<string, unknown>,
  fields: unknown[],
  path = "record",
  depth = 0,
): void {
  const declared = new Set<string>();
  for (const value of fields) {
    const field = asObject(value);
    if (typeof field.name !== "string") throw new Error("Invalid stream schema field name");
    declared.add(field.name);
    if (!field.metadata_key) validateStreamValue(record[field.name], field, `${path}.${field.name}`, depth);
  }
  for (const key of Object.keys(record))
    if (!declared.has(key)) throw new Error(`${path}.${key} is not declared by the stream schema`);
}

export function validateJsonNumbers(value: unknown, depth = 0): void {
  if (depth > 32) throw new Error("Ingestion JSON exceeds 32 nesting levels");
  if (
    typeof value === "number" &&
    (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
  )
    throw new Error("Ingestion JSON contains a number outside the supported safe range");
  if (Array.isArray(value)) for (const item of value) validateJsonNumbers(item, depth + 1);
  else if (value && typeof value === "object")
    for (const item of Object.values(value)) validateJsonNumbers(item, depth + 1);
}

export const basinStreamSchema = storageTable<StreamArgs>({
  service: "basin",
  name: "stream_schema",
  docsUrl: "https://developers.cloudflare.com/basin-pipelines/streams/manage-streams/",
  description: "Read stream field schemas before ingestion, including nested field descriptors.",
  args: { stream_id: utf8() },
  argDocs: { stream_id: "Basin Pipelines stream identifier." },
  outputSchema: schema([
    column("name", utf8(), "Top-level field name."),
    column("type", utf8(), "Pipelines field type."),
    column("required", bool(), "Whether the field is required."),
    column("descriptor_json", utf8(), "Complete field descriptor including nested fields."),
  ]),
  examples: [
    {
      sql: "SELECT name, type, required FROM cloudflare_services.basin.stream_schema('0123456789abcdef0123456789abcdef')",
      description: "Inspect the ingestion contract.",
    },
  ],
  run: async (client, args) => {
    const info = await streamInfo(client, args);
    const fields = asObject(info.schema ?? {}).fields ?? [];
    return {
      rows: asArray(fields).map((v) => {
        const f = asObject(v);
        return { name: f.name, type: f.type, required: f.required === true, descriptor_json: jsonString(f) };
      }),
    };
  },
});

export const basinIngest = storageTable<StreamArgs & { records_json: string }>({
  service: "basin",
  name: "ingest",
  docsUrl: "https://developers.cloudflare.com/basin-pipelines/streams/writing-to-streams/",
  description:
    "Validate one JSON batch against the current stream schema, then submit it once. HTTP acceptance is a receipt, not proof of downstream delivery; failures are never replayed automatically.",
  args: { stream_id: utf8(), records_json: utf8() },
  argDocs: {
    stream_id: "Basin Pipelines stream identifier with an enabled HTTP endpoint.",
    records_json: "Events to validate against the current stream schema and submit together.",
  },
  outputSchema: schema([
    column("stream_id", utf8(), "Destination stream."),
    column("submitted", int64(), "Records submitted in the accepted request."),
    column("bytes", int64(), "UTF-8 payload bytes."),
    column("accepted", bool(), "HTTP request accepted; downstream delivery remains asynchronous."),
  ]),
  examples: [
    {
      sql: `SELECT submitted, accepted FROM cloudflare_services.basin.ingest('0123456789abcdef0123456789abcdef', '[{"customer_id":"customer-42","total":29.99}]')`,
      description: "Submit validated events to a stream.",
    },
  ],
  run: async (client, args) => {
    const size = new TextEncoder().encode(args.records_json).byteLength;
    if (size > 5_000_000) throw new Error("Pipelines ingestion exceeds the 5 MB request limit");
    const records = asArray(JSON.parse(args.records_json));
    if (!records.length) throw new Error("records_json must not be empty");
    validateJsonNumbers(records);
    const info = await streamInfo(client, args);
    if (asObject(info.http).enabled !== true) throw new Error("The stream HTTP ingestion endpoint is disabled");
    const fields = asObject(info.schema ?? {}).fields;
    records.forEach((v, i) => {
      const record = asObject(v);
      if (fields !== undefined && asArray(fields).length)
        validateStreamRecord(record, asArray(fields), `records[${i}]`);
    });
    // Use the API-returned path, but require the exact intended stream origin.
    const endpoint = new URL(
      typeof info.endpoint === "string" ? info.endpoint : `https://${args.stream_id}.ingest.cloudflare.com`,
    );
    if (
      endpoint.origin !== `https://${args.stream_id}.ingest.cloudflare.com` ||
      endpoint.search ||
      endpoint.hash ||
      endpoint.username ||
      endpoint.password
    )
      throw new Error("Unexpected stream ingestion endpoint");
    await client.request(endpoint.pathname, {
      baseUrl: endpoint.origin,
      method: "POST",
      retry: "never",
      body: args.records_json,
      headers: { "Content-Type": "application/json" },
      response: "text",
    });
    return {
      rows: [{ stream_id: args.stream_id, submitted: BigInt(records.length), bytes: BigInt(size), accepted: true }],
    };
  },
});

export const BASIN_FUNCTIONS = [basinQuery, basinSchema, basinDiscover, basinStreamSchema, basinIngest];
