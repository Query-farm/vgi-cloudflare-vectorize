import { expect, test } from "bun:test";
import { CloudflareClient } from "../src/cloudflare.ts";

test("expired admission is removed before any mutation request and all eight slots remain usable", async () => {
  const originalBase = process.env.CLOUDFLARE_API_BASE;
  const originalTimeout = process.env.CLOUDFLARE_REQUEST_TIMEOUT_MS;
  const requests: string[] = [];
  const first: Array<(value: Response) => void> = [];
  const second: Array<(value: Response) => void> = [];
  let readyFirst: (() => void) | undefined;
  let readySecond: (() => void) | undefined;
  const firstFull = new Promise<void>((resolve) => {
    readyFirst = resolve;
  });
  const secondFull = new Promise<void>((resolve) => {
    readySecond = resolve;
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path === "/expired") return Response.json({ success: true });
      return new Promise<Response>((resolve) => {
        const wave = path.startsWith("/first/") ? first : second;
        wave.push(resolve);
        if (first.length === 8) readyFirst?.();
        if (second.length === 8) readySecond?.();
      });
    },
  });
  const client = new CloudflareClient({ fixture: { type: "cloudflare_services", api_token: "test-token" } });
  try {
    process.env.CLOUDFLARE_API_BASE = server.url.origin;
    process.env.CLOUDFLARE_REQUEST_TIMEOUT_MS = "10000";
    const occupying = Promise.all(
      Array.from({ length: 8 }, (_, i) => client.request(`/first/${i}`, { retry: "never" })),
    );
    await firstFull;
    process.env.CLOUDFLARE_REQUEST_TIMEOUT_MS = "1000";
    await expect(
      client.request("/expired", { method: "POST", json: { mutation: true }, retry: "never" }),
    ).rejects.toThrow("No request was sent");
    expect(requests).toHaveLength(8);
    for (const release of first) release(Response.json({ success: true }));
    await occupying;
    process.env.CLOUDFLARE_REQUEST_TIMEOUT_MS = "10000";
    const healthy = Promise.all(
      Array.from({ length: 8 }, (_, i) => client.request(`/second/${i}`, { retry: "never" })),
    );
    await secondFull;
    expect(second).toHaveLength(8);
    for (const release of second) release(Response.json({ success: true }));
    await healthy;
    expect(requests).toHaveLength(16);
    expect(requests).not.toContain("/expired");
  } finally {
    server.stop(true);
    if (originalBase === undefined) delete process.env.CLOUDFLARE_API_BASE;
    else process.env.CLOUDFLARE_API_BASE = originalBase;
    if (originalTimeout === undefined) delete process.env.CLOUDFLARE_REQUEST_TIMEOUT_MS;
    else process.env.CLOUDFLARE_REQUEST_TIMEOUT_MS = originalTimeout;
  }
}, 15000);
