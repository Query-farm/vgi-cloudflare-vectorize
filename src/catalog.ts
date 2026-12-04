/** Combined catalog and independently runnable service catalogs. */
import type { CatalogDescriptor, VgiFunction } from "@query-farm/vgi";
import { API_SECRET_TYPE } from "./cloudflare.ts";
import { CATALOG_COMMENT, CATALOG_NAME, CATALOG_TAGS, SOURCE_URL } from "./meta.ts";
import { AGENT_MEMORY_FUNCTIONS } from "./services/agent_memory.ts";
import { AI_FUNCTIONS } from "./services/ai.ts";
import { AI_SEARCH_FUNCTIONS } from "./services/ai_search.ts";
import { ARTIFACTS_FUNCTIONS } from "./services/artifacts.ts";
import { BASIN_FUNCTIONS } from "./services/basin.ts";
import { BROWSER_FUNCTIONS } from "./services/browser.ts";
import { D1_FUNCTIONS } from "./services/d1.ts";
import { K2_FUNCTIONS } from "./services/k2.ts";
import { KV_FUNCTIONS } from "./services/kv.ts";
import { QUEUES_FUNCTIONS } from "./services/queues.ts";
import { VECTORIZE_FUNCTIONS } from "./services/vectorize.ts";

const SERVICES: Record<string, { title: string; description: string; functions: VgiFunction[] }> = {
  browser: {
    title: "Browser Run",
    description: "Render pages, extract structured content and manage asynchronous crawls.",
    functions: BROWSER_FUNCTIONS,
  },
  d1: {
    title: "Cloudflare D1 Databases",
    description:
      "Read typed SQLite relations, execute parameterized queries and explicitly submit transactional write batches.",
    functions: D1_FUNCTIONS,
  },
  ai: {
    title: "Workers AI",
    description: "Run hosted models for generation, embeddings, reranking, binary inference and asynchronous batches.",
    functions: AI_FUNCTIONS,
  },
  ai_search: {
    title: "Cloudflare Knowledge Search",
    description: "Retrieve grounded chunks and generate answers from namespace-scoped search instances.",
    functions: AI_SEARCH_FUNCTIONS,
  },
  basin: {
    title: "Cloudflare Basin Lakehouse",
    description: "Query managed lake data and ingest schema-validated records through Pipelines.",
    functions: BASIN_FUNCTIONS,
  },
  vectorize: {
    title: "Cloudflare Vector Indexes",
    description: "Search vector indexes and explicitly insert, update or delete vectors.",
    functions: VECTORIZE_FUNCTIONS,
  },
  kv: {
    title: "Workers KV",
    description: "List keys, read binary or text values and explicitly mutate eventually consistent key/value data.",
    functions: KV_FUNCTIONS,
  },
  queues: {
    title: "Cloudflare Message Queues",
    description: "Publish messages, acquire visibility leases and explicitly acknowledge or extend them.",
    functions: QUEUES_FUNCTIONS,
  },
  k2: {
    title: "Cloudflare Durable Streams",
    description:
      "Produce and consume durable partitioned streams with explicit subscription leases and acknowledgements.",
    functions: K2_FUNCTIONS,
  },
  agent_memory: {
    title: "Persistent Agent Memory",
    description: "Retrieve persistent memory and explicitly manage agent conversations and consolidation.",
    functions: AGENT_MEMORY_FUNCTIONS,
  },
  artifacts: {
    title: "Cloudflare Versioned Artifacts",
    description: "Read repository snapshots, commit history, trees and binary files with revision pinning.",
    functions: ARTIFACTS_FUNCTIONS,
  },
};
export const SERVICE_NAMES = Object.keys(SERVICES);
const CATALOG_TITLES: Record<string, string> = {
  browser: "Cloudflare Browser Run",
  d1: "Cloudflare D1",
  ai: "Cloudflare Workers AI",
  ai_search: "Cloudflare AI Search",
  basin: "Cloudflare Basin",
  vectorize: "Cloudflare Vectorize",
  kv: "Cloudflare Workers KV",
  queues: "Cloudflare Queues",
  k2: "Cloudflare K2",
  agent_memory: "Cloudflare Agent Memory",
  artifacts: "Cloudflare Artifacts",
};

function serviceSchema(name: string) {
  const service = SERVICES[name];
  if (!Object.hasOwn(SERVICES, name) || !service)
    throw new Error(`Unknown service '${name}'; choose ${SERVICE_NAMES.join(", ")}.`);
  const examples = service.functions.flatMap((fn) => fn.meta.examples ?? []);
  for (const fn of service.functions) {
    fn.meta.tags = { ...fn.meta.tags, "vgi.example_queries": JSON.stringify(fn.meta.examples ?? []) };
  }
  return {
    path: [name],
    comment: service.description,
    functions: service.functions,
    tags: {
      provider: "cloudflare",
      "vgi.title": service.title,
      "vgi.keywords": JSON.stringify(["cloudflare", name, "sql"]),
      "vgi.doc_llm": `${service.description} Use fully qualified cloudflare_services.${name} function names. Functions require a cloudflare_services secret with api_token and account_id.`,
      "vgi.doc_md": `## ${service.title}\n\n${service.description}\n\nCredentials: a cloudflare_services DuckDB secret containing api_token and account_id.`,
      "vgi.categories": JSON.stringify([{ name, title: service.title, description: service.description }]),
      "vgi.example_queries": JSON.stringify(examples),
    },
  };
}
export function createCatalog(service?: string): CatalogDescriptor {
  const names = service ? [service] : SERVICE_NAMES;
  const schemas = names.map(serviceSchema);
  const tasks = schemas.flatMap((entry) =>
    entry.functions.map((fn) => ({
      name: `${entry.path[0]}_${fn.meta.name}`,
      prompt: `Using Cloudflare ${entry.path[0]}, ${fn.meta.examples?.[0]?.description ?? fn.meta.description} Use the documented ${fn.meta.name} example arguments and return its projected results. This task requires a configured service fixture or authorized Cloudflare resource.`,
    })),
  );
  return {
    name: CATALOG_NAME,
    comment: service
      ? `${CATALOG_TITLES[service]} connector exposing the ${service} SQL schema with caller-provided Cloudflare credentials.`
      : CATALOG_COMMENT,
    sourceUrl: SOURCE_URL,
    tags: {
      ...CATALOG_TAGS,
      ...(service ? { "vgi.title": CATALOG_TITLES[service] ?? service } : {}),
      "vgi.agent_test_tasks": JSON.stringify(tasks),
      "vgi.executable_examples": JSON.stringify([
        {
          name: "bind_without_execution",
          description:
            "Bind a documented typed relation without making a remote request. LIMIT 0 intentionally returns no rows.",
          sql: `SELECT * FROM (${schemas[0]?.functions[0]?.meta.examples?.[0]?.sql}) AS documented_example LIMIT 0`,
          expected_result: [],
        },
      ]),
    },
    secretTypes: [API_SECRET_TYPE],
    schemas,
    defaultSchema: service ?? "browser",
  };
}
export const CATALOG = createCatalog();
