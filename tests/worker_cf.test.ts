import { expect, test } from "bun:test";
import { FunctionStability as NativeStability, VgiClient } from "@query-farm/vgi";
import { httpConnect } from "@query-farm/vgi-rpc";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { CloudflareClient, withCloudflareRuntime } from "../src/cloudflare.ts";
import { FunctionStability } from "../src/vgi.ts";
import { type CloudflareWorkerEnv, createCloudflareWorker, workersSigningKey } from "../src/worker-cf.ts";

const bearer = "test-only-worker-bearer-32-bytes-long";
const baseEnv: CloudflareWorkerEnv = {
  CLOUDFLARE_SERVICE: "kv",
  VGI_SIGNING_KEY: "12".repeat(32),
  VGI_BEARER_TOKEN: bearer,
};
const request = (path: string, token?: string, method = "GET") =>
  new Request(`https://worker.example${path}`, {
    method,
    headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
  });

test("Workers requires a fixed service, stable key, and explicit authentication", async () => {
  const worker = createCloudflareWorker();
  expect(workersSigningKey(baseEnv.VGI_SIGNING_KEY)).toEqual(new Uint8Array(32).fill(0x12));
  for (const key of [undefined, "", "00", "z".repeat(64)]) expect(() => workersSigningKey(key)).toThrow("stable");
  await expect(worker.fetch(request("/health"), { ...baseEnv, CLOUDFLARE_SERVICE: "combined" })).rejects.toThrow(
    "fixed service",
  );
  await expect(worker.fetch(request("/health"), { ...baseEnv, VGI_BEARER_TOKEN: undefined })).rejects.toThrow(
    "authentication",
  );
  expect(FunctionStability.VOLATILE).toBe(NativeStability.VOLATILE);
});

test("static bearer gate protects metadata, health bodies, and unknown routes", async () => {
  const worker = createCloudflareWorker();
  expect((await worker.fetch(request("/health", undefined, "HEAD"), baseEnv)).status).toBe(200);
  for (const path of ["/", "/health", "/vgi-client.js", "/unknown", "/__describe__"])
    for (const token of [undefined, "wrong-token"]) {
      const response = await worker.fetch(request(path, token), baseEnv);
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe('Bearer error="invalid_token"');
    }
  expect((await worker.fetch(request("/health", bearer), baseEnv)).status).toBe(200);
});

test("fixed catalog and sealed attachment survive handler recreation with the same signing key", async () => {
  let worker = createCloudflareWorker();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => worker.fetch(req, baseEnv) });
  const client = new VgiClient(httpConnect(server.url.origin, { authorization: `Bearer ${bearer}` }));
  try {
    const attach = await client.catalogAttach("cloudflare_services");
    const first = await client.loadCatalog(attach);
    expect(first.schemas.map((entry) => entry.schema.path)).toEqual([["kv"]]);
    worker = createCloudflareWorker();
    const second = await client.loadCatalog(attach);
    expect(second.schemas.map((entry) => entry.schema.path)).toEqual([["kv"]]);
    expect(second.fallback_error).toBeNull();
  } finally {
    client.close();
    server.stop(true);
  }
});

test("overlapping requests keep injected transports, credentials, and official routing isolated", async () => {
  const saved = process.env.CLOUDFLARE_API_BASE;
  process.env.CLOUDFLARE_API_BASE = "http://127.0.0.1:1";
  const seen: string[] = [];
  let arrived = 0;
  let release: (() => void) | undefined;
  const both = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const clients = [0, 1].map((index) =>
      withCloudflareRuntime(
        {
          fetch: async (url, init) => {
            expect(url.origin).toBe("https://api.cloudflare.com");
            const token = new Headers(init.headers).get("Authorization");
            expect(token).toBe(`Bearer tenant-${index}`);
            seen.push(`${index}:${token}`);
            if (++arrived === 2) release?.();
            await both;
            return Response.json({ result: index });
          },
        },
        () => new CloudflareClient({ caller: { type: "cloudflare_services", api_token: `tenant-${index}` } }),
      ),
    );
    expect(await Promise.all(clients.map((client) => client.result("/fixture")))).toEqual([0, 1]);
    expect(seen).toHaveLength(2);
  } finally {
    if (saved === undefined) delete process.env.CLOUDFLARE_API_BASE;
    else process.env.CLOUDFLARE_API_BASE = saved;
  }
});

test("Workers transport retries safe reads with web timers but never replays paid inference", async () => {
  const calls: string[] = [];
  const client = withCloudflareRuntime(
    {
      fetch: async (_url, init) => {
        const method = init.method ?? "GET";
        calls.push(method);
        if (method === "GET" && calls.filter((call) => call === "GET").length === 2)
          return Response.json({ result: "read" });
        return Response.json({ errors: [] }, { status: 503, headers: { "Retry-After": "0" } });
      },
    },
    () => new CloudflareClient({ caller: { type: "cloudflare_services", api_token: "test-token" } }),
  );
  expect(await client.result("/fixture")).toBe("read");
  await expect(client.request("/fixture", { method: "POST", json: { inference: true } })).rejects.toThrow("503");
  expect(calls).toEqual(["GET", "GET", "POST"]);
});

test("Orchard Pass mode validates signatures and refuses a parallel static credential", async () => {
  const keys = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "fixture" };
  const jwks = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ keys: [jwk] }) });
  const worker = createCloudflareWorker();
  const env: CloudflareWorkerEnv = {
    ...baseEnv,
    VGI_BEARER_TOKEN: undefined,
    VGI_ORCHARD_HOSTED: "1",
    VGI_JWT_ISSUER: "https://front-desk.example",
    VGI_JWT_AUDIENCE: "https://worker.example",
    VGI_JWT_JWKS_URI: `${jwks.url.origin}/jwks`,
  };
  async function token(audience = env.VGI_JWT_AUDIENCE as string, typ = "at+jwt") {
    return new SignJWT({})
      .setProtectedHeader({ alg: "ES256", kid: "fixture", typ })
      .setIssuer(env.VGI_JWT_ISSUER as string)
      .setAudience(audience)
      .setSubject("fixture-tenant")
      .setIssuedAt()
      .setExpirationTime("2m")
      .sign(keys.privateKey);
  }
  try {
    expect((await worker.fetch(request("/health", undefined, "HEAD"), env)).status).toBe(200);
    expect((await worker.fetch(request("/health"), env)).status).toBe(401);
    expect((await worker.fetch(request("/health", await token()), env)).status).toBe(200);
    expect((await worker.fetch(request("/health", await token("wrong-audience")), env)).status).toBe(401);
    expect((await worker.fetch(request("/health", await token(undefined, "JWT")), env)).status).toBe(401);
    await expect(worker.fetch(request("/health"), { ...env, VGI_BEARER_TOKEN: bearer })).rejects.toThrow("combined");
  } finally {
    jwks.stop(true);
  }
});
