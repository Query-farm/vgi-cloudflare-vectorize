/** Test-only external upstream. Never import this module into a production VGI bundle. */
import { handleBrowserAi } from "./browser_ai_fixture.ts";
import { handleStorage } from "./storage_fixture.ts";

// Structural declarations keep Cloudflare's global Worker types out of Bun's type environment.
interface SqlCursor {
  columnNames: string[];
  toArray(): Record<string, unknown>[];
}
interface FixtureState {
  storage: {
    sql: { exec(query: string, ...bindings: (string | number | null)[]): SqlCursor };
    transactionSync<T>(callback: () => T): T;
  };
}
interface FixtureEnv {
  FIXTURE_ACCESS_TOKEN: string;
  FIXTURE_JWKS: string;
  FIXTURE_STATE: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}
interface SqlRequest {
  sql: string;
  params?: unknown[];
}

const ACCOUNT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const STREAM = "0123456789abcdef0123456789abcdef";
const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result });
const authorized = (request: Request, env: FixtureEnv) =>
  Boolean(env.FIXTURE_ACCESS_TOKEN) &&
  request.headers.get("X-Verification-Token") === env.FIXTURE_ACCESS_TOKEN &&
  request.headers.get("Authorization") === "Bearer test-token";
const unauthorized = () => new Response("Unauthorized", { status: 401 });
const jsonValue = (value: unknown) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value);
const fixtureFailure = (error: unknown, env: FixtureEnv) => {
  let message = error instanceof Error ? error.message : "Unknown fixture failure";
  for (const secret of [env.FIXTURE_ACCESS_TOKEN, "test-token"])
    if (secret) message = message.replaceAll(secret, "[redacted]");
  message = message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 512);
  return Response.json({ success: false, errors: [{ message: `Verification fixture: ${message}` }] }, { status: 500 });
};

export class VerificationFixture {
  constructor(
    private readonly ctx: FixtureState,
    private readonly env: FixtureEnv,
  ) {
    ctx.storage.transactionSync(() => {
      const sql = ctx.storage.sql;
      sql.exec("CREATE TABLE IF NOT EXISTS verification_fixture_state(key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
      sql.exec(
        "CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, name TEXT, total REAL, payload BLOB, active BOOLEAN)",
      );
      sql.exec("CREATE TABLE IF NOT EXISTS empty_orders(id INTEGER, name TEXT)");
      sql.exec("CREATE TABLE IF NOT EXISTS writes(id INTEGER PRIMARY KEY, name TEXT)");
      sql.exec("CREATE TABLE IF NOT EXISTS basin_orders(customer_id TEXT, total REAL)");
      if (sql.exec("SELECT value FROM verification_fixture_state WHERE key = 'initialized'").toArray().length === 0) {
        sql.exec("INSERT INTO basin_orders VALUES ('a',1.5),('b',2.5)");
        sql.exec("INSERT INTO verification_fixture_state VALUES ('initialized',1),('ingested',0)");
        sql.exec(
          "INSERT INTO orders VALUES (1,'first',1.5,x'00ff',1),(2,NULL,NULL,NULL,0),(9223372036854775807,'last',3.5,x'',1)",
        );
      }
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (!authorized(request, this.env)) return unauthorized();
    for (const handler of [handleBrowserAi, this.handleDataSql.bind(this), handleStorage]) {
      const response = await handler(request);
      if (response !== undefined) return response;
    }
    return Response.json({ success: false, errors: [{ message: "Unmocked fixture route" }] }, { status: 404 });
  }

  private async handleDataSql(request: Request): Promise<Response | undefined> {
    const path = new URL(request.url).pathname;
    const sql = this.ctx.storage.sql;
    if (path === "/data-sql-fixture-state")
      return ok({
        ingested:
          sql.exec("SELECT value FROM verification_fixture_state WHERE key = 'ingested'").toArray()[0]?.value ?? 0,
      });

    if (path === `/accounts/${ACCOUNT}/d1/database/db/raw`) {
      const body = (await request.json()) as Partial<SqlRequest> & { batch?: SqlRequest[] };
      const run = (item: SqlRequest) => {
        // D1 and Basin originally used separate SQLite databases. Hide the colocated
        // Basin table and Durable Object internals from D1's schema discovery query.
        const query = item.sql.replace(
          /FROM sqlite_schema WHERE/i,
          "FROM sqlite_schema WHERE name NOT IN ('basin_orders','verification_fixture_state') AND name NOT GLOB '__cf_*' AND",
        );
        const bindings = (item.params ?? []).map((value) => {
          if (value === null || typeof value === "string" || typeof value === "number") return value;
          if (typeof value === "boolean") return Number(value);
          throw new Error("Invalid fixture SQL parameter");
        });
        const cursor = sql.exec(query, ...bindings);
        const columns = cursor.columnNames;
        const rows = cursor.toArray();
        const changes = Number(sql.exec("SELECT changes() AS n").toArray()[0]?.n ?? 0);
        return {
          success: true,
          results: { columns, rows: rows.map((row) => columns.map((name) => jsonValue(row[name]))) },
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
          body.batch
            ? this.ctx.storage.transactionSync(() => body.batch?.map(run))
            : [run({ sql: body.sql ?? "", params: body.params })],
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
        const cursor = sql.exec(body.query.replaceAll("events.orders", "basin_orders"));
        const columns = cursor.columnNames;
        const rows = cursor
          .toArray()
          .map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, jsonValue(value)])));
        return ok({
          schema: columns.map((name) => ({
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
    if (path === `/accounts/${ACCOUNT}/pipelines/v1/streams/${STREAM}`)
      return ok({
        id: STREAM,
        name: "orders",
        http: { enabled: true, authentication: true },
        endpoint: `https://${STREAM}.ingest.cloudflare.com/v1`,
        schema: {
          fields: [
            { name: "customer_id", type: "string", required: true },
            { name: "total", type: "float64", required: true },
          ],
        },
      });
    if (path === "/v1") {
      const records = (await request.json()) as unknown[];
      sql.exec("UPDATE verification_fixture_state SET value = value + ? WHERE key = 'ingested'", records.length);
      return new Response(null, { status: 204 });
    }
    return undefined;
  }
}

export default {
  async fetch(request: Request, env: FixtureEnv): Promise<Response> {
    try {
      if (request.method === "GET" && new URL(request.url).pathname === "/jwks")
        return Response.json(JSON.parse(env.FIXTURE_JWKS));
      if (!authorized(request, env)) return unauthorized();
      return await env.FIXTURE_STATE.get(env.FIXTURE_STATE.idFromName("fixture")).fetch(request);
    } catch (error) {
      return fixtureFailure(error, env);
    }
  },
};
