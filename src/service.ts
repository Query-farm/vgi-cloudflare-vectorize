/** Metadata shared by every independently runnable Cloudflare service worker. */
import type { VgiDataType, VgiField, VgiSchema } from "@query-farm/vgi";

/** SQL spelling used by result-column discovery, rather than Arrow's spelling. */
export function sqlType(type: VgiDataType): string {
  const detail = type as VgiDataType & {
    bitWidth?: number;
    isSigned?: boolean;
    precision?: number;
    scale?: number;
    timezone?: string;
    unit?: number;
    children?: VgiField[];
    listSize?: number;
  };
  switch (type.typeId) {
    case 1:
      return "NULL";
    case 2:
      return `${detail.isSigned === false ? "U" : ""}${({ 8: "TINYINT", 16: "SMALLINT", 32: "INTEGER", 64: "BIGINT" } as Record<number, string>)[detail.bitWidth ?? 64]}`;
    case 3:
      return detail.precision === 2 ? "DOUBLE" : "FLOAT";
    case 4:
    case 15:
    case 19:
      return "BLOB";
    case 5:
    case 20:
      return "VARCHAR";
    case 6:
      return "BOOLEAN";
    case 7:
      return `DECIMAL(${detail.precision},${detail.scale})`;
    case 8:
      return "DATE";
    case 9:
      return "TIME";
    case 10:
      return detail.timezone
        ? "TIMESTAMP WITH TIME ZONE"
        : (({ 0: "TIMESTAMP_S", 1: "TIMESTAMP_MS", 2: "TIMESTAMP", 3: "TIMESTAMP_NS" } as Record<number, string>)[
            detail.unit ?? 2
          ] ?? "TIMESTAMP");
    case 12:
    case 16: {
      const child = detail.children?.[0];
      if (!child) throw new Error("List type has no child field.");
      return `${sqlType(child.type)}[${type.typeId === 16 ? detail.listSize : ""}]`;
    }
    case 13:
      return `STRUCT(${detail.children?.map((f) => `"${f.name.replaceAll('"', '""')}" ${sqlType(f.type)}`).join(", ")})`;
    default:
      throw new Error(`Unsupported result metadata Arrow type ${String(type)}.`);
  }
}

export function serviceTags(
  service: string,
  title: string,
  description: string,
  outputSchema: VgiSchema,
  docsUrl: string,
): Record<string, string> {
  return {
    "vgi.title": title,
    "vgi.category": service,
    "vgi.keywords": JSON.stringify(["cloudflare", service, "api", "sql"]),
    "vgi.doc_llm": `${description} Authentication uses the cloudflare_services DuckDB secret. See ${docsUrl} for upstream semantics and limits.`,
    "vgi.doc_md": `## ${title}\n\n${description}\n\n[Cloudflare documentation](${docsUrl}). Authenticate with a cloudflare_services DuckDB secret containing api_token and account_id.`,
    "vgi.result_columns_schema": JSON.stringify(
      outputSchema.fields.map((field) => ({
        name: field.name,
        type: sqlType(field.type),
        description: field.metadata?.get("comment") ?? field.name,
      })),
    ),
  };
}
