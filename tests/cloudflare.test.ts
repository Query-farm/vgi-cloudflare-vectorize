import { afterEach, describe, expect, test } from "bun:test";
import { binary, field, float64, int64, list, utf8 } from "@query-farm/vgi";
import {
  accountPath,
  CloudflareApiError,
  CloudflareClient,
  MAX_RESPONSE_BYTES,
  requestTimeoutMs,
  retryAfterSeconds,
  safeInteger,
  segment,
  validateBaseUrl,
} from "../src/cloudflare.ts";
import { sqlType } from "../src/service.ts";
import { bool, int32 } from "../src/types.ts";

const secrets = { cf: { type: "cloudflare_services", api_token: "fixture-sensitive-token", account_id: "account" } };
const oldBase = process.env.CLOUDFLARE_API_BASE;
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  if (oldBase === undefined) delete process.env.CLOUDFLARE_API_BASE;
  else process.env.CLOUDFLARE_API_BASE = oldBase;
});
function mock(handler: (request: Request) => Response | Promise<Response>): void {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  process.env.CLOUDFLARE_API_BASE = `http://127.0.0.1:${server.port}`;
}

describe("Cloudflare transport contract", () => {
  test("credentials belong to the resolved secret and do not fall back to the process", () => {
    expect(() => new CloudflareClient({})).toThrow("exactly one");
    expect(() => new CloudflareClient({ cf: { type: "cloudflare_services", api_token: "" } })).toThrow("nonempty");
    const client = new CloudflareClient(secrets);
    expect(client.accountId()).toBe("account");
    expect(client.accountId("other")).toBe("other");
  });
  test("request deadlines are configurable but stay bounded", () => {
    expect(requestTimeoutMs("60000")).toBe(60000);
    expect(requestTimeoutMs("600000")).toBe(600000);
    for (const value of ["", "Infinity", "-1", "1000.5", "999", "600001"]) {
      expect(() => requestTimeoutMs(value)).toThrow("1000 to 600000");
    }
  });
  test("identifiers cannot change routing and origins cannot receive leaked credentials", () => {
    expect(segment("a/b c")).toBe("a%2Fb%20c");
    expect(accountPath("a", "storage", "kv", "../key")).toBe("/accounts/a/storage/kv/..%2Fkey");
    expect(() => segment("..")).toThrow("dot segments");
    for (const url of [
      "https://example.org",
      "https://api.cloudflare.com.evil.org",
      "http://api.cloudflare.com",
      "https://u:p@api.cloudflare.com",
      "https://api.cloudflare.com/#token",
      "https://example.artifacts.cloudflare.com",
      "https://example.artifacts.cloudflare.net",
    ]) {
      expect(() => validateBaseUrl(url)).toThrow();
    }
    expect(validateBaseUrl("https://api.sql.cloudflarestorage.com").hostname).toBe("api.sql.cloudflarestorage.com");
    expect(() => validateBaseUrl("http://127.0.0.1:1234")).toThrow();
  });
  test("bearer auth, query encoding and Cloudflare envelopes", async () => {
    mock((request) => {
      expect(request.headers.get("Authorization")).toBe("Bearer fixture-sensitive-token");
      expect(new URL(request.url).searchParams.get("prefix")).toBe("a&b");
      return Response.json({ success: true, result: [{ id: 4 }] });
    });
    expect(await new CloudflareClient(secrets).result("/items", { query: { prefix: "a&b" } })).toEqual([{ id: 4 }]);
  });
  test("safe reads honor rate limiting; writes are not replayed", async () => {
    let calls = 0;
    mock(() =>
      ++calls === 1
        ? Response.json({ errors: [] }, { status: 429, headers: { "Retry-After": "0" } })
        : Response.json({ result: 42 }),
    );
    expect(await new CloudflareClient(secrets).result("/query")).toBe(42);
    expect(calls).toBe(2);
    calls = 0;
    mock(() => {
      calls++;
      return Response.json({ errors: [{ code: 42, message: "try again" }] }, { status: 503 });
    });
    await expect(
      new CloudflareClient(secrets).request("/write", { method: "POST", json: { value: 1 } }),
    ).rejects.toThrow("HTTP 503");
    expect(calls).toBe(1);
  });
  test("long Retry-After fails without prematurely issuing another request", async () => {
    let calls = 0;
    mock(() => {
      calls++;
      return Response.json({ errors: [] }, { status: 429, headers: { "Retry-After": "120" } });
    });
    await expect(new CloudflareClient(secrets).request("/read")).rejects.toThrow("retry after 120 seconds");
    expect(calls).toBe(1);
    expect(retryAfterSeconds("Fri, 04 Dec 2026 12:01:00 GMT", Date.parse("2026-12-04T12:00:00Z"))).toBe(60);
  });
  test("raw objects are not interpreted as JSON API envelopes", async () => {
    const content = '{"success":false,"errors":[{"message":"user data"}]}';
    mock(() => new Response(content));
    expect(await new CloudflareClient(secrets).request("/value", { response: "text" })).toBe(content);
    expect(await new CloudflareClient(secrets).request("/value", { response: "bytes" })).toEqual(
      new TextEncoder().encode(content),
    );
    await expect(new CloudflareClient(secrets).request("/api")).rejects.toThrow("user data");
  });
  test("errors redact credentials and redirect responses never forward tokens", async () => {
    mock(() =>
      Response.json({ success: false, errors: [{ code: 1000, message: "fixture-sensitive-token rejected" }] }),
    );
    try {
      await new CloudflareClient(secrets).request("/test");
      throw new Error("unexpected success");
    } catch (error) {
      expect(error).toBeInstanceOf(CloudflareApiError);
      expect(String(error)).toContain("<redacted>");
      expect(String(error)).not.toContain("fixture-sensitive-token");
    }
    mock(() => new Response(null, { status: 302, headers: { Location: "https://example.org" } }));
    await expect(new CloudflareClient(secrets).request("/redirect")).rejects.toThrow("HTTP 302");
  });
  test("oversized and malformed successful responses fail clearly", async () => {
    mock(() => new Response(new Uint8Array(MAX_RESPONSE_BYTES + 1)));
    await expect(new CloudflareClient(secrets).request("/huge")).rejects.toThrow("64 MiB");
    mock(() => new Response("not-json"));
    await expect(new CloudflareClient(secrets).request("/invalid")).rejects.toThrow("invalid JSON");
  });
  test("K2 singular errors retain diagnostics while redacting credentials", async () => {
    mock(() =>
      Response.json(
        { error: { code: "WRONG_LEASE", message: "fixture-sensitive-token lease expired" } },
        { status: 409 },
      ),
    );
    try {
      await new CloudflareClient(secrets).request("/v1/subscriptions/lease", { method: "POST" });
      throw new Error("unexpected success");
    } catch (error) {
      expect(error).toBeInstanceOf(CloudflareApiError);
      expect(String(error)).toContain("WRONG_LEASE");
      expect(String(error)).toContain("<redacted> lease expired");
      expect(String(error)).not.toContain("fixture-sensitive-token");
    }
  });
  test("empty success is distinct from missing result envelope", async () => {
    mock(() => new Response(null, { status: 204 }));
    expect(await new CloudflareClient(secrets).request("/delete", { method: "DELETE" })).toBeNull();
    mock(() => Response.json({ success: true }));
    await expect(new CloudflareClient(secrets).result("/missing")).rejects.toThrow("missing its result");
  });
  test("metadata describes actual SQL types and integer conversion is lossless", () => {
    expect([utf8(), int64(), int32(), float64(), bool(), binary(), list(field("item", utf8()))].map(sqlType)).toEqual([
      "VARCHAR",
      "BIGINT",
      "INTEGER",
      "DOUBLE",
      "BOOLEAN",
      "BLOB",
      "VARCHAR[]",
    ]);
    expect(safeInteger(42n, "limit")).toBe(42);
    expect(() => safeInteger(9007199254740993n, "limit")).toThrow("safe integer");
  });
});
