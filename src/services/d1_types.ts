/** Explicit, lossless SQL/Arrow boundary shared by the remote SQL services. */

import { column } from "../meta.ts";
import { bool } from "../types.ts";
import { binary, float64, int64, schema, utf8, type VgiDataType, type VgiSchema } from "../vgi.ts";

export type SqlType = "VARCHAR" | "BIGINT" | "DOUBLE" | "BOOLEAN" | "BLOB" | "JSON";
export interface SqlColumn {
  name: string;
  type: SqlType;
}
const TYPES: Record<SqlType, () => VgiDataType> = {
  VARCHAR: utf8,
  BIGINT: int64,
  DOUBLE: float64,
  BOOLEAN: bool,
  BLOB: binary,
  JSON: utf8,
};

export function quoteIdentifier(value: string): string {
  if (!value || value.includes("\0")) throw new Error("SQL identifiers must be nonempty and contain no NUL");
  return `"${value.replaceAll('"', '""')}"`;
}

/** Read-only classifier, not a SQL parser. Quoted identifiers/literals and comments
 * are skipped; conservative rejection of unquoted mutation keywords is deliberate. */
export function readSql(sql: string, allowDiscovery = false): string {
  if (!sql || sql.includes("\0")) throw new Error("SQL must be nonempty and contain no NUL");
  const tokens: string[] = [];
  let pos = 0;
  let semicolon = false;
  let end = sql.length;
  while (pos < sql.length) {
    const c = sql[pos] ?? "";
    if (/\s/.test(c)) {
      pos++;
      continue;
    }
    if (sql.slice(pos, pos + 2) === "--") {
      const next = sql.indexOf("\n", pos + 2);
      pos = next < 0 ? sql.length : next + 1;
      continue;
    }
    if (sql.slice(pos, pos + 2) === "/*") {
      const next = sql.indexOf("*/", pos + 2);
      if (next < 0) throw new Error("Unterminated SQL comment");
      pos = next + 2;
      continue;
    }
    if (semicolon) throw new Error("Exactly one SQL statement is allowed");
    if (c === ";") {
      semicolon = true;
      end = pos;
      pos++;
      continue;
    }
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const closing = c === "[" ? "]" : c;
      pos++;
      let closed = false;
      while (pos < sql.length) {
        if (sql[pos] !== closing) {
          pos++;
          continue;
        }
        if (sql[pos + 1] === closing && c !== "[") {
          pos += 2;
          continue;
        }
        pos++;
        closed = true;
        break;
      }
      if (!closed) throw new Error("Unterminated SQL literal or identifier");
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const start = pos++;
      while (pos < sql.length && /[A-Za-z0-9_$]/.test(sql[pos] ?? "")) pos++;
      tokens.push(sql.slice(start, pos).toUpperCase());
    } else pos++;
  }
  const allowed = allowDiscovery ? ["SELECT", "WITH", "SHOW", "DESCRIBE", "EXPLAIN"] : ["SELECT", "WITH"];
  if (!allowed.includes(tokens[0] ?? ""))
    throw new Error("Read queries require SELECT or WITH; use execute for mutations");
  const forbidden = new Set([
    "INSERT",
    "UPDATE",
    "DELETE",
    "REPLACE",
    "CREATE",
    "DROP",
    "ALTER",
    "ATTACH",
    "DETACH",
    "VACUUM",
    "PRAGMA",
    "REINDEX",
    "ANALYZE",
    "LOAD_EXTENSION",
    "INSTALL",
    "COPY",
    "CALL",
  ]);
  if (tokens.some((t) => forbidden.has(t))) throw new Error("Read query contains a mutation or unsupported operation");
  return sql.slice(0, end).trim();
}

export function sqlColumns(value: string): SqlColumn[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("schema_json must be a JSON array of {name,type} columns");
  }
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > 100)
    throw new Error("schema_json requires 1–100 columns");
  const names = new Set<string>();
  return parsed.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid schema column");
    const { name, type } = item as Record<string, unknown>;
    if (typeof name !== "string" || typeof type !== "string")
      throw new Error("Schema column requires string name and type");
    quoteIdentifier(name);
    if (names.has(name.toLowerCase())) throw new Error(`Duplicate column: ${name}`);
    names.add(name.toLowerCase());
    const normalized = type.toUpperCase();
    if (!(normalized in TYPES))
      throw new Error(`Unsupported SQL type ${type}; use VARCHAR, BIGINT, DOUBLE, BOOLEAN, BLOB or JSON`);
    return { name, type: normalized as SqlType };
  });
}

export function arrowSchema(columns: SqlColumn[]): VgiSchema {
  return schema(columns.map((c) => column(c.name, TYPES[c.type](), `Remote SQL ${c.type} column ${c.name}.`)));
}

export function sqliteType(declared: string): SqlType {
  const s = declared.toUpperCase();
  if (s.includes("INT")) return "BIGINT";
  if (/CHAR|CLOB|TEXT/.test(s)) return "VARCHAR";
  if (/REAL|FLOA|DOUB/.test(s)) return "DOUBLE";
  if (s === "BLOB") return "BLOB";
  if (/BOOL/.test(s)) return "BOOLEAN";
  // SQLite numeric/date/untyped columns can contain heterogeneous storage classes.
  // CAST to TEXT preserves their readable value without inventing an Arrow type.
  return "VARCHAR";
}

export function parseParameters(value: string): (string | number | boolean | null)[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("params_json must be a JSON array");
  }
  if (!Array.isArray(parsed) || parsed.length > 100) throw new Error("D1 allows at most 100 parameters");
  return parsed.map((v: unknown) => {
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "number" && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v))) return v;
    throw new Error("Parameters must be finite scalars; pass large integers as decimal strings and CAST(? AS INTEGER)");
  });
}

/** Encode BIGINT as text at the source, before JSON can round it. */
export function sqliteSelect(c: SqlColumn): string {
  const q = quoteIdentifier(c.name);
  if (c.type === "BIGINT" || c.type === "VARCHAR" || c.type === "JSON") return `CAST(${q} AS TEXT) AS ${q}`;
  if (c.type === "BLOB") return `CASE WHEN ${q} IS NULL THEN NULL ELSE hex(${q}) END AS ${q}`;
  return q;
}

export function sqlValue(value: unknown, c: SqlColumn): unknown {
  if (value === null) return null;
  if (value === undefined) throw new Error(`Remote SQL response omitted column ${c.name}`);
  if (c.type === "VARCHAR") {
    if (typeof value === "string") return value;
    throw new Error(`Expected text in ${c.name}`);
  }
  if (c.type === "JSON") return typeof value === "string" ? value : JSON.stringify(value);
  if (c.type === "BIGINT") {
    if (typeof value === "number" && !Number.isSafeInteger(value))
      throw new Error(`Unsafe integer in ${c.name}; CAST to text remotely`);
    if (
      (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") ||
      !/^-?\d+$/.test(String(value))
    )
      throw new Error(`Invalid integer in ${c.name}`);
    const n = BigInt(value);
    if (n < -(1n << 63n) || n >= 1n << 63n) throw new Error(`BIGINT out of range in ${c.name}`);
    return n;
  }
  if (c.type === "DOUBLE") {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Invalid finite number in ${c.name}`);
    return value;
  }
  if (c.type === "BOOLEAN") {
    if (value === true || value === 1) return true;
    if (value === false || value === 0) return false;
    throw new Error(`Invalid boolean in ${c.name}`);
  }
  if (typeof value !== "string" || !/^(?:[\da-fA-F]{2})*$/.test(value))
    throw new Error(`Invalid hex BLOB in ${c.name}`);
  return Uint8Array.from(value.match(/../g) ?? [], (v) => Number.parseInt(v, 16));
}

export function rowsToColumns(
  rows: Record<string, unknown>[],
  specs: SqlColumn[],
  outputSchema: VgiSchema,
): Record<string, unknown[]> {
  const byName = new Map(specs.map((c) => [c.name, c]));
  return Object.fromEntries(
    outputSchema.fields.map((f) => {
      const spec = byName.get(f.name);
      if (!spec) throw new Error(`Unknown projected column ${f.name}`);
      return [f.name, rows.map((r) => sqlValue(r[f.name], spec))];
    }),
  );
}
