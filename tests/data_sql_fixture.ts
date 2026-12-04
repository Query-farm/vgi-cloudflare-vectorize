/** Disposable SQLite-backed D1/Basin wire fixtures; no credentials or cloud access. */
import { Database } from "bun:sqlite";

const d1 = new Database(":memory:");
d1.exec(
  "CREATE TABLE orders(id INTEGER PRIMARY KEY, name TEXT, total REAL, payload BLOB, active BOOLEAN); INSERT INTO orders VALUES (1,'first',1.5,x'00ff',1),(2,NULL,NULL,NULL,0),(9223372036854775807,'last',3.5,x'',1); CREATE TABLE empty_orders(id INTEGER, name TEXT); CREATE TABLE writes(id INTEGER PRIMARY KEY, name TEXT)",
);
const basin = new Database(":memory:");
basin.exec("CREATE TABLE orders(customer_id TEXT, total REAL); INSERT INTO orders VALUES ('a',1.5),('b',2.5)");
const ACCOUNT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
export const FIXTURE_STREAM = "0123456789abcdef0123456789abcdef";
let ingested = 0;
const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result });

export async function handleDataSql(request: Request): Promise<Response | undefined> {
  const path = new URL(request.url).pathname;
  const relevant =
    path.includes("/d1/database/") ||
    path.includes("/basin-sql/") ||
    path.includes("/pipelines/v1/streams/") ||
    path === "/v1" ||
    path === "/data-sql-fixture-state";
  if (!relevant) return undefined;
  if (request.headers.get("authorization") !== "Bearer test-token")
    return Response.json({ success: false, errors: [{ message: "Bad fixture auth" }] }, { status: 401 });
  if (path === "/data-sql-fixture-state") return ok({ ingested });
  if (path === `/accounts/${ACCOUNT}/d1/database/db/raw`) {
    const body = (await request.json()) as {
      sql?: string;
      params?: unknown[];
      batch?: { sql: string; params?: unknown[] }[];
    };
    const run = (item: { sql: string; params?: unknown[] }) => {
      const stmt = d1.query(item.sql);
      const rows = stmt.all(...((item.params ?? []) as (string | number | null)[])) as Record<string, unknown>[];
      const columns = stmt.columnNames;
      const changes = Number((d1.query("SELECT changes() AS n").get() as { n: number }).n);
      return {
        success: true,
        results: { columns, rows: rows.map((row) => columns.map((name) => row[name])) },
        meta: {
          changes,
          last_row_id: 1,
          rows_read: rows.length,
          rows_written: body.batch ? changes : 0,
          duration: 0.5,
          changed_db: Boolean(body.batch),
        },
      };
    };
    try {
      return ok(
        body.batch ? d1.transaction(() => body.batch?.map(run))() : [run({ sql: body.sql ?? "", params: body.params })],
      );
    } catch {
      return Response.json(
        { success: false, errors: [{ code: 7500, message: "Invalid fixture SQL" }] },
        { status: 400 },
      );
    }
  }
  if (path === `/api/v1/accounts/${ACCOUNT}/basin-sql/query/warehouse`) {
    const body = (await request.json()) as { query: string; warehouse: string };
    if (body.warehouse !== `${ACCOUNT}_warehouse`) return Response.json({ success: false }, { status: 400 });
    if (body.query === "SHOW NAMESPACES")
      return ok({ schema: [{ name: "namespace", type: "Utf8" }], rows: [{ namespace: "events" }], metrics: {} });
    if (body.query.startsWith("SHOW TABLES IN"))
      return ok({ schema: [{ name: "table", type: "Utf8" }], rows: [{ table: "orders" }], metrics: {} });
    try {
      const stmt = basin.query(body.query.replaceAll("events.orders", "orders"));
      const rows = stmt.all();
      return ok({
        schema: stmt.columnNames.map((name) => ({
          name,
          descriptor: { type: { name: name === "total" ? "float64" : "utf8" }, nullable: true },
        })),
        rows,
        metrics: { r2_requests_count: 1, files_scanned: 1, bytes_scanned: 100 },
      });
    } catch {
      return Response.json({ success: false, errors: [{ message: "Invalid Basin fixture SQL" }] }, { status: 400 });
    }
  }
  if (path === `/accounts/${ACCOUNT}/pipelines/v1/streams/${FIXTURE_STREAM}`)
    return ok({
      id: FIXTURE_STREAM,
      name: "orders",
      http: { enabled: true, authentication: true },
      endpoint: `https://${FIXTURE_STREAM}.ingest.cloudflare.com/v1`,
      schema: {
        fields: [
          { name: "customer_id", type: "string", required: true },
          { name: "total", type: "float64", required: true },
        ],
      },
    });
  if (path === "/v1") {
    const records = (await request.json()) as unknown[];
    ingested += records.length;
    return new Response(null, { status: 204 });
  }
  return undefined;
}
