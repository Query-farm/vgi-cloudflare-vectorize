/** Isolated real-workerd network cancellation regression. No live API calls. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

async function main(): Promise<void> {
  // Use the actual workerd event lifetime: it discards a disconnected request's
  // timers/continuations, so a finally block cannot repair an isolate-global pool.
  const bundle = await build({
    stdin: {
      contents: `
        import { CloudflareClient, withCloudflareRuntime } from "./src/cloudflare.ts";
        let started = 0;
        const runtime = {
          requestTimeoutMs: 1000,
          fetch: async (url) => {
            if (url.pathname.endsWith('/cancel')) {
              started++;
              await new Promise(resolve => setTimeout(resolve, 400));
            }
            return Response.json({ result: 'healthy' });
          }
        };
        export default {
          async fetch(request) {
            const path = new URL(request.url).pathname;
            if (path === '/status') return Response.json({ started });
            return withCloudflareRuntime(runtime, async () => {
              const client = new CloudflareClient({ caller: { type: 'cloudflare_services', api_token: 'fixture' } });
              return Response.json(await client.result(path, { retry: 'never' }));
            });
          }
        };
      `,
      resolveDir: join(import.meta.dir, ".."),
      loader: "ts",
    },
    bundle: true,
    platform: "neutral",
    mainFields: ["module", "main"],
    format: "esm",
    conditions: ["workerd"],
    external: ["node:*"],
    write: false,
  });
  const script = bundle.outputFiles?.[0]?.text;
  if (!script) throw new Error("No workerd regression bundle was produced");
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "admission-regression",
          compatibilityDate: "2026-06-18",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.mjs",
            modules: { "worker.mjs": { type: "esm", contents: script } },
          },
        },
      },
    ],
    port: 0,
  });
  const controllers = Array.from({ length: 8 }, () => new AbortController());
  const pending: Array<Promise<string>> = [];
  try {
    const base = await runtime.ready;
    for (const controller of controllers) {
      pending.push(
        fetch(new URL("/cancel", base), { signal: controller.signal }).then(
          () => "completed",
          (error: unknown) => (error instanceof Error ? error.name : String(error)),
        ),
      );
    }
    const deadline = Date.now() + 5000;
    for (;;) {
      const status = (await (await fetch(new URL("/status", base))).json()) as { started: number };
      if (status.started === 8) break;
      if (Date.now() > deadline) throw new Error("Cancellation probes never reached the admission slots");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    for (const controller of controllers) controller.abort();
    assert.deepEqual(await Promise.all(pending), Array(8).fill("AbortError"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const response = await fetch(new URL("/healthy", base), { signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    assert.equal(await response.json(), "healthy");
  } finally {
    for (const controller of controllers) controller.abort();
    await Promise.allSettled(pending);
    await runtime.dispose();
  }
}
await main();
process.stdout.write("workerd cancellation regression passed\n");
