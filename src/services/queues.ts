import { type CloudflareClient, segment } from "../cloudflare.ts";
import { column } from "../meta.ts";
import { int64, list, schema, utf8 } from "../vgi.ts";
import {
  array,
  byteLength,
  integer,
  json,
  nullableBigInt,
  object,
  optionalText,
  parseJson,
  storageTable,
  text,
} from "./storage_helpers.ts";

const DOC = "https://developers.cloudflare.com/queues/configuration/pull-consumers/";
interface QueueArgs {
  account_id: string;
  queue_id: string;
}
const args = { queue_id: utf8() };
const argDocs = { queue_id: "Existing Cloudflare queue identifier; pull requires an HTTP pull consumer." };
function path(client: CloudflareClient, a: QueueArgs, operation: string): string {
  return `/accounts/${segment(client.accountId(a.account_id))}/queues/${segment(text(a.queue_id, "queue_id"))}/messages/${operation}`;
}

export function queueMessages(value: unknown): Record<string, unknown>[] {
  const result = object(value, "pull result");
  return array(result.messages, "messages").map((v) => {
    const message = object(v, "message");
    const metadata = message.metadata === undefined ? {} : object(message.metadata, "message metadata");
    return {
      id: text(message.id, "message id"),
      body: text(message.body, "message body", true),
      content_type: optionalText(metadata["CF-Content-Type"], "content type"),
      metadata: json(message.metadata),
      lease_id: text(message.lease_id, "lease id"),
      attempts: nullableBigInt(message.attempts, "attempts"),
      timestamp_ms: nullableBigInt(message.timestamp_ms, "timestamp_ms"),
      backlog: nullableBigInt(result.message_backlog_count, "message_backlog_count"),
    };
  });
}

export const pull = storageTable<QueueArgs & { batch_size: bigint; visibility_timeout_ms: bigint }>({
  service: "queues",
  name: "pull",
  docsUrl: DOC,
  description:
    "Lease one bounded batch of queue messages. Never acknowledges automatically; retain lease_id and explicitly acknowledge or retry after durable processing. Delivery is at least once.",
  args: { ...args, batch_size: int64(), visibility_timeout_ms: int64() },
  defaults: { batch_size: 100, visibility_timeout_ms: 30_000 },
  argDocs: {
    ...argDocs,
    batch_size: "Maximum messages to lease, 1–100; a short batch is not an end-of-stream guarantee.",
    visibility_timeout_ms: "Lease visibility duration in milliseconds, 1 through 43200000 (12 hours).",
  },
  constraints: { batch_size: { ge: 1, le: 100 }, visibility_timeout_ms: { ge: 1, le: 43_200_000 } },
  outputSchema: schema([
    column("id", utf8(), "Ephemeral message identifier.", false),
    column("body", utf8(), "Unchanged API message body; may be base64 depending on content_type.", false),
    column("content_type", utf8(), "Producer content type from CF-Content-Type metadata."),
    column("metadata", utf8(), "Complete message metadata as JSON."),
    column("lease_id", utf8(), "Lease receipt for explicit acknowledgment or retry.", false),
    column("attempts", int64(), "Delivery attempt count."),
    column("timestamp_ms", int64(), "Published time in Unix milliseconds."),
    column("backlog", int64(), "Server-reported unacknowledged queue backlog, repeated per row."),
  ]),
  examples: [
    {
      sql: "SELECT id, body, lease_id FROM cloudflare_services.queues.pull('queue-id', batch_size := 10)",
      description: "Lease ten messages for explicit processing and acknowledgment.",
    },
  ],
  run: async (client, a) => ({
    rows: queueMessages(
      await client.result(path(client, a, "pull"), {
        method: "POST",
        retry: "never",
        json: { batch_size: Number(a.batch_size), visibility_timeout_ms: Number(a.visibility_timeout_ms) },
      }),
    ),
  }),
});

export function validateMessages(value: unknown): Record<string, unknown>[] {
  const messages = array(value, "messages_json");
  if (!messages.length || messages.length > 100) throw new Error("messages_json requires 1–100 messages");
  let totalBytes = 0;
  return messages.map((v) => {
    const message = object(v, "message");
    const contentType = message.content_type ?? "json";
    if (contentType !== "text" && contentType !== "json")
      throw new Error("REST publish content_type must be text or json");
    const body = contentType === "text" ? text(message.body, "text body", true) : object(message.body, "JSON body");
    const size = byteLength(contentType === "text" ? (body as string) : JSON.stringify(body));
    if (size + 100 > 128_000) throw new Error("Message exceeds the 128 KB limit including reserved metadata space");
    totalBytes += size + 100;
    if (totalBytes > 256_000) throw new Error("Message batch exceeds 256 KB including reserved metadata space");
    const result: Record<string, unknown> = { body, content_type: contentType };
    if (message.delay_seconds !== undefined)
      result.delay_seconds = integer(message.delay_seconds, "delay_seconds", 0, 86_400);
    return result;
  });
}

export const publish = storageTable<QueueArgs & { messages_json: string; delay_seconds: bigint }>({
  service: "queues",
  name: "publish",
  docsUrl: "https://developers.cloudflare.com/queues/examples/publish-to-a-queue-via-http/",
  description:
    "Publish a JSON array of 1–100 messages with body and content_type=text|json, optionally per-message delay_seconds. Transport failures have potentially unknown outcomes and are never automatically retried; caller deduplication is required for retries.",
  args: { ...args, messages_json: utf8(), delay_seconds: int64() },
  defaults: { delay_seconds: 0 },
  argDocs: {
    ...argDocs,
    messages_json: "JSON document containing outgoing messages, their content types and optional delivery delays.",
    delay_seconds: "Default batch delivery delay, 0–86400 seconds.",
  },
  constraints: { delay_seconds: { ge: 0, le: 86_400 } },
  outputSchema: schema([column("submitted", int64(), "Number of messages accepted by this request.", false)]),
  examples: [
    {
      sql: 'SELECT submitted FROM cloudflare_services.queues.publish(\'queue-id\', \'[{"body":{"event_id":"e1"},"content_type":"json"}]\')',
      description: "Publish one event with an application deduplication ID.",
    },
  ],
  run: async (client, a) => {
    const messages = validateMessages(parseJson(a.messages_json, "messages_json"));
    const response = object(
      await client.request(path(client, a, "batch"), {
        method: "POST",
        retry: "never",
        json: { messages, delay_seconds: Number(a.delay_seconds) },
      }),
    );
    if (response.success !== true) throw new Error("Queue publish did not return a success receipt");
    return { rows: [{ submitted: BigInt(messages.length) }] };
  },
});

function leases(value: unknown, name: string): string[] {
  const ids = array(value, name).map((v) => text(v, name));
  if (ids.length > 100 || new Set(ids).size !== ids.length)
    throw new Error(`${name} must contain at most 100 distinct lease identifiers`);
  return ids;
}

export const acknowledge = storageTable<
  QueueArgs & { ack_lease_ids: unknown; retry_lease_ids: unknown; retry_delay_seconds: bigint }
>({
  service: "queues",
  name: "acknowledge",
  docsUrl: DOC,
  description:
    "Explicitly acknowledge processed leases and/or release failed leases for retry. Returns server counts and warnings so expired or partial acknowledgments remain visible.",
  args: { ...args, ack_lease_ids: list(utf8()), retry_lease_ids: list(utf8()), retry_delay_seconds: int64() },
  defaults: { retry_lease_ids: [], retry_delay_seconds: 0 },
  argDocs: {
    ...argDocs,
    ack_lease_ids:
      "Lease identifiers to acknowledge after durable processing; empty is allowed if retries are supplied.",
    retry_lease_ids: "Lease identifiers to release for another attempt; must not overlap acknowledged leases.",
    retry_delay_seconds: "Delay for released messages, 0–86400 seconds.",
  },
  constraints: { retry_delay_seconds: { ge: 0, le: 86_400 } },
  outputSchema: schema([
    column("acknowledged", int64(), "Server-reported successful acknowledgments."),
    column("retried", int64(), "Server-reported successfully released messages."),
    column("warnings", utf8(), "Lease-specific warnings as JSON; inspect for expired or invalid leases."),
  ]),
  examples: [
    {
      sql: "SELECT acknowledged, warnings FROM cloudflare_services.queues.acknowledge('queue-id', ['lease-receipt'])",
      description: "Acknowledge a durably processed message.",
    },
  ],
  run: async (client, a) => {
    const acks = leases(a.ack_lease_ids, "ack_lease_ids");
    const retries = leases(a.retry_lease_ids, "retry_lease_ids");
    if (!acks.length && !retries.length) throw new Error("Provide at least one acknowledgment or retry lease");
    if (acks.some((id) => retries.includes(id))) throw new Error("A lease cannot be acknowledged and retried together");
    const result = object(
      await client.result(path(client, a, "ack"), {
        method: "POST",
        retry: "never",
        json: {
          acks: acks.map((lease_id) => ({ lease_id })),
          retries: retries.map((lease_id) => ({ lease_id, delay_seconds: Number(a.retry_delay_seconds) })),
        },
      }),
    );
    return {
      rows: [
        {
          acknowledged: nullableBigInt(result.ackCount, "ackCount"),
          retried: nullableBigInt(result.retryCount, "retryCount"),
          warnings: json(result.warnings),
        },
      ],
    };
  },
});

export const extend = storageTable<QueueArgs & { lease_ids: unknown; visibility_timeout_ms: bigint }>({
  service: "queues",
  name: "extend",
  docsUrl: DOC,
  description:
    "Extend outstanding message leases without acknowledging them; inspect returned warnings for unsuccessful extensions.",
  args: { ...args, lease_ids: list(utf8()), visibility_timeout_ms: int64() },
  defaults: { visibility_timeout_ms: 30_000 },
  argDocs: {
    ...argDocs,
    lease_ids: "One through 100 distinct outstanding lease receipts.",
    visibility_timeout_ms: "New visibility timeout in milliseconds, up to 12 hours.",
  },
  constraints: { visibility_timeout_ms: { ge: 1, le: 43_200_000 } },
  outputSchema: schema([
    column("extended", int64(), "Number of leases successfully extended."),
    column("warnings", utf8(), "Lease-specific warnings encoded as JSON."),
  ]),
  examples: [
    {
      sql: "SELECT extended, warnings FROM cloudflare_services.queues.extend('queue-id', ['lease-receipt'], visibility_timeout_ms := 60000)",
      description: "Keep a message leased during longer processing.",
    },
  ],
  run: async (client, a) => {
    const ids = leases(a.lease_ids, "lease_ids");
    if (!ids.length) throw new Error("lease_ids must not be empty");
    const result = object(
      await client.result(path(client, a, "extend"), {
        method: "POST",
        retry: "never",
        json: { extend: ids.map((lease_id) => ({ lease_id })), visibility_timeout_ms: Number(a.visibility_timeout_ms) },
      }),
    );
    return { rows: [{ extended: nullableBigInt(result.extendCount, "extendCount"), warnings: json(result.warnings) }] };
  },
});

export const QUEUES_FUNCTIONS = [pull, publish, acknowledge, extend];
