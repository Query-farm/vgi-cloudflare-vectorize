import { type CloudflareClient, segment } from "../cloudflare.ts";
import { column } from "../meta.ts";
import { bool } from "../types.ts";
import { binary, int64, list, schema, utf8 } from "../vgi.ts";
import {
  array,
  byteLength,
  integer,
  json,
  nextCursor,
  nullableBigInt,
  object,
  parseJson,
  standardBase64,
  storageTable,
  text,
} from "./storage_helpers.ts";

const DOC = "https://developers.cloudflare.com/api/resources/kv/";
interface NamespaceArgs {
  account_id: string;
  namespace_id: string;
}
const args = { namespace_id: utf8() };
const argDocs = { namespace_id: "Existing Workers KV namespace identifier." };
function path(client: CloudflareClient, a: NamespaceArgs, suffix: string): string {
  return `/accounts/${segment(client.accountId(a.account_id))}/storage/kv/namespaces/${segment(text(a.namespace_id, "namespace_id"))}/${suffix}`;
}

export function keyName(value: unknown): string {
  const key = text(value, "KV key");
  if (byteLength(key) > 512 || key === "." || key === "..")
    throw new Error("KV keys must fit 512 UTF-8 bytes and cannot be dot segments");
  return key;
}

export const keys = storageTable<NamespaceArgs & { prefix: string; page_size: bigint }>({
  service: "kv",
  name: "keys",
  docsUrl: DOC,
  description:
    "Stream keys, expiration times and metadata from a KV namespace, with an optional prefix. KV reads are eventually consistent.",
  args: { ...args, prefix: utf8(), page_size: int64() },
  defaults: { prefix: "", page_size: 1000 },
  argDocs: {
    ...argDocs,
    prefix: "Only keys beginning with this prefix; empty means all keys.",
    page_size: "Keys per page, from 1 through 1000.",
  },
  constraints: { page_size: { ge: 1, le: 1000 } },
  outputSchema: schema([
    column("key", utf8(), "Stored key name.", false),
    column("expiration", int64(), "Expiration Unix seconds, or NULL if persistent."),
    column("metadata", utf8(), "User metadata encoded as JSON."),
  ]),
  examples: [
    {
      sql: "SELECT key, expiration FROM cloudflare_services.kv.keys('namespace-id', prefix := 'settings:') ORDER BY key",
      description: "Inspect configuration keys and their expiry.",
    },
  ],
  run: async (client, a, state) => {
    const response = object(
      await client.request(path(client, a, "keys"), {
        query: { prefix: a.prefix || undefined, limit: Number(a.page_size), cursor: state.cursor || undefined },
      }),
    );
    const rows = array(response.result, "keys").map((v) => {
      const row = object(v, "key");
      return {
        key: text(row.name, "key name"),
        expiration: nullableBigInt(row.expiration, "expiration"),
        metadata: json(row.metadata),
      };
    });
    const info = object(response.result_info, "result_info");
    return { rows, more: nextCursor(state, info.cursor) };
  },
});

export const getBytes = storageTable<NamespaceArgs & { key: string }>({
  service: "kv",
  name: "bytes",
  docsUrl: DOC,
  description:
    "Read the exact bytes of one KV value. Empty values remain empty BLOBs; missing keys raise Cloudflare's HTTP error.",
  args: { ...args, key: utf8() },
  argDocs: { ...argDocs, key: "Key to retrieve, up to 512 UTF-8 bytes." },
  outputSchema: schema([
    column("key", utf8(), "Requested key.", false),
    column("value", binary(), "Unmodified stored bytes.", false),
  ]),
  examples: [
    {
      sql: "SELECT key, octet_length(value) AS bytes FROM cloudflare_services.kv.bytes('namespace-id', 'logo')",
      description: "Inspect the size of a binary value.",
    },
  ],
  run: async (client, a) => {
    const key = keyName(a.key);
    const value = await client.request(path(client, a, `values/${segment(key)}`), { response: "bytes" });
    if (!(value instanceof Uint8Array)) throw new Error("Expected binary KV response");
    return { rows: [{ key, value }] };
  },
});

export const getValues = storageTable<NamespaceArgs & { keys: unknown; value_type: string }>({
  service: "kv",
  name: "values",
  docsUrl: DOC,
  description:
    "Retrieve up to 10000 text or JSON values in batches of 100 keys, preserving input order and distinguishing missing keys from JSON null. Empty input returns no rows. Binary values use bytes.",
  args: { ...args, keys: list(utf8()), value_type: utf8() },
  defaults: { value_type: "text" },
  argDocs: {
    ...argDocs,
    keys: "Requested key names in desired output order; duplicates are preserved.",
    value_type: "text returns stored text; json parses and re-encodes the stored JSON.",
  },
  constraints: { value_type: { choices: ["text", "json"] } },
  outputSchema: schema([
    column("key", utf8(), "Requested key.", false),
    column("found", bool(), "Whether the key was present.", false),
    column("value", utf8(), "Stored text, or re-encoded JSON for value_type=json; NULL if missing."),
    column("metadata", utf8(), "User metadata encoded as JSON."),
    column("expiration", int64(), "Expiration in Unix seconds."),
  ]),
  examples: [
    {
      sql: "SELECT key, value FROM cloudflare_services.kv.values('namespace-id', ['site:name', 'site:theme']) WHERE found ORDER BY key",
      description: "Read selected configuration values.",
    },
  ],
  run: async (client, a, state) => {
    const input = array(a.keys, "keys");
    if (input.length > 10_000) throw new Error("keys exceeds 10000 items");
    const selected = input.slice(state.offset, state.offset + 100).map(keyName);
    if (!selected.length) return { rows: [] };
    const result = object(
      await client.result(path(client, a, "bulk/get"), {
        method: "POST",
        retry: "safe",
        json: { keys: selected, type: a.value_type, withMetadata: true },
      }),
    );
    const values = object(result.values, "values");
    const rows = selected.map((key) => {
      if (!Object.hasOwn(values, key) || values[key] === null)
        return { key, found: false, value: null, metadata: null, expiration: null };
      const entry = object(values[key], "value with metadata");
      if (!("value" in entry)) throw new Error("KV response entry is missing value");
      const value = a.value_type === "json" ? JSON.stringify(entry.value) : text(entry.value, "KV text value", true);
      return {
        key,
        found: true,
        value,
        metadata: json(entry.metadata),
        expiration: nullableBigInt(entry.expiration, "expiration"),
      };
    });
    state.offset += selected.length;
    return { rows, more: state.offset < input.length };
  },
});

function expirationOptions(value: Record<string, unknown>): Record<string, number> {
  if (value.expiration !== undefined && value.expiration_ttl !== undefined)
    throw new Error("Specify expiration or expiration_ttl, not both");
  const result: Record<string, number> = {};
  if (value.expiration !== undefined)
    result.expiration = integer(value.expiration, "expiration", 1, Number.MAX_SAFE_INTEGER);
  if (value.expiration_ttl !== undefined)
    result.expiration_ttl = integer(value.expiration_ttl, "expiration_ttl", 60, Number.MAX_SAFE_INTEGER);
  return result;
}

export function validateBulkValues(value: unknown): Record<string, unknown>[] {
  const input = array(value, "entries_json");
  if (!input.length || input.length > 10_000) throw new Error("entries_json requires 1–10000 entries");
  const seen = new Set<string>();
  const entries = input.map((v) => {
    const entry = object(v, "KV entry");
    const key = keyName(entry.key);
    if (seen.has(key)) throw new Error("Duplicate keys within a KV bulk write are not allowed");
    seen.add(key);
    const value = text(entry.value, "value", true);
    if (entry.base64 !== undefined && typeof entry.base64 !== "boolean") throw new Error("base64 must be a boolean");
    const bytes = entry.base64 ? standardBase64(value, "base64 value").length : byteLength(value);
    if (bytes > 25 * 1024 * 1024) throw new Error("KV value exceeds 25 MiB");
    if (entry.metadata !== undefined && byteLength(JSON.stringify(entry.metadata)) > 1024)
      throw new Error("KV metadata exceeds 1024 UTF-8 bytes");
    return {
      key,
      value,
      ...expirationOptions(entry),
      ...(entry.base64 !== undefined ? { base64: entry.base64 } : {}),
      ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
    };
  });
  if (byteLength(JSON.stringify(entries)) > 100_000_000) throw new Error("KV bulk payload exceeds 100 MB");
  return entries;
}

const BULK_SCHEMA = schema([
  column("submitted", int64(), "Number of requested keys.", false),
  column("successful", int64(), "Server-reported successful key count.", false),
  column("unsuccessful_keys", list(utf8()), "Keys that failed; inspect and retry these explicitly.", false),
]);
function bulkReceipt(value: unknown, submitted: number): Record<string, unknown> {
  const result = object(value, "bulk receipt");
  return {
    submitted: BigInt(submitted),
    successful: BigInt(integer(result.successful_key_count, "successful_key_count", 0, submitted)),
    unsuccessful_keys: array(result.unsuccessful_keys, "unsuccessful_keys").map(keyName),
  };
}

export const putValues = storageTable<NamespaceArgs & { entries_json: string }>({
  service: "kv",
  name: "put_values",
  docsUrl: DOC,
  description:
    "Write a JSON array of 1–10000 KV entries containing key and string value, with optional base64, metadata, expiration or expiration_ttl. Returns partial-failure details. No automatic replay and no transaction rollback.",
  args: { ...args, entries_json: utf8() },
  argDocs: {
    ...argDocs,
    entries_json:
      "JSON document containing the values to write, with their key names and optional metadata and expiry.",
  },
  outputSchema: BULK_SCHEMA,
  examples: [
    {
      sql: 'SELECT successful, unsuccessful_keys FROM cloudflare_services.kv.put_values(\'namespace-id\', \'[{"key":"site:theme","value":"dark"}]\')',
      description: "Write a configuration value and inspect failures.",
    },
  ],
  run: async (client, a) => {
    const entries = validateBulkValues(parseJson(a.entries_json, "entries_json"));
    return {
      rows: [
        bulkReceipt(
          await client.result(path(client, a, "bulk"), { method: "PUT", retry: "never", json: entries }),
          entries.length,
        ),
      ],
    };
  },
});

export const deleteValues = storageTable<NamespaceArgs & { keys: unknown }>({
  service: "kv",
  name: "delete_values",
  docsUrl: DOC,
  description:
    "Delete 1–10000 distinct keys, returning successful count and failed keys; no automatic mutation replay.",
  args: { ...args, keys: list(utf8()) },
  argDocs: { ...argDocs, keys: "Distinct stored key names selected for deletion." },
  outputSchema: BULK_SCHEMA,
  examples: [
    {
      sql: "SELECT successful, unsuccessful_keys FROM cloudflare_services.kv.delete_values('namespace-id', ['obsolete-key'])",
      description: "Delete an obsolete key.",
    },
  ],
  run: async (client, a) => {
    const keys = array(a.keys, "keys").map(keyName);
    if (!keys.length || keys.length > 10_000 || new Set(keys).size !== keys.length)
      throw new Error("keys must contain 1–10000 distinct key names");
    return {
      rows: [
        bulkReceipt(
          await client.result(path(client, a, "bulk/delete"), { method: "POST", retry: "never", json: keys }),
          keys.length,
        ),
      ],
    };
  },
});

export const KV_FUNCTIONS = [keys, getBytes, getValues, putValues, deleteValues];
