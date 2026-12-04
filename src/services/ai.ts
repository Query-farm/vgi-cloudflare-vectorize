/** Workers AI inference, vectorized embeddings, reranking, and batch handles. */

import {
  accountPath,
  asArray,
  asObject,
  CloudflareClient,
  jsonString,
  SECRET_TYPE,
  safeInteger,
  segment,
} from "../cloudflare.ts";
import { column } from "../meta.ts";
import { serviceTags } from "../service.ts";
import { bool } from "../types.ts";
import {
  batchFromColumns,
  binary,
  defineRowTransformFunction,
  FunctionStability,
  float64,
  int64,
  list,
  parentRowsMetadata,
  schema,
  utf8,
} from "../vgi.ts";
import {
  bytes,
  finiteNumber,
  type Options,
  optionalString,
  optionString,
  parseJson,
  type ResultRow,
  remoteAction,
  remoteRows,
  requiredString,
  rowColumns,
} from "./ai_runtime.ts";

const DOCS = "https://developers.cloudflare.com/workers-ai/";
const ACCOUNT = {
  account_id: {
    type: utf8(),
    default: "",
    description: "Account ID; empty uses account_id from the Cloudflare secret.",
  },
};
const REQUEST_OPTIONS = {
  ...ACCOUNT,
  options_json: {
    type: utf8(),
    default: "{}",
    description:
      "Additional model parameters as a JSON object; cannot override explicit parameters or enable streaming.",
  },
};

export function modelPath(client: CloudflareClient, options: Options, model: string): string {
  const parts = requiredString(model, "model").split("/");
  if (parts.some((part) => !part || part === "." || part === ".."))
    throw new Error("model must contain valid path components");
  return `${accountPath(client.accountId(optionString(options, "account_id") || undefined), "ai", "run")}/${parts.map(segment).join("/")}`;
}

export function inferenceOptions(value: string, protectedKeys: string[]): Record<string, unknown> {
  const body = asObject(parseJson(value, "options_json"));
  for (const key of protectedKeys) if (key in body) throw new Error(`options_json cannot override ${key}`);
  if (body.stream === true) throw new Error("SQL inference does not accept streaming responses; use stream:false");
  return body;
}

const run = remoteRows({
  service: "ai",
  name: "run",
  title: "Run Workers AI Model",
  docsUrl: `${DOCS}get-started/rest-api/`,
  description:
    "Run a JSON-output Workers AI model with a model-specific JSON request. Returns the unwrapped result as JSON. NULL inputs produce no row; paid inference is not retried.",
  input: {
    model: "Full model identifier, for example @cf/meta/llama-3.1-8b-instruct.",
    input_json: "Model-specific request JSON object, including prompt/messages/audio as required by the model.",
  },
  options: ACCOUNT,
  schema: schema([
    column("model", utf8(), "Requested model identifier.", false),
    column("result", utf8(), "Unwrapped model output as JSON.", false),
  ]),
  example:
    "SELECT result::JSON ->> 'response' AS answer FROM cloudflare_services.ai.run('@cf/meta/llama-3.1-8b-instruct', '{\"prompt\":\"Explain SQL joins\"}')",
  execute: async (client, input, options) => ({
    rows: [
      {
        model: input.model,
        result: jsonString(
          await client.result(modelPath(client, options, input.model ?? ""), {
            method: "POST",
            json: inferenceOptions(input.input_json ?? "", []),
            retry: "never",
          }),
        ),
      },
    ],
  }),
});

const runBinary = remoteRows({
  service: "ai",
  name: "run_binary",
  title: "Run Binary Output AI Model",
  docsUrl: `${DOCS}models/`,
  description:
    "Run a Workers AI model whose documented response is raw image or audio bytes. Returns a `BLOB`; use run for JSON-output models. NULL inputs yield no rows.",
  input: { model: "Full Workers AI model identifier.", input_json: "Model-specific JSON request body." },
  options: ACCOUNT,
  schema: schema([
    column("model", utf8(), "Requested model identifier.", false),
    column("data", binary(), "Raw image or audio response bytes.", false),
  ]),
  example:
    "SELECT model, octet_length(data) AS bytes FROM cloudflare_services.ai.run_binary('@cf/deepgram/aura-1', '{\"text\":\"Hello from SQL\"}')",
  execute: async (client, input, options) => ({
    rows: [
      {
        model: input.model,
        data: bytes(
          await client.request(modelPath(client, options, input.model ?? ""), {
            method: "POST",
            json: inferenceOptions(input.input_json ?? "", []),
            retry: "never",
            response: "bytes",
          }),
        ),
      },
    ],
  }),
});

export function completionRows(value: unknown): ResultRow[] {
  const result = asObject(value);
  const usage = result.usage == null ? {} : asObject(result.usage);
  return asArray(result.choices).map((raw, index) => {
    const choice = asObject(raw);
    const message = asObject(choice.message);
    const content = message.content;
    if (content !== null && content !== undefined && typeof content !== "string" && !Array.isArray(content))
      throw new Error("Completion content has an invalid shape");
    return {
      choice_index: BigInt(choice.index == null ? index : safeInteger(choice.index, "choice index")),
      content: typeof content === "string" ? content : null,
      message: jsonString(message),
      model: optionalString(result.model, "completion model"),
      finish_reason: optionalString(choice.finish_reason, "finish reason"),
      prompt_tokens: usage.prompt_tokens == null ? null : BigInt(safeInteger(usage.prompt_tokens, "prompt tokens")),
      completion_tokens:
        usage.completion_tokens == null ? null : BigInt(safeInteger(usage.completion_tokens, "completion tokens")),
      total_tokens: usage.total_tokens == null ? null : BigInt(safeInteger(usage.total_tokens, "total tokens")),
    };
  });
}

const COMPLETE_SCHEMA = schema([
  column("choice_index", int64(), "Choice position from the model response.", false),
  column("content", utf8(), "Assistant text, NULL for nontext/tool-only responses."),
  column("message", utf8(), "Complete assistant message JSON including any tool calls; tools are not executed.", false),
  column("model", utf8(), "Model reported by Cloudflare."),
  column("finish_reason", utf8(), "Reason generation stopped."),
  column("prompt_tokens", int64(), "Input token usage for the request."),
  column("completion_tokens", int64(), "Output token usage for the request."),
  column("total_tokens", int64(), "Total token usage for the request."),
]);

const complete = remoteRows({
  service: "ai",
  name: "complete",
  title: "Generate Chat Completion",
  docsUrl: `${DOCS}configuration/open-ai-compatibility/`,
  description:
    "Call Workers AI's OpenAI-compatible chat endpoint with a message array and return typed choices and usage. options_json supports JSON mode and generation controls. NULL input yields no rows.",
  input: {
    model: "Full Workers AI text-generation model identifier.",
    messages_json: "Nonempty JSON array of OpenAI-compatible role/content messages.",
  },
  options: REQUEST_OPTIONS,
  schema: COMPLETE_SCHEMA,
  example:
    'SELECT content, total_tokens FROM cloudflare_services.ai.complete(\'@cf/meta/llama-3.1-8b-instruct\', \'[{"role":"user","content":"Explain SQL"}]\') ORDER BY choice_index',
  execute: async (client, input, options) => {
    const messages = asArray(parseJson(input.messages_json ?? "", "messages_json"));
    if (!messages.length) throw new Error("messages_json must be a nonempty array");
    for (const raw of messages) requiredString(asObject(raw).role, "message role");
    const body = inferenceOptions(optionString(options, "options_json"), ["model", "messages"]);
    return {
      rows: completionRows(
        await client.request(
          accountPath(
            client.accountId(optionString(options, "account_id") || undefined),
            "ai",
            "v1",
            "chat",
            "completions",
          ),
          { method: "POST", json: { ...body, model: input.model, messages, stream: false }, retry: "never" },
        ),
      ),
    };
  },
});

export function embeddingVectors(value: unknown, count: number): number[][] {
  const result = asObject(value);
  const data = asArray(result.data);
  if (data.length !== count) throw new Error("Embedding response count does not match the input batch");
  const vectors: number[][] = new Array(count);
  const seen = new Set<number>();
  let dimensions: number | undefined;
  for (const raw of data) {
    const item = asObject(raw);
    const index = safeInteger(item.index, "embedding index");
    if (index < 0 || index >= count || seen.has(index))
      throw new Error("Embedding indexes must be unique and cover the input batch");
    const vector = asArray(item.embedding).map((value) => finiteNumber(value, "embedding element"));
    if (!vector.length || (dimensions !== undefined && dimensions !== vector.length))
      throw new Error("Embedding dimensions must be nonzero and consistent within a batch");
    dimensions = vector.length;
    seen.add(index);
    vectors[index] = vector;
  }
  return vectors;
}

const EMBED_SCHEMA = schema([
  column("embedding", list(float64()), "Model embedding as a list of finite floating-point values.", false),
  column("dimensions", int64(), "Number of vector components.", false),
  column("model", utf8(), "Requested embedding model identifier.", false),
]);
const embedDescription =
  "Embed text rows using one Workers AI HTTP request per Arrow batch (up to 32 texts). NULL rows are omitted and empty strings remain valid input. Returned indexes are checked and restored to input order.";
const embed = defineRowTransformFunction<Options>({
  name: "embed",
  description: embedDescription,
  args: { text: utf8() },
  namedArgs: { model: utf8(), account_id: utf8() },
  argDefaults: { model: "@cf/baai/bge-base-en-v1.5", account_id: "" },
  argDocs: {
    text: "Text to embed; NULL produces no output row.",
    model: "Workers AI embedding model; use the same model for documents and queries.",
    account_id: ACCOUNT.account_id.description,
  },
  requiredSecrets: [SECRET_TYPE],
  stability: FunctionStability.VOLATILE,
  inputRowsPerCall: 32,
  onBind: () => ({ outputSchema: EMBED_SCHEMA }),
  process: async (params, batch, out) => {
    const texts: string[] = [];
    const parents: number[] = [];
    for (let i = 0; i < batch.numRows; i++) {
      const text: unknown = batch.getChild("text")?.get(i);
      if (text == null) continue;
      if (typeof text !== "string") throw new Error("text must be a string");
      texts.push(text);
      parents.push(i);
    }
    const rows: ResultRow[] = [];
    if (texts.length) {
      const client = new CloudflareClient(params.secrets);
      const model = requiredString(params.args.model, "model");
      const result = await client.request(
        accountPath(client.accountId(optionString(params.args, "account_id") || undefined), "ai", "v1", "embeddings"),
        { method: "POST", json: { model, input: texts, encoding_format: "float" }, retry: "never" },
      );
      rows.push(
        ...embeddingVectors(result, texts.length).map((embedding) => ({
          embedding,
          dimensions: BigInt(embedding.length),
          model,
        })),
      );
    }
    out.emit(
      batchFromColumns(rowColumns(rows, params.outputSchema), params.outputSchema),
      parentRowsMetadata(parents, rows.length),
    );
  },
  tags: serviceTags(
    "ai",
    "Embed Text Batch",
    embedDescription,
    EMBED_SCHEMA,
    `${DOCS}configuration/open-ai-compatibility/`,
  ),
  examples: [
    {
      sql: "SELECT dimensions, embedding FROM cloudflare_services.ai.embed('Cloudflare SQL')",
      description: "Compute a hosted text embedding",
    },
  ],
});

export function rerankRows(value: unknown, documents: string[]): ResultRow[] {
  const result = asObject(value);
  const seen = new Set<number>();
  return asArray(result.response).map((raw, rank) => {
    const item = asObject(raw);
    const index = safeInteger(item.id, "reranking document ID");
    if (index < 0 || index >= documents.length || seen.has(index))
      throw new Error("Reranker returned a duplicate or out-of-range document ID");
    seen.add(index);
    return {
      document_index: BigInt(index),
      document: documents[index],
      score: finiteNumber(item.score, "rerank score"),
      rank: BigInt(rank + 1),
    };
  });
}

const rerank = remoteRows({
  service: "ai",
  name: "rerank",
  title: "Rerank Candidate Documents",
  docsUrl: `${DOCS}models/bge-reranker-base/`,
  description:
    "Score a JSON array of candidate documents against a query with the Workers AI reranker. Results retain the original document index. NULL inputs produce no rows.",
  input: {
    query: "Search query to score against the candidate documents.",
    documents_json: "JSON array of nonempty document strings; send only the retrieval candidate set.",
  },
  options: {
    ...ACCOUNT,
    model: {
      type: utf8(),
      default: "@cf/baai/bge-reranker-base",
      description: "Workers AI model supporting query/contexts reranking.",
    },
  },
  schema: schema([
    column("document_index", int64(), "Zero-based index in documents_json.", false),
    column("document", utf8(), "Original candidate text.", false),
    column("score", float64(), "Relevance score; greater means more relevant.", false),
    column("rank", int64(), "One-based position in the returned ordering.", false),
  ]),
  example:
    "SELECT document, score FROM cloudflare_services.ai.rerank('reset password', '[\"Open account settings\",\"Weather forecast\"]') ORDER BY score DESC",
  execute: async (client, input, options) => {
    const documents = asArray(parseJson(input.documents_json ?? "", "documents_json")).map((value) =>
      requiredString(value, "document"),
    );
    if (!documents.length) return { rows: [] };
    if (documents.length > 1000) throw new Error("Reranking accepts at most 1000 candidate documents per call");
    const result = await client.result(modelPath(client, options, optionString(options, "model")), {
      method: "POST",
      json: { query: input.query, contexts: documents.map((text) => ({ text })) },
      retry: "never",
    });
    return { rows: rerankRows(result, documents) };
  },
});

const batchSubmit = remoteAction({
  service: "ai",
  name: "batch_submit",
  title: "Submit AI Batch",
  docsUrl: `${DOCS}features/batch-api/rest-api/`,
  description:
    "Submit a model-specific asynchronous inference batch and return its request ID. This paid action is never retried; preserve the returned handle and query batch_results separately.",
  input: {
    model: "Workers AI model supporting the asynchronous Batch API.",
    requests_json: "Nonempty JSON array of model-specific requests; external_reference may identify each request.",
  },
  options: ACCOUNT,
  schema: schema([
    column("request_id", utf8(), "Cloudflare asynchronous request identifier.", false),
    column("status", utf8(), "Initial request status.", false),
    column("model", utf8(), "Model associated with the batch.", false),
  ]),
  example:
    'SELECT request_id, status FROM cloudflare_services.ai.batch_submit(\'@cf/baai/bge-m3\', \'[{"text":["example"],"external_reference":"doc-1"}]\')',
  execute: async (client, input, options) => {
    const requests = asArray(parseJson(input.requests_json ?? "", "requests_json"));
    if (!requests.length || requests.length > 1000)
      throw new Error("requests_json must contain between 1 and 1000 requests");
    for (const request of requests) asObject(request);
    const result = asObject(
      await client.result(modelPath(client, options, input.model ?? ""), {
        method: "POST",
        query: { queueRequest: true },
        json: { requests },
        retry: "never",
      }),
    );
    return {
      rows: [
        {
          request_id: requiredString(result.request_id, "batch request ID"),
          status: requiredString(result.status, "batch status"),
          model: requiredString(result.model, "batch model"),
        },
      ],
    };
  },
});

export function batchResultRows(value: unknown, requestId: string): ResultRow[] {
  const result = asObject(value);
  if (!Array.isArray(result.responses)) {
    return [
      {
        request_id: requestId,
        status: requiredString(result.status, "pending batch status"),
        response_index: null,
        external_reference: null,
        success: null,
        result: null,
        errors: null,
        usage: result.usage == null ? null : jsonString(result.usage),
      },
    ];
  }
  return result.responses.map((raw) => {
    const response = asObject(raw);
    if (typeof response.success !== "boolean") throw new Error("Batch response must include a success flag");
    return {
      request_id: requestId,
      status: "completed",
      response_index: BigInt(safeInteger(response.id, "batch response ID")),
      external_reference: optionalString(response.external_reference, "external_reference"),
      success: response.success,
      result: response.result == null ? null : jsonString(response.result),
      errors: response.errors == null ? null : jsonString(response.errors),
      usage: result.usage == null ? null : jsonString(result.usage),
    };
  });
}

const batchResults = remoteRows({
  service: "ai",
  name: "batch_results",
  title: "Inspect AI Batch Results",
  docsUrl: `${DOCS}features/batch-api/rest-api/`,
  description:
    "Read an existing asynchronous AI request. Pending jobs return a status row; completed jobs return one row per response, preserving individual errors. No waiting or resubmission occurs.",
  input: { model: "The model used when the batch was submitted.", request_id: "Request ID returned by batch_submit." },
  options: ACCOUNT,
  schema: schema([
    column("request_id", utf8(), "Asynchronous request ID.", false),
    column("status", utf8(), "Pending or completed status.", false),
    column("response_index", int64(), "Model-assigned response index; NULL while pending."),
    column("external_reference", utf8(), "Caller-provided correlation reference."),
    column("success", bool(), "Per-request success; NULL while pending."),
    column("result", utf8(), "Per-request model output as JSON."),
    column("errors", utf8(), "Per-request errors as JSON."),
    column("usage", utf8(), "Batch-wide usage JSON, repeated on each response row."),
  ]),
  example:
    "SELECT external_reference, result FROM cloudflare_services.ai.batch_results('@cf/baai/bge-m3', 'request-id') ORDER BY response_index",
  execute: async (client, input, options) => ({
    rows: batchResultRows(
      await client.result(modelPath(client, options, input.model ?? ""), {
        method: "POST",
        query: { queueRequest: true },
        json: { request_id: input.request_id },
        retry: "safe",
      }),
      input.request_id ?? "",
    ),
  }),
});

export const AI_FUNCTIONS = [run, runBinary, complete, embed, rerank, batchSubmit, batchResults];
