/** Contract-shaped fixtures for the real VGI SQL transport suite. No upstream calls. */
import { asArray, asObject } from "../src/cloudflare.ts";

const ROOT = "/accounts/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PNG = new Uint8Array([137, 80, 78, 71]);
const PDF = new TextEncoder().encode("%PDF-1.7");
const record = (id = "memory-1", content: string | undefined = "Prefers email") => ({
  id,
  type: "instruction",
  summary: "Prefers email",
  content,
  sessionId: "session-1",
  createdAt: "2026-12-04T00:00:00Z",
  updatedAt: "2026-12-04T00:00:00Z",
});
const chunk = (id = "chunk-1", instance?: string) => ({
  id,
  type: "text",
  score: 0.9,
  text: "Open account settings",
  instance_id: instance,
  item: { key: "help/reset.md", timestamp: 1796342400000, metadata: { language: "en" } },
  scoring_details: { vector_score: 0.9 },
});
const ok = (result: unknown, extra: Record<string, unknown> = {}) =>
  Response.json({ success: true, errors: [], messages: [], result, ...extra });
const invalid = (message: string) =>
  Response.json({ success: false, errors: [{ code: 1000, message }] }, { status: 400 });
const failedCalls = new Map<string, number>();

export function resetBrowserAiFixture(): void {
  failedCalls.clear();
}

export async function handleBrowserAi(request: Request): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(ROOT)) return undefined;
  const path = decodeURIComponent(url.pathname.slice(ROOT.length));
  if (!["/browser-run/", "/ai/", "/ai-search/", "/agent-memory/"].some((prefix) => path.startsWith(prefix)))
    return undefined;
  if (request.headers.get("Authorization") !== "Bearer test-token")
    return Response.json(
      { success: false, errors: [{ code: 10000, message: "Authentication required" }] },
      { status: 401 },
    );
  const body = request.method === "POST" ? asObject(await request.json()) : {};
  if (body.url === "https://fail-once.example" || body.content === "fail-once") {
    const key = `${path}/${body.url ?? body.content}`;
    const calls = (failedCalls.get(key) ?? 0) + 1;
    failedCalls.set(key, calls);
    if (calls === 1)
      return Response.json({ success: false, errors: [{ code: 123, message: "temporary failure" }] }, { status: 503 });
  }
  if (path.startsWith("/browser-run/")) {
    const operation = path.slice("/browser-run/".length);
    if (request.method === "POST" && !body.url && !body.html) return invalid("Browser source missing");
    const source = String(body.url ?? body.html);
    if (operation === "content") return ok(source === "https://empty.example" ? "" : `<main>${source}</main>`);
    if (operation === "markdown") return ok(`# ${source}`);
    if (operation === "links") return ok(source === "https://empty.example" ? [] : [`${source}/one`, `${source}/two`]);
    if (operation === "scrape") {
      const element = asObject(asArray(body.elements)[0]);
      return ok([
        {
          selector: element.selector,
          results: [
            {
              text: "First",
              html: "<b>First</b>",
              attributes: [{ name: "href", value: "/one" }],
              left: 0,
              top: 10,
              width: 100,
              height: 20,
            },
            { text: "", html: "", attributes: [] },
          ],
        },
      ]);
    }
    if (operation === "json")
      return typeof body.prompt === "string" ? ok({ title: "Example", count: 2 }) : invalid("prompt missing");
    if (operation === "screenshot") return new Response(PNG, { headers: { "Content-Type": "image/png" } });
    if (operation === "pdf") return new Response(PDF, { headers: { "Content-Type": "application/pdf" } });
    if (operation === "snapshot")
      return ok({
        content: "<h1>Example</h1>",
        screenshot: Buffer.from(PNG).toString("base64"),
        markdown: "# Example",
        links: ["https://example.com"],
        json: { title: "Example" },
      });
    if (operation === "crawl" && request.method === "POST") return ok("job-1");
    if (operation.startsWith("crawl/") && request.method === "DELETE") return new Response(null, { status: 204 });
    if (operation.startsWith("crawl/") && request.method === "GET") {
      const id = operation.slice("crawl/".length);
      const result = {
        id,
        status: id === "running" ? "running" : "completed",
        total: 2,
        finished: id === "running" ? 1 : 2,
        browserSecondsUsed: 1.25,
        robots: [],
      };
      if (url.searchParams.has("cursor")) {
        if (url.searchParams.get("cursor") !== "0") return invalid("Numeric cursor zero was not preserved");
        return ok({
          ...result,
          records: [{ url: "https://example.com/private", status: "disallowed", outcome: "robots" }],
        });
      }
      return ok({
        ...result,
        cursor: 0,
        records: [
          {
            url: "https://example.com/",
            status: "completed",
            markdown: "# Example",
            metadata: { title: "Example", status: 200 },
          },
        ],
      });
    }
  }
  if (path === "/ai/v1/embeddings") {
    if (body.encoding_format !== "float") return invalid("Expected float embeddings");
    const input = asArray(body.input);
    return Response.json({
      object: "list",
      model: body.model,
      data: input
        .map((text, index) => ({ object: "embedding", index, embedding: [String(text).length, 0.5] }))
        .reverse(),
      usage: { prompt_tokens: input.length, total_tokens: input.length },
    });
  }
  if (path === "/ai/v1/chat/completions") {
    if (body.stream !== false || asArray(body.messages).length === 0) return invalid("Expected nonstreaming messages");
    return Response.json({
      model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: "SQL answer" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    });
  }
  if (path.startsWith("/ai/run/")) {
    if (url.searchParams.get("queueRequest") === "true") {
      if (body.requests) return ok({ status: "queued", request_id: "batch-1", model: path.slice("/ai/run/".length) });
      if (body.request_id === "pending") return ok({ status: "queued" });
      return ok({
        responses: [
          { id: 0, success: true, external_reference: "doc-1", result: { data: [[1, 2]] } },
          { id: 1, success: false, external_reference: "doc-2", errors: [{ message: "invalid input" }] },
        ],
        usage: { total_tokens: 7 },
      });
    }
    if (path.endsWith("bge-reranker-base"))
      return ok({
        response: [
          { id: 1, score: 0.8 },
          { id: 0, score: 0.2 },
        ],
      });
    if (path.endsWith("aura-1"))
      return new Response(new Uint8Array([82, 73, 70, 70]), { headers: { "Content-Type": "audio/wav" } });
    return ok({ response: `Answer: ${body.prompt ?? "fixture"}` });
  }
  if (path.startsWith("/ai-search/namespaces/")) {
    if (request.method !== "POST" || (body.query !== undefined && body.messages !== undefined))
      return invalid("Expected query XOR messages");
    if (path.endsWith("/chat/completions"))
      return Response.json({
        id: "chat-1",
        model: "@cf/model",
        choices: [{ index: 0, message: { role: "assistant", content: "Open account settings [1]" } }],
        chunks: [chunk()],
      });
    if (path.endsWith("/search")) {
      const options = asObject(body.ai_search_options);
      if (options.instance_ids)
        return ok({
          chunks: asArray(options.instance_ids).map((id, i) => chunk(`chunk-${i}`, String(id))),
          query_kind: "text",
          search_query: body.query,
        });
      return ok({
        chunks: body.query === "empty" ? [] : [chunk()],
        query_kind: "text",
        search_query: body.query ?? "from messages",
      });
    }
  }
  if (path.startsWith("/agent-memory/namespaces/")) {
    if (path.endsWith("/remember"))
      return ok({ ...record(), content: body.content, sessionId: body.sessionId ?? null });
    if (path.endsWith("/ingest")) return asArray(body.messages).length ? ok(null) : invalid("Missing messages");
    if (path.endsWith("/recall"))
      return ok(
        body.query === "empty"
          ? { answer: "", count: 0, candidates: [] }
          : {
              answer: "Use email",
              count: 1,
              candidates: [{ id: "memory-1", summary: "Prefers email", sessionId: "session-1", score: 0.87 }],
            },
      );
    if (path.endsWith("/summary")) return ok({ summary: "Prefers email" });
    if (path.endsWith("/memories")) {
      if (url.searchParams.get("cursor") === "page-2")
        return ok([{ ...record("memory-2"), content: undefined }], { result_info: { cursor: null } });
      if (url.searchParams.has("cursor")) return invalid("Invalid memory cursor");
      return ok([{ ...record("memory-1"), content: undefined }], { result_info: { cursor: "page-2" } });
    }
    if (path.includes("/memories/")) return ok(record(path.split("/").at(-1)));
    if (request.method === "DELETE") return ok(null);
  }
  return invalid(`Unrecognized fixture route ${request.method} ${path}`);
}
