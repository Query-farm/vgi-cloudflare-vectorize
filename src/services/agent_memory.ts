/** Persistent Agent Memory conversations, retrieval, and explicit erasure. */

import { accountPath, asArray, asObject, type CloudflareClient, jsonString, safeInteger } from "../cloudflare.ts";
import { column } from "../meta.ts";
import { int64, schema, utf8 } from "../vgi.ts";
import {
  cursorString,
  type Options,
  optionalString,
  optionInteger,
  optionString,
  parseJson,
  type ResultRow,
  remoteAction,
  remoteRows,
  requiredString,
} from "./ai_runtime.ts";

const DOCS = "https://developers.cloudflare.com/agent-memory/api/http-api/";
const ACCOUNT = {
  account_id: { type: utf8(), default: "", description: "Cloudflare account ID; empty uses the secret account_id." },
};
const PROFILE = {
  namespace_name: "Agent Memory namespace name (not its generated namespace ID).",
  profile_id: "Application-chosen profile ID; a first write creates the profile.",
};
const SESSION = {
  ...ACCOUNT,
  session_id: { type: utf8(), default: "", description: "Optional conversation session ID; empty omits the session." },
};
const MEMORY_SCHEMA = schema([
  column("memory_id", utf8(), "Persistent memory identifier.", false),
  column("memory_type", utf8(), "Memory classification, when supplied."),
  column("summary", utf8(), "Short memory summary."),
  column("content", utf8(), "Full memory content; NULL in list results which omit it."),
  column("session_id", utf8(), "Associated conversation session, if any."),
  column("created_at", utf8(), "Creation timestamp returned by the API."),
  column("updated_at", utf8(), "Last update timestamp returned by the API."),
]);

function profilePath(client: CloudflareClient, input: Record<string, string>, options: Options): string {
  return accountPath(
    client.accountId(optionString(options, "account_id") || undefined),
    "agent-memory",
    "namespaces",
    input.namespace_name ?? "",
    "profiles",
    input.profile_id ?? "",
  );
}

export function memoryRow(value: unknown): ResultRow {
  const memory = asObject(value);
  return {
    memory_id: requiredString(memory.id, "memory ID"),
    memory_type: optionalString(memory.type, "memory type"),
    summary: optionalString(memory.summary, "memory summary"),
    content: optionalString(memory.content, "memory content"),
    session_id: optionalString(memory.sessionId, "session ID"),
    created_at: optionalString(memory.createdAt, "created timestamp"),
    updated_at: optionalString(memory.updatedAt, "updated timestamp"),
  };
}

function sessionBody(options: Options): Record<string, unknown> {
  const session = optionString(options, "session_id");
  return session ? { sessionId: session } : {};
}

const remember = remoteAction({
  service: "agent_memory",
  name: "remember",
  title: "Store Explicit Agent Memory",
  docsUrl: DOCS,
  description:
    "Store an explicit memory under an application profile. Creates the profile on first write. This explicit action is executed at scan time and is never automatically retried.",
  input: { ...PROFILE, content: "Explicit information to remember." },
  options: SESSION,
  schema: MEMORY_SCHEMA,
  example:
    "SELECT memory_id, summary FROM cloudflare_services.agent_memory.remember('support-agent', 'customer-42', 'Prefers email support', session_id => 'session-1')",
  execute: async (client, input, options) => ({
    rows: [
      memoryRow(
        await client.result(`${profilePath(client, input, options)}/remember`, {
          method: "POST",
          json: { content: input.content, ...sessionBody(options) },
          retry: "never",
        }),
      ),
    ],
  }),
});

export function ingestMessages(value: string): Record<string, unknown>[] {
  const messages = asArray(parseJson(value, "messages_json")).map(asObject);
  if (!messages.length) throw new Error("messages_json must contain at least one message");
  for (const message of messages) {
    requiredString(message.role, "message role");
    requiredString(message.content, "message content");
    if (message.timestamp != null && typeof message.timestamp !== "string")
      throw new Error("message timestamp must be a string");
  }
  return messages;
}

const ingest = remoteAction({
  service: "agent_memory",
  name: "ingest",
  title: "Extract Memories from Conversation",
  docsUrl: DOCS,
  description:
    "Ingest conversation messages so Agent Memory can extract durable memories. The API deduplicates repeated conversation input; the connector does not replay the request automatically.",
  input: { ...PROFILE, messages_json: "Nonempty JSON array of role/content messages with optional time." },
  options: SESSION,
  schema: schema([
    column("profile_id", utf8(), "Profile receiving the messages.", false),
    column("operation", utf8(), "Ingestion acknowledgement.", false),
    column("message_count", int64(), "Number of submitted messages.", false),
  ]),
  example:
    'SELECT operation, message_count FROM cloudflare_services.agent_memory.ingest(\'support-agent\', \'customer-42\', \'[{"role":"user","content":"Please contact me by email"}]\')',
  execute: async (client, input, options) => {
    const messages = ingestMessages(input.messages_json ?? "");
    await client.result(`${profilePath(client, input, options)}/ingest`, {
      method: "POST",
      json: { messages, ...sessionBody(options) },
      retry: "never",
    });
    return { rows: [{ profile_id: input.profile_id, operation: "ingested", message_count: BigInt(messages.length) }] };
  },
});

export function recallRow(value: unknown): ResultRow {
  const result = asObject(value);
  const answer = optionalString(result.answer, "recall answer");
  if (answer === null) throw new Error("Recall response is missing its answer");
  const candidates = asArray(result.candidates);
  return {
    answer,
    candidate_count: BigInt(safeInteger(result.count, "candidate count")),
    candidates: jsonString(candidates),
  };
}

const recall = remoteRows({
  service: "agent_memory",
  name: "recall",
  title: "Recall Profile Memories",
  docsUrl: DOCS,
  description:
    "Answer a query from a profile's memories and retain candidate IDs, summaries, sessions, and scores. Empty recalls still return one answer row with zero candidates. NULL inputs yield no rows.",
  input: { ...PROFILE, query: "Natural-language question about the profile." },
  options: {
    ...ACCOUNT,
    options_json: {
      type: utf8(),
      default: "{}",
      description: "Optional recall controls thinkingLevel and responseLength as JSON; query cannot be overridden.",
    },
  },
  schema: schema([
    column("answer", utf8(), "Memory-grounded answer; may be empty when no memories match.", false),
    column("candidate_count", int64(), "Number of matching memory candidates.", false),
    column("candidates", utf8(), "Candidate IDs, summaries, session IDs, and scores as JSON.", false),
  ]),
  example:
    "SELECT answer, candidate_count FROM cloudflare_services.agent_memory.recall('support-agent', 'customer-42', 'How should support contact this customer?')",
  execute: async (client, input, options) => {
    const settings = asObject(parseJson(optionString(options, "options_json"), "options_json"));
    if ("query" in settings) throw new Error("options_json cannot override query");
    return {
      rows: [
        recallRow(
          await client.result(`${profilePath(client, input, options)}/recall`, {
            method: "POST",
            json: { ...settings, query: input.query },
            retry: "never",
          }),
        ),
      ],
    };
  },
});

const memories = remoteRows({
  service: "agent_memory",
  name: "memories",
  title: "List Profile Memory Summaries",
  docsUrl: DOCS,
  description:
    "Read all cursor-paginated memory summaries for a profile. Optional session/type filters are applied by Cloudflare. List responses omit full content; use memory to fetch it. NULL inputs yield no rows.",
  input: PROFILE,
  options: {
    ...SESSION,
    memory_type: { type: utf8(), default: "", description: "Optional API memory type filter." },
    page_size: {
      type: int64(),
      default: 100n,
      description: "Page size from 1 to 100; pages are streamed automatically.",
      constraint: { ge: 1, le: 100 },
    },
  },
  schema: MEMORY_SCHEMA,
  example: "SELECT memory_id, summary FROM cloudflare_services.agent_memory.memories('support-agent', 'customer-42')",
  execute: async (client, input, options, cursor) => {
    const response = asObject(
      await client.request(`${profilePath(client, input, options)}/memories`, {
        query: {
          per_page: optionInteger(options, "page_size", 1, 100),
          cursor: cursor ?? undefined,
          session_id: optionString(options, "session_id") || undefined,
          type: optionString(options, "memory_type") || undefined,
        },
      }),
    );
    const info = response.result_info == null ? {} : asObject(response.result_info);
    return { rows: asArray(response.result).map(memoryRow), cursor: cursorString(info.cursor) };
  },
});

const memory = remoteRows({
  service: "agent_memory",
  name: "memory",
  title: "Get Full Memory Content",
  docsUrl: DOCS,
  description:
    "Fetch one stored memory including full content. Missing memories surface the Cloudflare error instead of being confused with an empty profile. NULL inputs yield no rows.",
  input: { ...PROFILE, memory_id: "Persistent memory ID." },
  options: ACCOUNT,
  schema: MEMORY_SCHEMA,
  example: "SELECT content FROM cloudflare_services.agent_memory.memory('support-agent', 'customer-42', 'memory-id')",
  execute: async (client, input, options) => ({
    rows: [
      memoryRow(
        await client.result(
          accountPath(
            client.accountId(optionString(options, "account_id") || undefined),
            "agent-memory",
            "namespaces",
            input.namespace_name ?? "",
            "profiles",
            input.profile_id ?? "",
            "memories",
            input.memory_id ?? "",
          ),
        ),
      ),
    ],
  }),
});

const summary = remoteRows({
  service: "agent_memory",
  name: "summary",
  title: "Summarize Profile Memories",
  docsUrl: DOCS,
  description:
    "Generate a profile memory summary with an optional Last Session scope. NULL inputs yield no rows; generation is not automatically retried.",
  input: PROFILE,
  options: SESSION,
  schema: schema([
    column("profile_id", utf8(), "Profile summarized.", false),
    column("summary", utf8(), "Generated summary; may be empty.", false),
  ]),
  example: "SELECT summary FROM cloudflare_services.agent_memory.summary('support-agent', 'customer-42')",
  execute: async (client, input, options) => {
    const result = asObject(
      await client.result(`${profilePath(client, input, options)}/summary`, {
        method: "POST",
        json: sessionBody(options),
        retry: "never",
      }),
    );
    const value = optionalString(result.summary, "profile summary");
    if (value === null) throw new Error("Memory response is missing its summary");
    return { rows: [{ profile_id: input.profile_id, summary: value }] };
  },
});

const forget = remoteAction({
  service: "agent_memory",
  name: "forget",
  title: "Delete One Agent Memory",
  docsUrl: DOCS,
  description:
    "Permanently delete one memory and return its former content. Explicit destructive action; never retried automatically.",
  input: { ...PROFILE, memory_id: "Memory ID to permanently delete." },
  options: ACCOUNT,
  schema: MEMORY_SCHEMA,
  example: "SELECT memory_id FROM cloudflare_services.agent_memory.forget('support-agent', 'customer-42', 'memory-id')",
  execute: async (client, input, options) => ({
    rows: [
      memoryRow(
        await client.result(
          accountPath(
            client.accountId(optionString(options, "account_id") || undefined),
            "agent-memory",
            "namespaces",
            input.namespace_name ?? "",
            "profiles",
            input.profile_id ?? "",
            "memories",
            input.memory_id ?? "",
          ),
          { method: "DELETE", retry: "never" },
        ),
      ),
    ],
  }),
});

const forgetSession = remoteAction({
  service: "agent_memory",
  name: "forget_session",
  title: "Delete Session Memories",
  docsUrl: DOCS,
  description:
    "Permanently delete all memories associated with one session. An absent session is a successful no-op. Explicit destructive action; never automatically retried.",
  input: { ...PROFILE, session_id: "Session whose memories should be permanently deleted." },
  options: ACCOUNT,
  schema: schema([
    column("profile_id", utf8(), "Affected profile.", false),
    column("session_id", utf8(), "Deleted session.", false),
    column("operation", utf8(), "Deletion acknowledgement.", false),
  ]),
  example:
    "SELECT operation FROM cloudflare_services.agent_memory.forget_session('support-agent', 'customer-42', 'session-1')",
  execute: async (client, input, options) => {
    await client.result(
      accountPath(
        client.accountId(optionString(options, "account_id") || undefined),
        "agent-memory",
        "namespaces",
        input.namespace_name ?? "",
        "profiles",
        input.profile_id ?? "",
        "sessions",
        input.session_id ?? "",
      ),
      { method: "DELETE", retry: "never" },
    );
    return { rows: [{ profile_id: input.profile_id, session_id: input.session_id, operation: "session_deleted" }] };
  },
});

const forgetProfile = remoteAction({
  service: "agent_memory",
  name: "forget_profile",
  title: "Delete Agent Memory Profile",
  docsUrl: DOCS,
  description:
    "Request deletion of an entire profile and all its memories. Explicit destructive action; never automatically retried. Completion follows Cloudflare's deletion lifecycle.",
  input: PROFILE,
  options: ACCOUNT,
  schema: schema([
    column("profile_id", utf8(), "Profile marked for deletion.", false),
    column("operation", utf8(), "Deletion acknowledgement.", false),
  ]),
  example: "SELECT operation FROM cloudflare_services.agent_memory.forget_profile('support-agent', 'customer-42')",
  execute: async (client, input, options) => {
    await client.result(profilePath(client, input, options), { method: "DELETE", retry: "never" });
    return { rows: [{ profile_id: input.profile_id, operation: "profile_deletion_requested" }] };
  },
});

export const AGENT_MEMORY_FUNCTIONS = [
  remember,
  ingest,
  recall,
  memories,
  memory,
  summary,
  forget,
  forgetSession,
  forgetProfile,
];
