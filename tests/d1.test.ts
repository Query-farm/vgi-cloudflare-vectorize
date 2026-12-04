import { describe, expect, test } from "bun:test";
import { CloudflareClient } from "../src/cloudflare.ts";
import { d1Read, mutationBatch, rawResult } from "../src/services/d1.ts";
import { parseParameters, readSql, sqlColumns, sqliteSelect, sqliteType, sqlValue } from "../src/services/d1_types.ts";

describe("D1 data contracts", () => {
  test("read-only classifier ignores quoted content and rejects multiple statements and writable CTEs", () => {
    expect(readSql("/* note */ WITH x AS (SELECT 'DELETE;') SELECT * FROM x; -- end")).toContain("WITH");
    for (const sql of [
      "DELETE FROM t",
      "SELECT 1; DELETE FROM t",
      "WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x",
      "SELECT load_extension('evil')",
      "SELECT 1; /*bad",
    ])
      expect(() => readSql(sql)).toThrow();
  });
  test("int64 and blobs are lossless and never coerced silently", () => {
    expect(sqlValue("9223372036854775807", { name: "id", type: "BIGINT" })).toBe(9223372036854775807n);
    expect(() => sqlValue(9007199254740992, { name: "id", type: "BIGINT" })).toThrow("Unsafe integer");
    expect(() => sqlValue("9223372036854775808", { name: "id", type: "BIGINT" })).toThrow("range");
    expect(sqlValue("00ff", { name: "data", type: "BLOB" })).toEqual(new Uint8Array([0, 255]));
    expect(sqlValue(null, { name: "data", type: "BLOB" })).toBeNull();
    expect(() => sqlValue("yes", { name: "flag", type: "BOOLEAN" })).toThrow();
    expect(sqliteSelect({ name: 'a"b', type: "BIGINT" })).toBe('CAST("a""b" AS TEXT) AS "a""b"');
    expect(sqliteType("DECIMAL(20,2)")).toBe("VARCHAR");
  });
  test("reject ambiguous result schemas and lossy parameters", () => {
    expect(() => sqlColumns('[{"name":"a","type":"BIGINT"},{"name":"A","type":"VARCHAR"}]')).toThrow("Duplicate");
    expect(() => parseParameters("[9007199254740993]")).toThrow();
    expect(parseParameters('[null,"9007199254740993",true,2.5]')).toEqual([null, "9007199254740993", true, 2.5]);
    expect(() => mutationBatch("[]")).toThrow();
    expect(mutationBatch('[{"sql":"INSERT INTO x VALUES (?)","params":[1]}]')).toHaveLength(1);
  });
  test("raw responses reject failed statements and mismatched widths", () => {
    expect(rawResult({ success: true, results: { columns: ["id"], rows: [["5"]] } }).rows).toEqual([{ id: "5" }]);
    expect(() => rawResult({ success: false })).toThrow();
    expect(() => rawResult({ success: true, results: { columns: ["id"], rows: [[]] } })).toThrow("width");
  });
  test("read API uses raw endpoint, parameter binding and validated auth", async () => {
    let request: { path: string; auth: string | null; body: unknown } | undefined;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        request = { path: new URL(req.url).pathname, auth: req.headers.get("authorization"), body: await req.json() };
        return Response.json({
          success: true,
          result: [{ success: true, results: { columns: ["n"], rows: [["9223372036854775807"]] }, meta: {} }],
        });
      },
    });
    const old = process.env.CLOUDFLARE_API_BASE;
    process.env.CLOUDFLARE_API_BASE = server.url.origin;
    try {
      const client = new CloudflareClient({
        test: { type: "cloudflare_services", api_token: "fixture", account_id: "account" },
      });
      expect(
        (await d1Read(client, { database_id: "database", account_id: "" }, "SELECT ? AS n", ["9223372036854775807"]))
          .rows[0]?.n,
      ).toBe("9223372036854775807");
      expect(request).toEqual({
        path: "/accounts/account/d1/database/database/raw",
        auth: "Bearer fixture",
        body: { sql: "SELECT ? AS n", params: ["9223372036854775807"] },
      });
    } finally {
      if (old === undefined) delete process.env.CLOUDFLARE_API_BASE;
      else process.env.CLOUDFLARE_API_BASE = old;
      server.stop(true);
    }
  });
});
