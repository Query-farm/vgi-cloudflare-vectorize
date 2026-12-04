/** Test-only adapter: production functions and HTTP handler, external upstream fixture. */
import { type CloudflareWorkerEnv, createCloudflareWorker } from "../src/worker-cf.ts";

interface FixtureEnv extends CloudflareWorkerEnv {
  TEST_UPSTREAM_URL: string;
  FIXTURE_ACCESS_TOKEN: string;
}

const worker = createCloudflareWorker<FixtureEnv>({
  upstreamFetch: async (env, input, init) => {
    const request = new Request(input.href, init);
    // Only synthetic credentials may leave a fixture deployment.
    if (request.headers.get("Authorization") !== "Bearer test-token") {
      return Response.json({ success: false, errors: [{ message: "Fixture credentials required" }] }, { status: 401 });
    }
    const target = new URL(env.TEST_UPSTREAM_URL);
    if (target.protocol !== "https:" || !target.hostname.endsWith(".workers.dev"))
      throw new Error("Verification upstream must be the temporary external fixture Worker.");
    const original = new URL(request.url);
    target.pathname =
      original.hostname === "api.cloudflare.com"
        ? original.pathname.replace(/^\/client\/v4(?=\/)/, "")
        : original.pathname;
    target.search = original.search;
    const headers = new Headers(request.headers);
    headers.set("X-Verification-Token", env.FIXTURE_ACCESS_TOKEN);
    return fetch(new Request(target.href, { method: request.method, headers, body: request.body, redirect: "manual" }));
  },
});

export default {
  async fetch(request: Request, env: FixtureEnv): Promise<Response> {
    if (
      request.method === "GET" &&
      new URL(request.url).pathname === "/__verification_ready" &&
      request.headers.get("X-Verification-Token") === env.FIXTURE_ACCESS_TOKEN
    )
      return Response.json({ service: env.CLOUDFLARE_SERVICE, adapter: "external-fixture" });
    return worker.fetch(request, env);
  },
};
