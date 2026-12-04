/** Stateful, local-only wire fixtures for storage/event service SQL tests. */
const ACCOUNT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PREFIX = `/accounts/${ACCOUNT}`;
const ok = (result: unknown, extra: Record<string, unknown> = {}) =>
  Response.json({ success: true, result, errors: [], messages: [], ...extra });
const error = (message: string, status = 400) =>
  Response.json({ success: false, result: null, errors: [{ code: 1000, message }] }, { status });

const vectors = new Map<string, Record<string, unknown>>([
  ["v1", { id: "v1", values: [1, 0, 0], metadata: { category: "guide" }, namespace: "docs" }],
  ["v2", { id: "v2", values: [0, 1, 0], metadata: { category: "reference" } }],
  ["v3", { id: "v3", values: [0, 0, 1] }],
]);
const kv = new Map<string, { value: string; metadata?: unknown; expiration?: number }>([
  ["page:1", { value: "one", metadata: { ordinal: 1 } }],
  ["page:2", { value: "two" }],
  ["page:3", { value: "three" }],
  ["empty", { value: "" }],
  ["json-null", { value: "null" }],
  ["odd/key?name", { value: "encoded" }],
]);
let publishCalls = 0;
let ackCalls = 0;
let queueSequence = 2;
const queue = new Map<string, { id: string; body: string; leased: boolean; lease_id: string }>([
  ["q1", { id: "q1", body: "first", leased: false, lease_id: "lease-1" }],
  ["q2", { id: "q2", body: "second", leased: false, lease_id: "lease-2" }],
]);
const batches = new Map<string, { acked: boolean; id: string }>();
let producedK2 = 0;

export function storageFixtureCounters() {
  return { publishCalls, ackCalls, producedK2 };
}

function commit(id: string) {
  return {
    hash: id.repeat(40),
    treeHash: "f".repeat(40),
    message: `commit ${id}`,
    author: { name: "Ada", email: "ada@example.test" },
    committer: { name: "Grace", email: "grace@example.test" },
    authoredAt: 1_700_000_000,
    committedAt: 1_700_000_001,
    parents: id === "3" ? [] : [(Number(id) + 1).toString().repeat(40)],
  };
}

export async function handleStorage(request: Request): Promise<Response | undefined> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (
    !(
      path.includes("/vectorize/") ||
      path.includes("/storage/kv/") ||
      path.includes("/queues/") ||
      path.includes("/artifacts/") ||
      path === "/produce" ||
      path.startsWith("/subscriptions")
    )
  )
    return undefined;
  if (request.headers.get("Authorization") !== "Bearer test-token") return error("Unauthorized fixture token", 401);
  const parse = async () => (await request.json()) as Record<string, unknown>;

  if (path.startsWith(`${PREFIX}/vectorize/v2/indexes/documents/`)) {
    const operation = path.split("/").at(-1);
    if (operation === "query") {
      const body = await parse();
      const entries = [...vectors.values()].slice(0, Number(body.topK));
      return ok({
        count: entries.length,
        matches: entries.map((value, i) => ({
          id: value.id,
          score: 1 - i / 10,
          namespace: value.namespace,
          ...(body.returnValues ? { values: value.values } : {}),
          ...(body.returnMetadata === "none" ? {} : { metadata: value.metadata }),
        })),
      });
    }
    if (operation === "get_by_ids") {
      const body = await parse();
      return ok((body.ids as string[]).flatMap((id) => (vectors.has(id) ? [vectors.get(id)] : [])));
    }
    if (operation === "list") {
      const offset = Number(url.searchParams.get("cursor") || 0);
      const count = Number(url.searchParams.get("count"));
      const ids = [...vectors.keys()];
      const page = ids.slice(offset, offset + count);
      return ok({
        count: page.length,
        vectors: page.map((id) => ({ id })),
        totalCount: ids.length,
        isTruncated: offset + count < ids.length,
        nextCursor: offset + count < ids.length ? String(offset + count) : null,
      });
    }
    if (operation === "insert" || operation === "upsert") {
      if (
        request.headers.get("Content-Type") !== "application/x-ndjson" ||
        url.searchParams.get("unparsable-behavior") !== "error"
      )
        return error("Expected strict raw NDJSON");
      for (const line of (await request.text()).trim().split("\n")) {
        const vector = JSON.parse(line) as Record<string, unknown>;
        if (operation === "upsert" || !vectors.has(String(vector.id))) vectors.set(String(vector.id), vector);
      }
      return ok({ mutationId: "mutation-write" });
    }
    if (operation === "delete_by_ids") {
      for (const id of (await parse()).ids as string[]) vectors.delete(id);
      return ok({ mutationId: "mutation-delete" });
    }
    if (operation === "info")
      return ok({
        dimensions: 3,
        vectorCount: vectors.size,
        processedUpToMutation: "mutation-write",
        processedUpToDatetime: "2026-12-04T00:00:00Z",
      });
  }

  if (path.startsWith(`${PREFIX}/storage/kv/namespaces/test/`)) {
    const operation = path.slice(`${PREFIX}/storage/kv/namespaces/test/`.length);
    if (operation === "keys") {
      if (url.searchParams.get("prefix") === "gap:") {
        return url.searchParams.has("cursor")
          ? ok([{ name: "gap:1" }], { result_info: { cursor: "" } })
          : ok([], { result_info: { cursor: "gap-next" } });
      }
      if (url.searchParams.get("prefix") === "loop:") return ok([], { result_info: { cursor: "repeated" } });
      const offset = Number(url.searchParams.get("cursor") || 0);
      const count = Number(url.searchParams.get("limit"));
      const names = [...kv.keys()].filter((name) => name.startsWith(url.searchParams.get("prefix") || "")).sort();
      return ok(
        names
          .slice(offset, offset + count)
          .map((name) => ({ name, metadata: kv.get(name)?.metadata, expiration: kv.get(name)?.expiration })),
        {
          result_info: {
            cursor: offset + count < names.length ? String(offset + count) : "",
            count: Math.min(count, names.length - offset),
          },
        },
      );
    }
    if (operation === "bulk/get") {
      const body = await parse();
      const values = Object.create(null) as Record<string, unknown>;
      if ((body.keys as unknown[]).length > 100 || body.withMetadata !== true)
        return error("Bulk get contract violation");
      for (const key of body.keys as string[]) {
        const entry = kv.get(key);
        values[key] = entry
          ? {
              value: body.type === "json" ? JSON.parse(entry.value) : entry.value,
              metadata: entry.metadata ?? null,
              ...(entry.expiration === undefined ? {} : { expiration: entry.expiration }),
            }
          : null;
      }
      return ok({ values });
    }
    if (operation.startsWith("values/")) {
      const key = decodeURIComponent(operation.slice(7));
      if (key === "__fixture_counters") return Response.json(storageFixtureCounters());
      if (key === "binary") return new Response(new Uint8Array([0, 255, 65]));
      if (key === "json-envelope") return new Response('{"success":false,"result":"user data"}');
      const entry = kv.get(key);
      return entry ? new Response(entry.value) : error("Key not found", 404);
    }
    if (operation === "bulk" && request.method === "PUT") {
      const entries = (await request.json()) as { key: string; value: string; metadata?: unknown }[];
      const failures = [];
      for (const entry of entries) {
        if (entry.key === "fail-key") failures.push(entry.key);
        else kv.set(entry.key, entry);
      }
      return ok({ successful_key_count: entries.length - failures.length, unsuccessful_keys: failures });
    }
    if (operation === "bulk/delete") {
      const keys = (await request.json()) as string[];
      for (const key of keys) kv.delete(key);
      return ok({ successful_key_count: keys.length, unsuccessful_keys: [] });
    }
  }

  if (path.startsWith(`${PREFIX}/queues/test/messages/`)) {
    const operation = path.split("/").at(-1);
    const body = await parse();
    if (operation === "pull") {
      const messages = [...queue.values()].filter((message) => !message.leased).slice(0, Number(body.batch_size));
      for (const message of messages) message.leased = true;
      return ok({
        message_backlog_count: queue.size,
        messages: messages.map((message) => ({
          id: message.id,
          body: message.body,
          lease_id: message.lease_id,
          attempts: 1,
          timestamp_ms: 1_700_000_000_000,
          metadata: { "CF-Content-Type": "text" },
        })),
      });
    }
    if (operation === "batch") {
      publishCalls++;
      const messages = body.messages as { body: unknown; content_type: string }[];
      for (const message of messages) {
        const n = ++queueSequence;
        queue.set(`q${n}`, {
          id: `q${n}`,
          body: message.content_type === "text" ? String(message.body) : JSON.stringify(message.body),
          leased: false,
          lease_id: `lease-${n}`,
        });
      }
      return ok({});
    }
    if (operation === "ack") {
      ackCalls++;
      let ackCount = 0;
      let retryCount = 0;
      for (const entry of body.acks as { lease_id: string }[]) {
        for (const [key, message] of queue)
          if (entry.lease_id === message.lease_id) {
            queue.delete(key);
            ackCount++;
          }
      }
      for (const entry of body.retries as { lease_id: string }[]) {
        for (const message of queue.values())
          if (entry.lease_id === message.lease_id) {
            message.leased = false;
            retryCount++;
          }
      }
      return ok({ ackCount, retryCount, warnings: {} });
    }
    if (operation === "extend") return ok({ extendCount: (body.extend as unknown[]).length, warnings: {} });
  }
  if (path === `${PREFIX}/queues/fail/messages/batch`) {
    publishCalls++;
    return error("Ambiguous publish failure", 503);
  }

  if (path === "/produce") {
    producedK2 += ((await parse()).records as unknown[]).length;
    return Response.json({ success: true });
  }
  if (path === "/subscriptions") {
    if (request.method === "POST") return ok({ id: "sub-new" });
    return ok([
      {
        id: "sub",
        name: "archive",
        start_at: { type: "earliest" },
        created_at: "2026-12-04T00:00:00Z",
        modified_at: "2026-12-04T00:00:00Z",
      },
    ]);
  }
  if (path === "/subscriptions/sub/consume") {
    const body = await parse();
    const worker = String(body.worker_id);
    const current = batches.get(worker) ?? { id: `batch-${worker}`, acked: false };
    batches.set(worker, current);
    return current.acked
      ? ok({ batch_id: null, leased_until_ms: null, records: [] })
      : ok({
          batch_id: current.id,
          leased_until_ms: 1_800_000_300_000,
          records: [
            { timestamp_ms: 1_800_000_000_000, content: "AP9B", headers: { "event-id": "e1" } },
            { timestamp_ms: 1_800_000_000_001, content: "aGVsbG8=" },
          ],
        });
  }
  if (path.startsWith("/subscriptions/sub/batches/")) {
    const body = await parse();
    const worker = String(body.worker_id);
    const current = batches.get(worker);
    const operation = path.split("/").at(-1);
    if (operation === "extend")
      return current?.acked ? error("10218 lease no longer held", 409) : ok({ leased_until_ms: 1_800_000_600_000 });
    if (operation === "ack" && current) current.acked = true;
    if (operation === "nack" && current) current.id += "-retry";
    return ok({});
  }

  if (path === `${PREFIX}/artifacts/namespaces/default/repos`)
    return ok(
      [
        {
          id: "r1",
          name: "session",
          description: null,
          default_branch: "main",
          created_at: "2026-12-04T00:00:00Z",
          updated_at: "2026-12-04T00:00:00Z",
          last_push_at: null,
          read_only: false,
          source: null,
        },
      ],
      { result_info: { cursor: "", count: 1, per_page: 100 } },
    );
  if (path.startsWith(`${PREFIX}/artifacts/namespaces/default/repos/session/`)) {
    const operation = path.slice(`${PREFIX}/artifacts/namespaces/default/repos/session/`.length);
    if (operation === "log") {
      const offset = Number(url.searchParams.get("offset"));
      const count = Number(url.searchParams.get("limit"));
      if (offset > 0 && url.searchParams.get("ref") !== "1".repeat(40))
        return error("History pagination failed to pin the commit hash");
      return ok([commit("1"), commit("2"), commit("3")].slice(offset, offset + count));
    }
    if (operation.startsWith("commit/")) return ok(commit("1"));
    if (operation.startsWith("tree/"))
      return ok([
        { name: "README.md", hash: "a".repeat(40), mode: "100644", type: "blob" },
        { name: "run.sh", hash: "b".repeat(40), mode: "100755", type: "exec" },
      ]);
    if (operation === "file") {
      if (url.searchParams.get("path") === "odd/path?.bin" && url.searchParams.get("ref") === "feature/a")
        return new Response(new Uint8Array([0, 255, 65]));
      return new Response('{"success":false,"value":"artifact"}');
    }
    if (operation.startsWith("blob/")) return new Response(new Uint8Array([0, 255, 65]));
  }
  return error(`Unknown storage fixture route: ${path}`, 404);
}
