/** Shared, bounded Cloudflare transport. Credentials never enter resumable state. */
import { AsyncLocalStorage } from "node:async_hooks";
import { field, type SecretTypeDescriptor, schema, secretsOfType, utf8 } from "./vgi.ts";

export type CloudflareFetch = (input: URL, init: RequestInit) => Promise<Response>;
export interface CloudflareRuntime {
  fetch?: CloudflareFetch;
  requestTimeoutMs?: number;
}
interface Admission {
  activeRequests: number;
  waiting: Array<{ admit: () => void }>;
}
interface RequestRuntime extends CloudflareRuntime {
  admission: Admission;
}
const runtimeScope = new AsyncLocalStorage<RequestRuntime>();

/** Scope deployment transport/configuration to a request, never a mutable global. */
export function withCloudflareRuntime<T>(runtime: CloudflareRuntime, callback: () => T): T {
  // workerd may discard every continuation of a disconnected request, including
  // finally/release callbacks. Its admission slots must die with that request.
  // A fresh scope also matters when several requests reuse one options object.
  return runtimeScope.run({ ...runtime, admission: { activeRequests: 0, waiting: [] } }, callback);
}

function localEnvironment(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export type Secrets = Record<string, Record<string, unknown>>;
export const SECRET_TYPE = "cloudflare_services";
export const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export const API_SECRET_TYPE: SecretTypeDescriptor = {
  name: SECRET_TYPE,
  description: "Cloudflare API token and default account for service operations.",
  schema: schema(
    [
      field(
        "api_token",
        utf8(),
        false,
        new Map([
          ["redact", "true"],
          ["vgi_doc", "API bearer token with the selected service permissions."],
        ]),
      ),
      field("account_id", utf8(), true, new Map([["vgi_doc", "Default Cloudflare account identifier."]])),
    ],
    new Map([["vgi_doc_url", "https://developers.cloudflare.com/fundamentals/api/get-started/create-token/"]]),
  ),
};

/** Bounded process setting; remote SQL arguments cannot alter request deadlines. */
export function requestTimeoutMs(value = localEnvironment("CLOUDFLARE_REQUEST_TIMEOUT_MS")): number {
  if (value === undefined) return 60_000;
  const timeout = Number(value);
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 600_000) {
    throw new Error("CLOUDFLARE_REQUEST_TIMEOUT_MS must be an integer from 1000 to 600000.");
  }
  return timeout;
}

export interface RequestOptions {
  method?: string;
  json?: unknown;
  body?: RequestInit["body"];
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  baseUrl?: string;
  /** Only select safe when the documented operation can be repeated. */
  retry?: "safe" | "never";
  response?: "json" | "text" | "bytes";
}

export class CloudflareApiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly retryAfterSeconds?: number,
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = "CloudflareApiError";
  }
}

/** Encode one opaque path identifier without allowing URL dot-segment traversal. */
export function segment(value: string): string {
  if (typeof value !== "string" || !value || value.length > 8192 || value === "." || value === "..") {
    throw new Error("Path identifiers must be nonempty strings, not dot segments, at most 8192 characters.");
  }
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function accountPath(accountId: string, ...parts: string[]): string {
  return `/accounts/${segment(accountId)}${parts.map((part) => `/${segment(part)}`).join("")}`;
}

export function asObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an API JSON object.");
  return value as Record<string, unknown>;
}

export function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Expected an API JSON array.");
  return value;
}

export function jsonString(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? item.toString() : item)) ?? "null";
}

export function safeInteger(value: unknown, label: string): number {
  const number = typeof value === "bigint" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number)) throw new Error(`${label} must be a safe integer.`);
  return number;
}

function isLoopback(url: URL): boolean {
  return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

/** Service origins are fixed: request arguments cannot redirect a bearer credential. */
export function validateBaseUrl(value: string, allowLoopback = false): URL {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash)
    throw new Error("API base URL cannot contain credentials, query, or fragment.");
  const official =
    url.hostname === "api.cloudflare.com" ||
    url.hostname === "api.sql.cloudflarestorage.com" ||
    /^[a-f0-9]{32}\.k2\.cloudflarestorage\.com$/i.test(url.hostname) ||
    /^[a-z0-9-]+\.ingest\.cloudflare\.com$/i.test(url.hostname);
  if (
    !(url.protocol === "https:" && official && (!url.port || url.port === "443")) &&
    !(allowLoopback && isLoopback(url) && ["http:", "https:"].includes(url.protocol))
  ) {
    throw new Error(
      "API requests require an approved Cloudflare HTTPS origin (or the explicit loopback test override).",
    );
  }
  return url;
}

/** Parse both HTTP Retry-After forms. A long requested delay is surfaced, not shortened. */
export function retryAfterSeconds(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) return Math.max(0, Number(value));
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, (timestamp - now) / 1000) : undefined;
}

// Bun/Node keep a process-wide bound; Workers share only within one HTTP request.
const processAdmission: Admission = { activeRequests: 0, waiting: [] };
async function acquire(signal: AbortSignal, admission: Admission): Promise<() => void> {
  const { waiting } = admission;
  signal.throwIfAborted();
  if (admission.activeRequests >= 8) {
    if (waiting.length >= 4096) throw new Error("Cloudflare request queue is full; reduce query concurrency.");
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        admit: () => {
          signal.removeEventListener("abort", expire);
          resolve();
        },
      };
      const expire = () => {
        const index = waiting.indexOf(waiter);
        if (index >= 0) waiting.splice(index, 1);
        signal.removeEventListener("abort", expire);
        reject(new Error("Cloudflare request deadline expired while waiting for an HTTP slot"));
      };
      waiting.push(waiter);
      signal.addEventListener("abort", expire, { once: true });
      if (signal.aborted) expire();
    });
  } else admission.activeRequests++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = waiting.shift();
    if (next) next.admit();
    else admission.activeRequests--;
  };
}

async function readBounded(response: Response): Promise<Uint8Array> {
  const length = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new Error("Cloudflare response exceeds the 64 MiB limit; request a smaller batch.");
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("Cloudflare response exceeds the 64 MiB limit; request a smaller batch.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** Per-request credentials, finite retries and deadlines, and no automatic mutation replay. */
export class CloudflareClient {
  readonly #token: string;
  readonly #account: string | undefined;
  readonly #runtime = runtimeScope.getStore();

  constructor(secrets: Secrets) {
    const candidates = [...secretsOfType(secrets, SECRET_TYPE)];
    if (candidates.length !== 1)
      throw new Error(`This operation requires a secret: resolve exactly one ${SECRET_TYPE} DuckDB secret.`);
    const secret = candidates[0];
    if (!secret || typeof secret.api_token !== "string" || !secret.api_token.trim()) {
      throw new Error(`Create a ${SECRET_TYPE} secret with a nonempty api_token.`);
    }
    this.#token = secret.api_token;
    this.#account = typeof secret.account_id === "string" ? secret.account_id : undefined;
  }

  accountId(override?: string): string {
    const value = override || this.#account;
    if (!value) throw new Error("Provide account_id in the Cloudflare secret or operation argument.");
    segment(value);
    return value;
  }

  #sanitize(message: string): string {
    return message
      .replaceAll(this.#token, "<redacted>")
      .split("")
      .map((character) => (character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? " " : character))
      .join("")
      .slice(0, 1000);
  }

  async request(path: string, options: RequestOptions = {}): Promise<unknown> {
    const override = this.#runtime ? undefined : localEnvironment("CLOUDFLARE_API_BASE");
    const root = validateBaseUrl(override || options.baseUrl || DEFAULT_API_BASE, Boolean(override));
    if (
      !path.startsWith("/") ||
      path.startsWith("//") ||
      path.includes("#") ||
      path.includes("?") ||
      path.includes("\\")
    ) {
      throw new Error("API path must be relative to its service origin; pass query parameters separately.");
    }
    if (path.split("/").some((part) => [".", ".."].includes(decodeURIComponent(part))))
      throw new Error("API path cannot traverse directories.");
    const url = new URL(`${root.href.replace(/\/+$/, "")}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {}))
      if (value !== undefined) url.searchParams.set(key, String(value));
    const method = (options.method ?? "GET").toUpperCase();
    const safe = options.retry === "safe" || (options.retry !== "never" && ["GET", "HEAD"].includes(method));
    if (options.json !== undefined && options.body !== undefined) throw new Error("Specify json or body, not both.");
    const headers = new Headers(options.headers);
    for (const forbidden of ["authorization", "host", "cookie", "proxy-authorization"]) {
      if (headers.has(forbidden)) throw new Error(`The ${forbidden} header is managed by the Cloudflare client.`);
    }
    headers.set("Authorization", `Bearer ${this.#token}`);
    headers.set("User-Agent", "vgi-cloudflare-services/0.1.0");
    if (!headers.has("Accept")) headers.set("Accept", options.response === "bytes" ? "*/*" : "application/json");
    if (options.json !== undefined) headers.set("Content-Type", "application/json");
    const body = options.json === undefined ? options.body : jsonString(options.json);
    const attempts = safe ? 3 : 1;
    const timeout = this.#runtime ? (this.#runtime.requestTimeoutMs ?? 60_000) : requestTimeoutMs();
    for (let attempt = 0; attempt < attempts; attempt++) {
      const signal = AbortSignal.timeout(timeout);
      let release: () => void;
      try {
        release = await acquire(signal, this.#runtime?.admission ?? processAdmission);
      } catch (error) {
        throw new CloudflareApiError(
          `${this.#sanitize(error instanceof Error ? error.message : "Cloudflare request admission failed")}. No request was sent.`,
        );
      }
      let response: Response;
      let bytes: Uint8Array;
      try {
        response = await (this.#runtime?.fetch ?? fetch)(url, {
          method,
          headers,
          body,
          redirect: "manual",
          signal,
        });
        bytes = await readBounded(response);
      } catch (error) {
        if (safe && attempt + 1 < attempts && !(error instanceof Error && error.message.includes("64 MiB"))) {
          release();
          await delay(250 * 2 ** attempt + Math.random() * 100);
          continue;
        }
        release();
        throw new CloudflareApiError(
          `${method} Cloudflare request failed: ${this.#sanitize(error instanceof Error ? error.message : "transport error")}.${safe ? "" : " The operation may have completed; automatic retry is disabled."}`,
        );
      }
      release();
      // Object values and files are arbitrary bytes, even when they happen to
      // look like an API error envelope. Only HTTP status governs raw success.
      if (response.ok && options.response === "bytes") return bytes;
      if (response.ok && options.response === "text") return new TextDecoder().decode(bytes);
      const text = new TextDecoder().decode(bytes);
      let data: unknown;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = undefined;
      }
      const object =
        data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
      const failed = !response.ok || object?.success === false;
      if (failed) {
        const retryAfter = retryAfterSeconds(response.headers.get("Retry-After"));
        const retryable = response.status === 429 || [500, 502, 503, 504].includes(response.status);
        if (safe && retryable && attempt + 1 < attempts && (retryAfter === undefined || retryAfter <= 10)) {
          await delay(retryAfter === undefined ? 250 * 2 ** attempt + Math.random() * 100 : retryAfter * 1000);
          continue;
        }
        const errorItems = Array.isArray(object?.errors)
          ? object.errors
          : object?.error && typeof object.error === "object" && !Array.isArray(object.error)
            ? [object.error]
            : undefined;
        const errors = errorItems
          ? errorItems
              .map((item: unknown) => {
                if (!item || typeof item !== "object") return "upstream error";
                const entry = item as Record<string, unknown>;
                return `${typeof entry.code === "number" || typeof entry.code === "string" ? entry.code : "error"}: ${typeof entry.message === "string" ? entry.message : "request rejected"}`;
              })
              .join("; ")
          : "request rejected";
        throw new CloudflareApiError(
          `${method} Cloudflare HTTP ${response.status}: ${this.#sanitize(errors)}${retryAfter === undefined ? "" : ` (retry after ${Math.ceil(retryAfter)} seconds)`}`,
          response.status,
          retryAfter,
          response.headers.get("cf-ray") ?? undefined,
        );
      }
      if (options.response === "bytes") return bytes;
      if (options.response === "text") return text;
      if (data === undefined)
        throw new CloudflareApiError(`Cloudflare HTTP ${response.status} returned invalid JSON.`, response.status);
      return data;
    }
    throw new Error("Cloudflare request exhausted its retry budget.");
  }

  async result(path: string, options: RequestOptions = {}): Promise<unknown> {
    const envelope = asObject(await this.request(path, options));
    if (!("result" in envelope)) throw new CloudflareApiError("Cloudflare response is missing its result envelope.");
    return envelope.result;
  }
}
