/** Cloudflare Workers fetch entrypoint; one fixed service per deployment. */

import {
  AuthContext,
  checkHostedSigningKey,
  createVgiFetch,
  FunctionRegistry,
  orchardHostedFromEnv,
  ReadOnlyCatalogInterface,
} from "@query-farm/vgi/worker-cf";
import { bearerAuthenticateStatic } from "@query-farm/vgi-rpc";
import { createCatalog, SERVICE_NAMES } from "./catalog.ts";
import { type CloudflareFetch, requestTimeoutMs, withCloudflareRuntime } from "./cloudflare.ts";
import { SOURCE_URL, VERSION } from "./meta.ts";

export interface CloudflareWorkerEnv {
  CLOUDFLARE_SERVICE: string;
  VGI_SIGNING_KEY: string;
  CLOUDFLARE_REQUEST_TIMEOUT_MS?: string;
  VGI_ORCHARD_HOSTED?: string;
  VGI_JWT_ISSUER?: string;
  VGI_JWT_AUDIENCE?: string;
  VGI_JWT_JWKS_URI?: string;
  VGI_JWT_ALGORITHMS?: string;
  VGI_SIGNING_KEY_MINTED?: string;
  /** Self-hosted bearer mode only; Orchard deployments accept Passes exclusively. */
  VGI_BEARER_TOKEN?: string;
}

export interface CloudflareWorkerOptions<Env extends CloudflareWorkerEnv> {
  /** Transport injection for an external adapter; production uses native fetch. */
  upstreamFetch?: (env: Env, input: URL, init: RequestInit) => Promise<Response>;
}

/** Match the existing Bun server's configured 32-byte, hex-encoded state key. */
export function workersSigningKey(value: string | undefined): Uint8Array {
  if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error("VGI_SIGNING_KEY must be a stable 64-character hexadecimal secret shared by every replica.");
  }
  return Uint8Array.from({ length: 32 }, (_, index) => Number.parseInt(value.slice(index * 2, index * 2 + 2), 16));
}

function stringEnvironment(env: CloudflareWorkerEnv): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

/** Build an authenticated handler without starting a Bun server or reading process credentials. */
function serviceHandler(env: CloudflareWorkerEnv): (request: Request) => Promise<Response> {
  if (!SERVICE_NAMES.includes(env.CLOUDFLARE_SERVICE)) {
    throw new Error(`CLOUDFLARE_SERVICE must select one fixed service: ${SERVICE_NAMES.join(", ")}.`);
  }
  const signingKey = workersSigningKey(env.VGI_SIGNING_KEY);
  const strings = stringEnvironment(env);
  const orchardHosted = orchardHostedFromEnv(strings);
  if (orchardHosted) {
    checkHostedSigningKey(strings, signingKey);
    if (env.VGI_BEARER_TOKEN !== undefined) {
      throw new Error("VGI_BEARER_TOKEN cannot be combined with Orchard Pass authentication.");
    }
  } else if (!env.VGI_BEARER_TOKEN || new TextEncoder().encode(env.VGI_BEARER_TOKEN).byteLength < 32) {
    throw new Error("Configure Orchard Pass authentication or a VGI_BEARER_TOKEN secret of at least 32 bytes.");
  }
  const catalog = createCatalog(env.CLOUDFLARE_SERVICE);
  const registry = new FunctionRegistry();
  for (const schema of catalog.schemas) {
    for (const fn of schema.functions ?? []) registry.register(fn);
  }
  const authenticate = orchardHosted
    ? undefined
    : bearerAuthenticateStatic({
        tokens: new Map([[env.VGI_BEARER_TOKEN as string, new AuthContext("cloudflare-worker", true, "operator")]]),
      });
  const handler = createVgiFetch({
    protocol: { registry, catalogInterface: new ReadOnlyCatalogInterface(catalog, registry) },
    signingKey,
    signingKeyConfigured: true,
    storageSealKey: env.VGI_SIGNING_KEY,
    env: strings,
    prefix: "",
    serverId: `cloudflare-${env.CLOUDFLARE_SERVICE}`,
    landingInfo: { name: catalog.name, doc: catalog.comment ?? "Cloudflare services", version: VERSION },
    repositoryUrl: SOURCE_URL,
    orchardHosted,
    authenticate,
    grantKeys: null,
    maxRequestBytes: 32 * 1024 * 1024,
  });
  if (!authenticate) return handler;
  // The SDK's static bearer callback gates RPC. Gate all other routes as well,
  // matching Orchard's anonymous HEAD-health and CORS-preflight exceptions.
  return async (request) => {
    const path = new URL(request.url).pathname.replace(/\/{2,}/g, "/");
    if (request.method === "HEAD" && path === "/health") return handler(request);
    if (request.method === "OPTIONS" && request.headers.has("Access-Control-Request-Method")) return handler(request);
    try {
      await authenticate(request);
    } catch {
      return Response.json(
        { error: "unauthorized" },
        {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Bearer error="invalid_token"',
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
          },
        },
      );
    }
    return handler(request);
  };
}

/** Factory lets test adapters inject transport without shipping any fixture in production. */
export function createCloudflareWorker<Env extends CloudflareWorkerEnv = CloudflareWorkerEnv>(
  options: CloudflareWorkerOptions<Env> = {},
): { fetch(request: Request, env: Env): Promise<Response> } {
  const handlers = new WeakMap<Env, (request: Request) => Promise<Response>>();
  return {
    async fetch(request, env) {
      let handler = handlers.get(env);
      if (!handler) {
        handler = serviceHandler(env);
        handlers.set(env, handler);
      }
      const timeout = requestTimeoutMs(env.CLOUDFLARE_REQUEST_TIMEOUT_MS ?? "60000");
      const injected = options.upstreamFetch;
      const upstream: CloudflareFetch | undefined = injected ? (input, init) => injected(env, input, init) : undefined;
      return withCloudflareRuntime({ fetch: upstream, requestTimeoutMs: timeout }, () => handler(request));
    },
  };
}

export default createCloudflareWorker();
