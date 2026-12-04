import { type CloudflareClient, segment } from "../cloudflare.ts";
import { column } from "../meta.ts";
import { bool, float32 } from "../types.ts";
import { float64, int64, list, schema, utf8 } from "../vgi.ts";
import {
  array,
  byteLength,
  integer,
  json,
  nextCursor,
  nullableBigInt,
  object,
  optionalText,
  parseJson,
  storageTable,
  stringArray,
  text,
} from "./storage_helpers.ts";

const DOC = "https://developers.cloudflare.com/vectorize/reference/client-api/";
interface IndexArgs {
  account_id: string;
  index_name: string;
}
const indexArgs = { index_name: utf8() };
const indexDocs = { index_name: "Name of an existing Vectorize V2 index." };
function path(client: CloudflareClient, args: IndexArgs, suffix: string): string {
  return `/accounts/${segment(client.accountId(args.account_id))}/vectorize/v2/indexes/${segment(text(args.index_name, "index_name"))}/${suffix}`;
}

export const VECTOR_SCHEMA = schema([
  column("id", utf8(), "Vector identifier.", false),
  column("score", float64(), "Similarity score in the index's distance metric; NULL for ID lookups."),
  column("values", list(float32()), "Stored Float32 embedding, when requested."),
  column("metadata", utf8(), "Vector metadata encoded as JSON, when requested."),
  column("namespace", utf8(), "Optional vector namespace."),
]);

export function finiteVector(value: unknown): number[] {
  const values = array(value, "vector");
  if (!values.length || values.length > 1536) throw new Error("vector must have between 1 and 1536 dimensions");
  return values.map((v) => {
    if (typeof v !== "number" || !Number.isFinite(v) || !Number.isFinite(Math.fround(v))) {
      throw new Error("vector dimensions must be finite Float32-compatible numbers");
    }
    return v;
  });
}

export function vectorRows(value: unknown): Record<string, unknown>[] {
  return array(value, "vectors").map((v) => {
    const row = object(v, "vector");
    const score = row.score;
    if (score !== undefined && (typeof score !== "number" || !Number.isFinite(score))) {
      throw new Error("Cloudflare returned a nonnumeric vector score");
    }
    return {
      id: text(row.id, "vector id"),
      score: score ?? null,
      values: row.values === undefined || row.values === null ? null : finiteVector(row.values),
      metadata: json(row.metadata),
      namespace: optionalText(row.namespace, "namespace"),
    };
  });
}

export const query = storageTable<
  IndexArgs & { vector: unknown; top_k: bigint; metadata_mode: string; return_values: boolean; filter_json: string }
>({
  service: "vectorize",
  name: "query",
  docsUrl: DOC,
  description: "Find nearest vectors with a typed embedding and optional metadata filter; returns scored matches.",
  args: {
    ...indexArgs,
    vector: list(float64()),
    top_k: int64(),
    metadata_mode: utf8(),
    return_values: bool(),
    filter_json: utf8(),
  },
  defaults: { top_k: 10, metadata_mode: "all", return_values: false, filter_json: "{}" },
  argDocs: {
    ...indexDocs,
    vector: "Query embedding; dimension must match the index.",
    top_k: "Maximum neighbors: 1–50 when returning metadata or values; otherwise up to 100.",
    metadata_mode: "Return none, indexed, or all metadata.",
    return_values: "Include stored embedding values.",
    filter_json: "JSON object containing a Vectorize metadata filter.",
  },
  constraints: { top_k: { ge: 1, le: 100 }, metadata_mode: { choices: ["none", "indexed", "all"] } },
  outputSchema: VECTOR_SCHEMA,
  examples: [
    {
      sql: "SELECT id, score FROM cloudflare_services.vectorize.query('documents', [0.1, 0.2, 0.3], top_k := 5) ORDER BY score DESC",
      description: "Find the five closest document vectors.",
    },
  ],
  run: async (client, args) => {
    const topK = integer(args.top_k, "top_k", 1, args.return_values || args.metadata_mode !== "none" ? 50 : 100);
    const result = object(
      await client.result(path(client, args, "query"), {
        method: "POST",
        retry: "safe",
        json: {
          vector: finiteVector(args.vector),
          topK,
          returnMetadata: args.metadata_mode,
          returnValues: args.return_values,
          filter: object(parseJson(args.filter_json, "filter_json"), "filter_json"),
        },
      }),
    );
    return { rows: vectorRows(result.matches) };
  },
});

export const getVectors = storageTable<IndexArgs & { ids: unknown }>({
  service: "vectorize",
  name: "vectors",
  docsUrl: DOC,
  description: "Retrieve up to 1000 stored vectors by identifier; nonexistent identifiers are omitted.",
  args: { ...indexArgs, ids: list(utf8()) },
  argDocs: { ...indexDocs, ids: "One through 1000 vector identifiers." },
  outputSchema: VECTOR_SCHEMA,
  examples: [
    {
      sql: "SELECT id, metadata FROM cloudflare_services.vectorize.vectors('documents', ['doc-1', 'doc-2']) ORDER BY id",
      description: "Read stored document vectors and metadata.",
    },
  ],
  run: async (client, args) => ({
    rows: vectorRows(
      await client.result(path(client, args, "get_by_ids"), {
        method: "POST",
        retry: "safe",
        json: { ids: stringArray(args.ids, "ids", 1000) },
      }),
    ),
  }),
});

export const listVectors = storageTable<IndexArgs & { page_size: bigint }>({
  service: "vectorize",
  name: "vector_ids",
  docsUrl: "https://developers.cloudflare.com/vectorize/best-practices/list-vectors/",
  description: "Stream all vector identifiers using expiring API cursors, fetching one bounded page per turn.",
  args: { ...indexArgs, page_size: int64() },
  defaults: { page_size: 1000 },
  argDocs: { ...indexDocs, page_size: "Identifiers per API page, from 1 through 1000." },
  constraints: { page_size: { ge: 1, le: 1000 } },
  outputSchema: schema([column("id", utf8(), "Vector identifier.", false)]),
  examples: [
    {
      sql: "SELECT count(*) AS vectors FROM cloudflare_services.vectorize.vector_ids('documents')",
      description: "Count every identifier in the index.",
    },
  ],
  run: async (client, args, state) => {
    const result = object(
      await client.result(path(client, args, "list"), {
        query: { count: Number(args.page_size), cursor: state.cursor || undefined },
      }),
    );
    const rows = array(result.vectors, "vectors").map((v) => ({ id: text(object(v).id, "vector id") }));
    if (typeof result.isTruncated !== "boolean") throw new Error("Missing Vectorize isTruncated pagination flag");
    const more = result.isTruncated && nextCursor(state, result.nextCursor);
    if (result.isTruncated && !more) throw new Error("Truncated Vectorize page has no continuation cursor");
    return { rows, more };
  },
});

const MUTATION_SCHEMA = schema([
  column(
    "mutation_id",
    utf8(),
    "Asynchronous mutation receipt; acceptance does not mean indexing has completed.",
    false,
  ),
  column("submitted", int64(), "Number of vector operations submitted in this request.", false),
]);

export function vectorsNdjson(value: unknown): { body: string; count: number } {
  const vectors = array(value, "vectors_json");
  if (!vectors.length || vectors.length > 5000) throw new Error("vectors_json must contain between 1 and 5000 vectors");
  let dimension = 0;
  const normalized = vectors.map((v) => {
    const row = object(v, "vector");
    const id = text(row.id, "vector id");
    if (byteLength(id) > 64) throw new Error("Vector identifier exceeds 64 UTF-8 bytes");
    const values = finiteVector(row.values);
    if (dimension && values.length !== dimension)
      throw new Error("All vectors in a batch must have the same dimension");
    dimension = values.length;
    const result: Record<string, unknown> = { id, values };
    if (row.namespace !== undefined) {
      const namespace = text(row.namespace, "namespace", true);
      if (byteLength(namespace) > 64) throw new Error("Vector namespace exceeds 64 UTF-8 bytes");
      result.namespace = namespace;
    }
    if (row.metadata !== undefined) {
      const metadata = object(row.metadata, "vector metadata");
      if (byteLength(JSON.stringify(metadata)) > 10_240) throw new Error("Vector metadata exceeds 10 KiB");
      for (const key of Object.keys(metadata)) {
        if (!key || /[."]/.test(key) || key.startsWith("$")) throw new Error("Invalid Vectorize metadata key");
      }
      result.metadata = metadata;
    }
    return JSON.stringify(result);
  });
  const body = `${normalized.join("\n")}\n`;
  if (byteLength(body) > 100_000_000) throw new Error("Vector batch exceeds 100 MB");
  return { body, count: vectors.length };
}

function mutation(name: "insert" | "upsert") {
  return storageTable<IndexArgs & { vectors_json: string }>({
    service: "vectorize",
    name,
    docsUrl: "https://developers.cloudflare.com/vectorize/best-practices/insert-vectors/",
    description: `${name === "upsert" ? "Create or replace" : "Insert previously absent"} vectors from a JSON array of 1–5000 records containing id, values, optional metadata and namespace, transmitted as NDJSON. Returns an asynchronous receipt; request failures are never automatically retried.`,
    args: { ...indexArgs, vectors_json: utf8() },
    argDocs: {
      ...indexDocs,
      vectors_json: "JSON document containing vector identifiers, embeddings and optional metadata and namespaces.",
    },
    outputSchema: MUTATION_SCHEMA,
    examples: [
      {
        sql: `SELECT mutation_id, submitted FROM cloudflare_services.vectorize.${name}('documents', '[{"id":"doc-1","values":[0.1,0.2,0.3]}]')`,
        description: `Submit one vector for asynchronous ${name}.`,
      },
    ],
    run: async (client, args) => {
      const payload = vectorsNdjson(parseJson(args.vectors_json, "vectors_json"));
      const result = object(
        await client.result(path(client, args, name), {
          method: "POST",
          retry: "never",
          body: payload.body,
          headers: { "Content-Type": "application/x-ndjson" },
          query: { "unparsable-behavior": "error" },
        }),
      );
      return { rows: [{ mutation_id: text(result.mutationId, "mutationId"), submitted: BigInt(payload.count) }] };
    },
  });
}

export const deleteVectors = storageTable<IndexArgs & { ids: unknown }>({
  service: "vectorize",
  name: "delete_vectors",
  docsUrl: DOC,
  description:
    "Submit deletion of up to 1000 vector IDs and return an asynchronous mutation receipt; no automatic mutation retries.",
  args: { ...indexArgs, ids: list(utf8()) },
  argDocs: { ...indexDocs, ids: "One through 1000 vector identifiers to delete." },
  outputSchema: MUTATION_SCHEMA,
  examples: [
    {
      sql: "SELECT mutation_id FROM cloudflare_services.vectorize.delete_vectors('documents', ['obsolete-doc'])",
      description: "Delete an obsolete vector by ID.",
    },
  ],
  run: async (client, args) => {
    const ids = stringArray(args.ids, "ids", 1000);
    const result = object(
      await client.result(path(client, args, "delete_by_ids"), { method: "POST", retry: "never", json: { ids } }),
    );
    return { rows: [{ mutation_id: text(result.mutationId, "mutationId"), submitted: BigInt(ids.length) }] };
  },
});

export const indexInfo = storageTable<IndexArgs>({
  service: "vectorize",
  name: "index_info",
  docsUrl: DOC,
  description: "Read index dimensions, vector count, and the last processed mutation receipt.",
  args: indexArgs,
  argDocs: indexDocs,
  outputSchema: schema([
    column("dimensions", int64(), "Configured vector dimensions."),
    column("vector_count", int64(), "Current indexed vector count."),
    column("processed_mutation_id", utf8(), "Most recently processed mutation ID."),
    column("processed_at", utf8(), "ISO-8601 processing timestamp."),
  ]),
  examples: [
    {
      sql: "SELECT vector_count, processed_mutation_id FROM cloudflare_services.vectorize.index_info('documents')",
      description: "Inspect asynchronous indexing progress.",
    },
  ],
  run: async (client, args) => {
    const result = object(await client.result(path(client, args, "info")));
    return {
      rows: [
        {
          dimensions: nullableBigInt(result.dimensions, "dimensions"),
          vector_count: nullableBigInt(result.vectorCount, "vectorCount"),
          processed_mutation_id: optionalText(result.processedUpToMutation, "processedUpToMutation"),
          processed_at: optionalText(result.processedUpToDatetime, "processedUpToDatetime"),
        },
      ],
    };
  },
});

export const VECTORIZE_FUNCTIONS = [
  query,
  getVectors,
  listVectors,
  mutation("insert"),
  mutation("upsert"),
  deleteVectors,
  indexInfo,
];
