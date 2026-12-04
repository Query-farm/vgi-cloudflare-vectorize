/** D1 data-plane access. All mutation execution is deferred until process(). */

import { accountPath, asArray, asObject, CloudflareClient, SECRET_TYPE, safeInteger } from "../cloudflare.ts";
import { column } from "../meta.ts";
import { serviceTags } from "../service.ts";
import { bool } from "../types.ts";
import {
  batchFromColumns,
  defineTableFunction,
  type Filter,
  FunctionStability,
  float64,
  int64,
  schema,
  utf8,
} from "../vgi.ts";
import {
  arrowSchema,
  parseParameters,
  quoteIdentifier,
  readSql,
  rowsToColumns,
  type SqlColumn,
  sqlColumns,
  sqliteSelect,
  sqliteType,
} from "./d1_types.ts";
import { integer, storageTable } from "./storage_helpers.ts";

const DOC = "https://developers.cloudflare.com/d1/best-practices/query-d1/";
interface DatabaseArgs {
  database_id: string;
  account_id: string;
}
const databaseArgs = { database_id: utf8() };
const databaseDocs = { database_id: "Existing D1 database identifier." };
export function d1Path(client: CloudflareClient, args: DatabaseArgs): string {
  return accountPath(client.accountId(args.account_id), "d1", "database", args.database_id, "raw");
}

export function rawResult(value: unknown): { rows: Record<string, unknown>[]; meta: Record<string, unknown> } {
  const item = asObject(value);
  if (item.success !== true) throw new Error("D1 statement failed; no result will be treated as successful");
  const results = asObject(item.results);
  const columns = asArray(results.columns);
  if (columns.some((c) => typeof c !== "string") || new Set(columns).size !== columns.length)
    throw new Error("D1 returned invalid or duplicate column names; alias query outputs uniquely");
  return {
    rows: asArray(results.rows).map((r) => {
      const values = asArray(r);
      if (values.length !== columns.length) throw new Error("D1 raw row width does not match its schema");
      return Object.fromEntries(columns.map((name, i) => [String(name), values[i]]));
    }),
    meta: asObject(item.meta ?? {}),
  };
}

export async function d1Read(client: CloudflareClient, args: DatabaseArgs, sql: string, params: unknown[] = []) {
  if (new TextEncoder().encode(sql).byteLength > 100_000) throw new Error("D1 SQL exceeds 100 KB");
  const result = asArray(
    await client.result(d1Path(client, args), { method: "POST", retry: "safe", json: { sql, params } }),
  );
  if (result.length !== 1) throw new Error("Expected exactly one D1 statement result");
  return rawResult(result[0]);
}

export async function discoverD1Columns(
  client: CloudflareClient,
  args: DatabaseArgs & { table_name: string },
): Promise<SqlColumn[]> {
  quoteIdentifier(args.table_name);
  const { rows } = await d1Read(client, args, "SELECT name, type, hidden FROM pragma_table_xinfo(?) ORDER BY cid", [
    args.table_name,
  ]);
  if (!rows.length) throw new Error(`D1 table or view does not exist: ${args.table_name}`);
  return rows
    .filter((r) => r.hidden !== 1)
    .map((r) => {
      if (typeof r.name !== "string" || typeof r.type !== "string") throw new Error("Invalid D1 column metadata");
      return { name: r.name, type: sqliteType(r.type) };
    });
}

export const d1Tables = storageTable<DatabaseArgs>({
  service: "d1",
  name: "tables",
  docsUrl: DOC,
  description: "Discover tables and views in a D1 database using SQLite schema metadata.",
  args: databaseArgs,
  argDocs: databaseDocs,
  outputSchema: schema([
    column("name", utf8(), "Table or view name."),
    column("kind", utf8(), "table or view."),
    column("definition", utf8(), "SQLite CREATE statement."),
  ]),
  examples: [
    {
      sql: "SELECT name, kind FROM cloudflare_services.d1.tables('database-uuid') ORDER BY name",
      description: "Discover user tables and views.",
    },
  ],
  run: async (client, args) =>
    d1Read(
      client,
      args,
      "SELECT name, type AS kind, sql AS definition FROM sqlite_schema WHERE type IN ('table','view') AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name",
    ),
});

export const d1Columns = storageTable<DatabaseArgs & { table_name: string }>({
  service: "d1",
  name: "columns",
  docsUrl: DOC,
  description: "Read D1 declared column types, defaults, primary-key order and generated-column status.",
  args: { ...databaseArgs, table_name: utf8() },
  argDocs: { ...databaseDocs, table_name: "Table or view to inspect." },
  outputSchema: schema([
    column("position", int64(), "Zero-based column position."),
    column("name", utf8(), "Column name."),
    column("declared_type", utf8(), "SQLite declared type."),
    column("not_null", bool(), "Declared NOT NULL constraint."),
    column("default_expression", utf8(), "SQL default expression."),
    column("primary_key_order", int64(), "Primary-key order; zero when absent."),
    column("hidden", int64(), "SQLite hidden/generated column classification."),
  ]),
  examples: [
    {
      sql: "SELECT name, declared_type FROM cloudflare_services.d1.columns('database-uuid', 'orders') ORDER BY position",
      description: "Inspect the orders relation.",
    },
  ],
  run: async (client, args) => {
    const { rows } = await d1Read(
      client,
      args,
      'SELECT cid, name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid',
      [args.table_name],
    );
    return {
      rows: rows.map((r) => ({
        position: BigInt(safeInteger(r.cid, "column position")),
        name: r.name,
        declared_type: r.type,
        not_null: r.notnull === 1,
        default_expression: r.dflt_value,
        primary_key_order: BigInt(safeInteger(r.pk, "primary key order")),
        hidden: BigInt(safeInteger(r.hidden, "hidden column")),
      })),
    };
  },
});

/** Only null predicates are universally identical across SQLite affinity and DuckDB.
 * Other filters are evaluated by the SDK; callers can push full SQL through query(). */
export function d1NullFilter(expr: Filter, columns: SqlColumn[]): string | undefined {
  if (expr.node === "and") {
    const parts = expr.children.map((e) => d1NullFilter(e, columns)).filter((v): v is string => Boolean(v));
    return parts.length ? parts.map((p) => `(${p})`).join(" AND ") : undefined;
  }
  if (expr.node === "is_null" && expr.expression.node === "column_ref") {
    const name = expr.expression.columnName;
    if (columns.some((c) => c.name === name)) return `${quoteIdentifier(name)} IS ${expr.negated ? "NOT " : ""}NULL`;
  }
  return undefined;
}

interface ReadTableArgs extends DatabaseArgs {
  table_name: string;
  page_size: bigint;
}
export const d1ReadTable = defineTableFunction<ReadTableArgs, { offset: number; done: boolean }>({
  name: "read_table",
  description:
    "Scan a D1 table or view with discovered Arrow types, lossless BIGINT/BLOB values and bounded pages. Concurrent remote writes can affect offset pagination.",
  args: { ...databaseArgs, table_name: utf8(), page_size: int64(), account_id: utf8() },
  argDefaults: { page_size: 1000, account_id: "" },
  argDocs: {
    ...databaseDocs,
    table_name: "Existing SQLite table/view; quoted as a single identifier.",
    page_size: "Rows per request (1–10000). The relation must remain stable during a multi-page scan.",
    account_id: "Account ID; defaults to the DuckDB secret.",
  },
  argConstraints: { page_size: { ge: 1, le: 10000 } },
  stability: FunctionStability.VOLATILE,
  maxWorkers: 1,
  projectionPushdown: true,
  filterPushdown: true,
  autoApplyFilters: true,
  onBind: async (params) => {
    if (!params.resolvedSecretsProvided) return { outputSchema: schema([]), lookupSecretTypes: [SECRET_TYPE] };
    const columns = await discoverD1Columns(new CloudflareClient(params.secrets), params.args);
    return { outputSchema: arrowSchema(columns), opaqueData: new TextEncoder().encode(JSON.stringify(columns)) };
  },
  initialState: () => ({ offset: 0, done: false }),
  process: async (params, state, out) => {
    if (state.done) {
      out.finish();
      return;
    }
    const columns = sqlColumns(new TextDecoder().decode(params.initCall.bind_opaque_data ?? undefined));
    const selected = columns.filter((c) => params.outputSchema.fields.some((f) => f.name === c.name));
    const predicates = (params.pushdownFilters?.filters ?? []).map((f) => d1NullFilter(f, columns)).filter(Boolean);
    const where = predicates.length ? ` WHERE ${predicates.map((p) => `(${p})`).join(" AND ")}` : "";
    const size = integer(params.args.page_size, "page_size", 1, 10000);
    const sql = `SELECT ${(selected.length ? selected : columns.slice(0, 1)).map(sqliteSelect).join(", ")} FROM ${quoteIdentifier(params.args.table_name)}${where} ORDER BY ${columns.map((c) => `${quoteIdentifier(c.name)} COLLATE BINARY`).join(", ")} LIMIT ? OFFSET ?`;
    const { rows } = await d1Read(new CloudflareClient(params.secrets), params.args, sql, [size, state.offset]);
    state.offset += rows.length;
    state.done = rows.length < size;
    out.emit(batchFromColumns(rowsToColumns(rows, columns, params.outputSchema), params.outputSchema));
  },
  tags: serviceTags(
    "d1",
    "Read D1 Table",
    "Discovers typed columns from PRAGMA metadata. SQLite `INTEGER` maps to `BIGINT`; text and heterogeneous `NUMERIC`/date declarations map to `VARCHAR`. NULL stays NULL. Projection and null predicates are pushed remotely; other filters run locally. No cross-request snapshot is available.",
    schema([]),
    DOC,
  ),
  examples: [
    {
      sql: "SELECT id, total FROM cloudflare_services.d1.read_table('database-uuid', 'orders') WHERE total IS NOT NULL LIMIT 10",
      description: "Read typed rows from D1.",
    },
  ],
});

interface QueryArgs extends DatabaseArgs {
  sql: string;
  schema_json: string;
  params_json: string;
}
export const d1Query = defineTableFunction<QueryArgs, { done: boolean }>({
  name: "query",
  description:
    "Execute one read-only D1 SELECT with bound parameters and an explicit typed result schema; schema binding never executes SQL.",
  args: { ...databaseArgs, sql: utf8(), schema_json: utf8(), params_json: utf8(), account_id: utf8() },
  argDefaults: { params_json: "[]", account_id: "" },
  argDocs: {
    ...databaseDocs,
    sql: "One SELECT/WITH statement without mutations; joins, filters and aggregates execute in D1.",
    schema_json: "Output column names and their remote result contract; see function documentation.",
    params_json: "Values for the SQL parameter placeholders, in occurrence order.",
    account_id: "Account ID; defaults to the DuckDB secret.",
  },
  stability: FunctionStability.VOLATILE,
  maxWorkers: 1,
  projectionPushdown: true,
  onBind: (params) => {
    readSql(params.args.sql);
    parseParameters(params.args.params_json);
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
    const sql = `SELECT ${(selected.length ? selected : columns.slice(0, 1)).map(sqliteSelect).join(", ")} FROM (${readSql(params.args.sql)}) AS vgi_result`;
    const { rows } = await d1Read(
      new CloudflareClient(params.secrets),
      params.args,
      sql,
      parseParameters(params.args.params_json),
    );
    state.done = true;
    out.emit(batchFromColumns(rowsToColumns(rows, columns, params.outputSchema), params.outputSchema));
  },
  tags: serviceTags(
    "d1",
    "Query D1",
    "Read-only parameterized SQLite query with explicit Arrow output types. D1 enforces its 50 MB result and 30-second query limits; there is no implicit LIMIT or silent truncation. Binding validates SQL and types without executing the query.",
    schema([]),
    DOC,
  ),
  examples: [
    {
      sql: `SELECT n FROM cloudflare_services.d1.query('database-uuid', 'SELECT count(*) AS n FROM orders WHERE status = ?', '[{"name":"n","type":"BIGINT"}]', params_json := '["open"]')`,
      description: "Push an aggregate and a bound predicate into D1.",
    },
  ],
});

export const D1_RECEIPT_SCHEMA = schema([
  column("statement", int64(), "Zero-based statement ordinal."),
  column("changes", int64(), "Rows changed."),
  column("last_row_id", int64(), "Last inserted row ID, when exactly representable in API JSON."),
  column("rows_read", int64(), "Rows read by D1."),
  column("rows_written", int64(), "Rows written by D1."),
  column("duration_ms", float64(), "Execution duration reported by D1."),
  column("changed_db", bool(), "Whether the statement changed the database."),
]);

export function mutationBatch(value: string): { sql: string; params: unknown[] }[] {
  const values = asArray(JSON.parse(value));
  if (!values.length || values.length > 100) throw new Error("batch_json requires 1–100 statements");
  return values.map((v) => {
    const item = asObject(v);
    if (typeof item.sql !== "string" || !item.sql.trim() || new TextEncoder().encode(item.sql).byteLength > 100_000)
      throw new Error("Every statement requires nonempty SQL of at most 100 KB");
    return { sql: item.sql, params: parseParameters(JSON.stringify(item.params ?? [])) };
  });
}

export const d1Execute = storageTable<DatabaseArgs & { batch_json: string }>({
  service: "d1",
  name: "execute_batch",
  docsUrl: "https://developers.cloudflare.com/d1/best-practices/retry-queries/",
  description:
    "Execute an explicit atomic D1 statement batch and return receipts. No bind-time execution and no automatic retries; a failed request may already have committed.",
  args: { ...databaseArgs, batch_json: utf8() },
  argDocs: {
    ...databaseDocs,
    batch_json:
      "Statements with their parameter values. Result rows are discarded; this function returns mutation receipts.",
  },
  outputSchema: D1_RECEIPT_SCHEMA,
  examples: [
    {
      sql: `SELECT changes FROM cloudflare_services.d1.execute_batch('database-uuid', '[{"sql":"INSERT INTO orders(id,status) VALUES (?,?)","params":[42,"open"]}]')`,
      description: "Explicitly execute one parameterized write; inspect its receipt.",
    },
  ],
  run: async (client, args) => {
    const batch = mutationBatch(args.batch_json);
    const values = asArray(
      await client.result(d1Path(client, args), { method: "POST", retry: "never", json: { batch } }),
    );
    if (values.length !== batch.length)
      throw new Error("D1 batch receipt count does not match the submitted statements; do not blindly retry");
    return {
      rows: values.map((v, index) => {
        const item = asObject(v);
        if (item.success !== true) throw new Error("D1 reported an unsuccessful batch statement");
        const m = asObject(item.meta);
        const count = (name: string) => (m[name] === undefined ? null : BigInt(safeInteger(m[name], `D1 ${name}`)));
        return {
          statement: BigInt(index),
          changes: count("changes"),
          last_row_id: count("last_row_id"),
          rows_read: count("rows_read"),
          rows_written: count("rows_written"),
          duration_ms: m.duration ?? null,
          changed_db: m.changed_db ?? null,
        };
      }),
    };
  },
});

export const D1_FUNCTIONS = [d1Tables, d1Columns, d1ReadTable, d1Query, d1Execute];
