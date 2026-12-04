/** Namespace-scoped AI Search retrieval and grounded chat. */

import { accountPath, asArray, asObject, type CloudflareClient, jsonString, safeInteger } from "../cloudflare.ts";
import { column } from "../meta.ts";
import { float64, int64, schema, utf8 } from "../vgi.ts";
import {
  finiteNumber,
  type Options,
  optionalNumber,
  optionalString,
  optionString,
  parseJson,
  type ResultRow,
  remoteRows,
  requiredString,
} from "./ai_runtime.ts";

const DOCS = "https://developers.cloudflare.com/ai-search/api/search/rest-api/";
const OPTIONS = {
  account_id: { type: utf8(), default: "", description: "Cloudflare account; empty uses the secret account_id." },
  namespace: { type: utf8(), default: "default", description: "AI Search namespace containing the instance." },
  options_json: {
    type: utf8(),
    default: "{}",
    description: "Serialized ai_search_options configuration; see the service documentation for supported settings.",
  },
};

function searchPath(client: CloudflareClient, options: Options, instance?: string): string {
  const segments = ["ai-search", "namespaces", requiredString(options.namespace, "namespace")];
  if (instance !== undefined) segments.push("instances", instance);
  return accountPath(client.accountId(optionString(options, "account_id") || undefined), ...segments);
}

export function searchOptions(value: string): Record<string, unknown> {
  const options = asObject(parseJson(value, "options_json"));
  if (options.retrieval !== undefined) {
    const retrieval = asObject(options.retrieval);
    if (retrieval.max_num_results !== undefined) {
      const count = safeInteger(retrieval.max_num_results, "max_num_results");
      if (count < 1 || count > 50) throw new Error("max_num_results must be between 1 and 50");
    }
    if (retrieval.match_threshold !== undefined) {
      const threshold = finiteNumber(retrieval.match_threshold, "match_threshold");
      if (threshold < 0 || threshold > 1) throw new Error("match_threshold must be between 0 and 1");
    }
    if (
      retrieval.retrieval_type !== undefined &&
      !["vector", "keyword", "hybrid"].includes(String(retrieval.retrieval_type))
    )
      throw new Error("retrieval_type must be vector, keyword, or hybrid");
  }
  return options;
}

const CHUNK_SCHEMA = schema([
  column("chunk_id", utf8(), "Matched chunk identifier.", false),
  column("score", float64(), "Relevance score reported by AI Search.", false),
  column("text", utf8(), "Retrieved chunk text.", false),
  column("chunk_type", utf8(), "Text or multimodal chunk type.", false),
  column("instance_id", utf8(), "Originating instance for cross-instance retrieval."),
  column("item_key", utf8(), "Source item key or path."),
  column("item_metadata", utf8(), "Source item metadata as JSON."),
  column("item_timestamp", utf8(), "Source item timestamp, when supplied."),
  column("scoring_details", utf8(), "Vector, keyword, fusion, and reranker details as JSON."),
  column("media_start_ms", float64(), "Start offset for media chunks, in milliseconds."),
  column("media_end_ms", float64(), "End offset for media chunks, in milliseconds."),
  column("source_media_type", utf8(), "Original media type."),
  column("query_kind", utf8(), "Search query classification."),
  column("search_query", utf8(), "Query after rewriting, if returned."),
]);

export function searchRows(value: unknown, requestedInstance?: string): ResultRow[] {
  const result = asObject(value);
  return asArray(result.chunks).map((raw) => {
    const chunk = asObject(raw);
    const item = chunk.item == null ? {} : asObject(chunk.item);
    const text = optionalString(chunk.text, "chunk text");
    if (text === null) throw new Error("AI Search chunk is missing text");
    return {
      chunk_id: requiredString(chunk.id, "chunk ID"),
      score: finiteNumber(chunk.score, "chunk score"),
      text,
      chunk_type: requiredString(chunk.type, "chunk type"),
      instance_id: optionalString(chunk.instance_id ?? requestedInstance, "instance ID"),
      item_key: optionalString(item.key, "item key"),
      item_metadata: item.metadata == null ? null : jsonString(item.metadata),
      item_timestamp: item.timestamp == null ? null : String(item.timestamp),
      scoring_details: chunk.scoring_details == null ? null : jsonString(chunk.scoring_details),
      media_start_ms: optionalNumber(chunk.media_start_ms, "media start"),
      media_end_ms: optionalNumber(chunk.media_end_ms, "media end"),
      source_media_type: optionalString(chunk.source_media_type, "source media type"),
      query_kind: optionalString(result.query_kind, "query kind"),
      search_query: optionalString(result.search_query, "search query"),
    };
  });
}

export function searchMessages(value: string): Record<string, unknown>[] {
  const messages = asArray(parseJson(value, "messages_json")).map(asObject);
  if (!messages.length) throw new Error("messages_json must be a nonempty message array");
  for (const message of messages) requiredString(message.role, "message role");
  return messages;
}

const search = remoteRows({
  service: "ai_search",
  name: "search",
  title: "Retrieve AI Search Chunks",
  docsUrl: DOCS,
  description:
    "Retrieve typed text and multimodal chunks from an AI Search instance, including item provenance and relevance scores. NULL inputs yield no rows. Uses the current namespace-scoped API.",
  input: { instance_id: "AI Search instance identifier.", query: "Natural-language retrieval query." },
  options: OPTIONS,
  schema: CHUNK_SCHEMA,
  example:
    "SELECT text, score, item_key FROM cloudflare_services.ai_search.search('knowledge-base', 'password reset') ORDER BY score DESC",
  execute: async (client, input, options) => ({
    rows: searchRows(
      await client.result(`${searchPath(client, options, input.instance_id)}/search`, {
        method: "POST",
        json: { query: input.query, ai_search_options: searchOptions(optionString(options, "options_json")) },
        retry: "never",
      }),
      input.instance_id,
    ),
  }),
});

const messages = remoteRows({
  service: "ai_search",
  name: "search_messages",
  title: "Retrieve with Multimodal Messages",
  docsUrl: DOCS,
  description:
    "Search an AI Search instance using a message array containing text or supported multimodal content. Returns typed chunks with provenance. NULL inputs yield no rows.",
  input: {
    instance_id: "AI Search instance identifier.",
    messages_json: "Nonempty JSON message array with role/content fields.",
  },
  options: OPTIONS,
  schema: CHUNK_SCHEMA,
  example:
    'SELECT text, item_key FROM cloudflare_services.ai_search.search_messages(\'knowledge-base\', \'[{"role":"user","content":"reset password"}]\')',
  execute: async (client, input, options) => ({
    rows: searchRows(
      await client.result(`${searchPath(client, options, input.instance_id)}/search`, {
        method: "POST",
        json: {
          messages: searchMessages(input.messages_json ?? ""),
          ai_search_options: searchOptions(optionString(options, "options_json")),
        },
        retry: "never",
      }),
      input.instance_id,
    ),
  }),
});

const searchMany = remoteRows({
  service: "ai_search",
  name: "search_many",
  title: "Search Multiple AI Search Instances",
  docsUrl: DOCS,
  description:
    "Retrieve chunks across explicit AI Search instance IDs within a namespace. Each result retains its originating instance ID. NULL inputs yield no rows.",
  input: {
    instance_ids_json: "Nonempty JSON array of instance identifiers in one namespace.",
    query: "Natural-language retrieval query.",
  },
  options: OPTIONS,
  schema: CHUNK_SCHEMA,
  example:
    "SELECT instance_id, text, score FROM cloudflare_services.ai_search.search_many('[\"docs\",\"support\"]', 'password reset') ORDER BY score DESC",
  execute: async (client, input, options) => {
    const ids = asArray(parseJson(input.instance_ids_json ?? "", "instance_ids_json")).map((id) =>
      requiredString(id, "instance ID"),
    );
    if (!ids.length || new Set(ids).size !== ids.length)
      throw new Error("instance_ids_json must contain nonempty, unique instance IDs");
    const settings = searchOptions(optionString(options, "options_json"));
    if ("instance_ids" in settings) throw new Error("options_json cannot override instance_ids");
    return {
      rows: searchRows(
        await client.result(`${searchPath(client, options)}/search`, {
          method: "POST",
          json: { query: input.query, ai_search_options: { ...settings, instance_ids: ids } },
          retry: "never",
        }),
      ),
    };
  },
});

export function searchChatRows(value: unknown): ResultRow[] {
  const result = asObject(value);
  const chunks = asArray(result.chunks);
  return asArray(result.choices).map((raw, index) => {
    const choice = asObject(raw);
    const message = asObject(choice.message);
    if (message.content != null && typeof message.content !== "string" && !Array.isArray(message.content))
      throw new Error("Invalid chat content");
    return {
      choice_index: BigInt(choice.index == null ? index : safeInteger(choice.index, "choice index")),
      answer: typeof message.content === "string" ? message.content : null,
      message: jsonString(message),
      chunks: jsonString(chunks),
      model: optionalString(result.model, "model"),
      response_id: optionalString(result.id, "response ID"),
    };
  });
}

const chat = remoteRows({
  service: "ai_search",
  name: "chat",
  title: "Generate Grounded AI Search Answer",
  docsUrl:
    "https://developers.cloudflare.com/api/resources/ai_search/subresources/namespaces/subresources/instances/methods/chat_completions/",
  description:
    "Generate a grounded answer using an AI Search instance. Returns assistant choices and complete retrieval chunks for citations. NULL inputs produce no rows. Generation is not automatically retried.",
  input: { instance_id: "AI Search instance identifier.", messages_json: "Nonempty JSON conversation array." },
  options: OPTIONS,
  schema: schema([
    column("choice_index", int64(), "Choice index.", false),
    column("answer", utf8(), "Text answer; NULL for a multimodal message."),
    column("message", utf8(), "Complete assistant message JSON.", false),
    column("chunks", utf8(), "Retrieved source chunks and citation metadata as JSON.", false),
    column("model", utf8(), "Generation model when reported."),
    column("response_id", utf8(), "Chat response identifier."),
  ]),
  example:
    'SELECT answer, chunks FROM cloudflare_services.ai_search.chat(\'knowledge-base\', \'[{"role":"user","content":"How do I reset my password?"}]\')',
  execute: async (client, input, options) => ({
    rows: searchChatRows(
      await client.request(`${searchPath(client, options, input.instance_id)}/chat/completions`, {
        method: "POST",
        json: {
          messages: searchMessages(input.messages_json ?? ""),
          ai_search_options: searchOptions(optionString(options, "options_json")),
          stream: false,
        },
        retry: "never",
      }),
    ),
  }),
});

export const AI_SEARCH_FUNCTIONS = [search, messages, searchMany, chat];
