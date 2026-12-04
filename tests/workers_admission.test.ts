import { expect, test } from "bun:test";
import { join } from "node:path";
import { CloudflareClient, withCloudflareRuntime } from "../src/cloudflare.ts";

const secret = { caller: { type: "cloudflare_services", api_token: "test-token" } };

test("one Workers request shares eight admission slots across every client", async () => {
  let started = 0;
  let signalFull: (() => void) | undefined;
  const full = new Promise<void>((resolve) => {
    signalFull = resolve;
  });
  const release: Array<(response: Response) => void> = [];
  const work = withCloudflareRuntime(
    {
      fetch: async () => {
        started++;
        if (started === 8) signalFull?.();
        return new Promise<Response>((resolve) => {
          release.push(resolve);
        });
      },
    },
    () =>
      Promise.all(Array.from({ length: 9 }, () => new CloudflareClient(secret).result("/fixture", { retry: "never" }))),
  );
  try {
    await full;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toBe(8);
    release.shift()?.(Response.json({ result: "first" }));
    while (started < 9) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toBe(9);
  } finally {
    for (const finish of release) finish(Response.json({ result: "done" }));
    await work;
  }
});

test("cancelled workerd requests cannot strand admission slots for later requests", async () => {
  // Keep the emulator's HTTP pool and teardown independent of Bun server tests.
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "workers_admission_probe.ts")], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output, errors] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`workerd cancellation regression failed (${code}): ${errors}`);
  expect(output).toContain("workerd cancellation regression passed");
}, 20000);
