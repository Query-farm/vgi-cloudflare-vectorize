import { segment } from "../cloudflare.ts";
import { column } from "../meta.ts";
import { binary, int64, schema, utf8 } from "../vgi.ts";
import {
  array,
  byteLength,
  integer,
  json,
  nullableBigInt,
  object,
  optionalText,
  parseJson,
  standardBase64,
  storageTable,
  text,
} from "./storage_helpers.ts";

const DOC = "https://developers.cloudflare.com/k2/features/consume/";
interface StreamArgs {
  account_id: string;
  stream_id: string;
}
interface ConsumerArgs extends StreamArgs {
  subscription_id: string;
  worker_id: string;
}
const streamArgs = { stream_id: utf8() };
const streamDocs = { stream_id: "32-character lowercase hexadecimal K2 stream identifier." };
const consumerArgs = { ...streamArgs, subscription_id: utf8(), worker_id: utf8() };
const consumerDocs = {
  ...streamDocs,
  subscription_id: "Existing K2 subscription ID.",
  worker_id: "Stable user-supplied consumer identity. Assign distinct identities to concurrent consumers.",
};

export function k2Origin(streamId: string): string {
  if (!/^[a-f0-9]{32}$/.test(streamId))
    throw new Error("stream_id must contain exactly 32 lowercase hexadecimal characters");
  return `https://${streamId}.k2.cloudflarestorage.com`;
}
function workerId(value: unknown): string {
  const id = text(value, "worker_id");
  if (id.length > 256) throw new Error("worker_id cannot exceed 256 characters");
  return id;
}
function subscriptionPath(id: string): string {
  return `/subscriptions/${segment(text(id, "subscription_id"))}`;
}

export function validateRecords(value: unknown): Record<string, unknown>[] {
  const records = array(value, "records_json");
  if (!records.length) throw new Error("records_json must contain at least one record");
  const normalized = records.map((v) => {
    const record = object(v, "K2 record");
    if (Object.keys(record).some((key) => !["content", "headers"].includes(key)))
      throw new Error("K2 records only support content and headers fields");
    const content = text(record.content, "record content", true);
    const decoded = standardBase64(content, "record content");
    let headerBytes = 0;
    let headers: Record<string, string> | undefined;
    if (record.headers !== undefined) {
      const input = object(record.headers, "record headers");
      if (Object.keys(input).length > 32) throw new Error("K2 permits at most 32 headers per record");
      headers = Object.create(null) as Record<string, string>;
      for (const [key, value] of Object.entries(input)) {
        const name = text(key, "header name");
        const item = text(value, "header value", true);
        const nameBytes = byteLength(name);
        const valueBytes = byteLength(item);
        if (nameBytes > 256 || valueBytes > 8192) throw new Error("K2 header name/value exceeds its UTF-8 byte limit");
        headerBytes += nameBytes + valueBytes;
        headers[name] = item;
      }
      if (headerBytes > 65_536) throw new Error("K2 headers exceed 64 KiB per record");
    }
    if (decoded.length + headerBytes > 1_000_000) throw new Error("K2 decoded record and headers exceed 1000000 bytes");
    return { content, ...(headers ? { headers } : {}) };
  });
  if (byteLength(JSON.stringify({ records: normalized })) > 4_999_000)
    throw new Error("K2 produce request exceeds the 5 MB limit including reserved metadata space");
  return normalized;
}

export const produce = storageTable<StreamArgs & { records_json: string }>({
  service: "k2",
  name: "produce",
  docsUrl: "https://developers.cloudflare.com/k2/features/produce/",
  description:
    "Atomically append one bounded batch of binary records to K2. Supply standard padded base64 content. No automatic retries: an unknown outcome may have stored the batch.",
  args: { ...streamArgs, records_json: utf8() },
  argDocs: {
    ...streamDocs,
    records_json:
      "JSON array of records with base64 content and optional string headers; total encoded request must fit 5 MB.",
  },
  outputSchema: schema([column("submitted", int64(), "Number of records in the accepted atomic batch.", false)]),
  examples: [
    {
      sql: 'SELECT submitted FROM cloudflare_services.k2.produce(\'0123456789abcdef0123456789abcdef\', \'[{"content":"aGVsbG8=","headers":{"event-id":"e1"}}]\')',
      description: "Append a binary record carrying an application deduplication ID.",
    },
  ],
  run: async (client, a) => {
    const records = validateRecords(parseJson(a.records_json, "records_json"));
    const result = object(
      await client.request("/produce", {
        baseUrl: k2Origin(a.stream_id),
        method: "POST",
        retry: "never",
        json: { records },
      }),
    );
    if (result.success !== true) throw new Error("K2 produce did not return a success receipt");
    return { rows: [{ submitted: BigInt(records.length) }] };
  },
});

export function consumeRows(value: unknown, id: string): Record<string, unknown>[] {
  const result = object(value, "consume result");
  const records = array(result.records, "records");
  if (!records.length) {
    if (result.batch_id !== null || result.leased_until_ms !== null)
      throw new Error("Empty K2 batch unexpectedly has a live lease");
    return [];
  }
  const batchId = text(result.batch_id, "batch_id");
  const expires = BigInt(integer(result.leased_until_ms, "leased_until_ms", 0, Number.MAX_SAFE_INTEGER));
  return records.map((v, ordinal) => {
    const record = object(v, "record");
    return {
      batch_id: batchId,
      worker_id: id,
      leased_until_ms: expires,
      record_index: BigInt(ordinal),
      timestamp_ms: nullableBigInt(record.timestamp_ms, "timestamp_ms"),
      content: standardBase64(record.content, "record content"),
      headers: json(record.headers),
    };
  });
}

export const consume = storageTable<ConsumerArgs & { max_records: bigint }>({
  service: "k2",
  name: "consume",
  docsUrl: DOC,
  description:
    "Lease one K2 record batch, retaining batch ID and binary content. The user-supplied worker_id must have 1–256 characters. Reusing worker_id returns its outstanding batch. Never acknowledges automatically; ack only after the whole batch is durably processed.",
  args: { ...consumerArgs, max_records: int64() },
  defaults: { max_records: 100 },
  argDocs: {
    ...consumerDocs,
    max_records: "Maximum records in the batch, 1–10000. Short batches do not imply end of stream.",
  },
  constraints: { max_records: { ge: 1, le: 10_000 } },
  outputSchema: schema([
    column("batch_id", utf8(), "Leased batch receipt; acknowledgment applies to all its records.", false),
    column("worker_id", utf8(), "Consumer identity holding the lease.", false),
    column("leased_until_ms", int64(), "Lease expiration in Unix milliseconds.", false),
    column("record_index", int64(), "Zero-based ordinal within this delivery, not a permanent record ID.", false),
    column("timestamp_ms", int64(), "Server receipt timestamp in Unix milliseconds."),
    column("content", binary(), "Decoded record payload.", false),
    column("headers", utf8(), "String headers encoded as JSON, or NULL if absent."),
  ]),
  examples: [
    {
      sql: "SELECT batch_id, record_index, content FROM cloudflare_services.k2.consume('0123456789abcdef0123456789abcdef', 'subscription-id', 'sql-consumer-1') ORDER BY record_index",
      description: "Lease a complete event batch without advancing its subscription.",
    },
  ],
  run: async (client, a) => {
    const id = workerId(a.worker_id);
    const result = await client.result(`${subscriptionPath(a.subscription_id)}/consume`, {
      baseUrl: k2Origin(a.stream_id),
      method: "POST",
      retry: "safe",
      json: { worker_id: id, max_records: Number(a.max_records) },
    });
    return { rows: consumeRows(result, id) };
  },
});

function leaseOperation(name: "ack" | "nack" | "extend") {
  return storageTable<ConsumerArgs & { batch_id: string }>({
    service: "k2",
    name,
    docsUrl: DOC,
    description:
      name === "ack"
        ? "Explicitly acknowledge an entire durably processed K2 batch. Repeated or unknown acknowledgments succeed; a stale acknowledgment does not prove processing was committed."
        : name === "nack"
          ? "Release an entire K2 batch for redelivery. Every record will be delivered again; no per-record acknowledgment is possible."
          : "Extend a K2 lease for five minutes. A lost lease raises HTTP 409; stop processing and obtain a new batch.",
    args: { ...consumerArgs, batch_id: utf8() },
    argDocs: {
      ...consumerDocs,
      batch_id: "Lease batch ID returned by consume; this operation affects the entire batch.",
    },
    outputSchema: schema([
      column("batch_id", utf8(), "Requested batch receipt.", false),
      column("action", utf8(), "Completed API action; not an exactly-once processing guarantee.", false),
      column("leased_until_ms", int64(), "New expiration for extend; NULL for ack and nack."),
    ]),
    examples: [
      {
        sql: `SELECT batch_id, action FROM cloudflare_services.k2.${name}('0123456789abcdef0123456789abcdef', 'subscription-id', 'sql-consumer-1', 'batch-receipt')`,
        description: `${name} an existing batch lease explicitly.`,
      },
    ],
    run: async (client, a) => {
      const batchId = text(a.batch_id, "batch_id");
      const result = object(
        await client.result(`${subscriptionPath(a.subscription_id)}/batches/${segment(batchId)}/${name}`, {
          baseUrl: k2Origin(a.stream_id),
          method: "POST",
          retry: name === "ack" ? "safe" : "never",
          json: { worker_id: workerId(a.worker_id) },
        }),
      );
      return {
        rows: [
          {
            batch_id: batchId,
            action: name,
            leased_until_ms: nullableBigInt(result.leased_until_ms, "leased_until_ms"),
          },
        ],
      };
    },
  });
}

export const subscriptions = storageTable<StreamArgs & { name_filter: string }>({
  service: "k2",
  name: "subscriptions",
  docsUrl: DOC,
  description:
    "List the stream's independent consumer subscriptions, optionally selecting an exact name. An empty filter returns all subscriptions, bounded to 100 by the service.",
  args: { ...streamArgs, name_filter: utf8() },
  defaults: { name_filter: "" },
  argDocs: { ...streamDocs, name_filter: "Exact user-supplied subscription name used to filter the response." },
  outputSchema: schema([
    column("id", utf8(), "Subscription ID.", false),
    column("name", utf8(), "Subscription name.", false),
    column("start_at", utf8(), "Initial position: earliest or latest."),
    column("created_at", utf8(), "ISO-8601 creation time."),
    column("modified_at", utf8(), "ISO-8601 modification time."),
  ]),
  examples: [
    {
      sql: "SELECT id, name FROM cloudflare_services.k2.subscriptions('0123456789abcdef0123456789abcdef') ORDER BY name",
      description: "Find independent stream consumers.",
    },
  ],
  run: async (client, a) => ({
    rows: array(
      await client.result("/subscriptions", {
        baseUrl: k2Origin(a.stream_id),
        query: { name: a.name_filter || undefined },
      }),
      "subscriptions",
    ).map((v) => {
      const row = object(v, "subscription");
      return {
        id: text(row.id, "subscription id"),
        name: text(row.name, "subscription name"),
        start_at: optionalText(object(row.start_at).type, "start_at type"),
        created_at: optionalText(row.created_at, "created_at"),
        modified_at: optionalText(row.modified_at, "modified_at"),
      };
    }),
  }),
});

export const createSubscription = storageTable<StreamArgs & { subscription_name: string; start_at: string }>({
  service: "k2",
  name: "create_subscription",
  docsUrl: DOC,
  description:
    "Create an independent consumer position, or return the existing ID when its name and immutable settings match. Different settings for an existing name fail.",
  args: { ...streamArgs, subscription_name: utf8(), start_at: utf8() },
  defaults: { start_at: "earliest" },
  argDocs: {
    ...streamDocs,
    subscription_name: "Unique subscription name, 1–128 letters, digits, underscores or hyphens.",
    start_at: "earliest replays retained records; latest starts after existing records.",
  },
  constraints: {
    subscription_name: { pattern: "^[A-Za-z0-9_-]{1,128}$" },
    start_at: { choices: ["earliest", "latest"] },
  },
  outputSchema: schema([column("id", utf8(), "Created or existing subscription ID.", false)]),
  examples: [
    {
      sql: "SELECT id FROM cloudflare_services.k2.create_subscription('0123456789abcdef0123456789abcdef', 'sql-archive', start_at := 'earliest')",
      description: "Create an archive consumer starting from retained history.",
    },
  ],
  run: async (client, a) => {
    const result = object(
      await client.result("/subscriptions", {
        baseUrl: k2Origin(a.stream_id),
        method: "POST",
        retry: "safe",
        json: { name: a.subscription_name, start_at: { type: a.start_at } },
      }),
    );
    return { rows: [{ id: text(result.id, "subscription id") }] };
  },
});

export const K2_FUNCTIONS = [
  produce,
  consume,
  leaseOperation("ack"),
  leaseOperation("nack"),
  leaseOperation("extend"),
  subscriptions,
  createSubscription,
];
