/** Shared discovery metadata for the Cloudflare data-plane workers. */
export { column, objectTags } from "./example_meta.ts";
export const CATALOG_NAME = "cloudflare_services";
export const VERSION = "0.1.0";
// Repository identity for this fixed-service release.
export const SOURCE_URL = "https://github.com/Query-farm/vgi-cloudflare-vectorize";
export const CATALOG_COMMENT =
  "Cloudflare application services in SQL: browser automation, AI inference and retrieval, databases, event streams, object metadata and versioned files.";
export const CATALOG_DOC_LLM =
  `${CATALOG_COMMENT} Schemas correspond to independent service workers. ` +
  "Create a cloudflare_services secret containing api_token and account_id before calling remote functions. " +
  "Reads return typed Arrow columns. Explicit mutation functions return receipts; executing a SELECT that contains them changes remote state. " +
  "Paid inference and mutations are never automatically retried. Queries are not cross-service transactions. " +
  "Read each function's documented upstream limits, permissions and consistency semantics before use.";
export const CATALOG_TAGS: Record<string, string> = {
  "vgi.title": "Cloudflare Application Platform",
  "vgi.subtitle": "Application services, AI, data and events through DuckDB SQL.",
  "vgi.doc_llm": CATALOG_DOC_LLM,
  "vgi.doc_md": `# Cloudflare Services\n\n${CATALOG_DOC_LLM}\n\n[Cloudflare documentation](https://developers.cloudflare.com/).`,
  "vgi.source_url": SOURCE_URL,
  "vgi.icon_url": "https://query.farm/media-kit/products/vgi/vgi-logo.png",
  "vgi.license": "0BSD",
  "vgi.author": "Query.Farm",
  "vgi.copyright": "Copyright 2026 Query.Farm LLC",
  "vgi.keywords": JSON.stringify(["cloudflare", "duckdb", "sql", "ai", "database", "events"]),
  "vgi.support_contact": "https://github.com/Query-farm/vgi-cloudflare-vectorize/issues",
  "vgi.support_policy_url": "https://github.com/Query-farm/vgi-cloudflare-vectorize#support",
};
