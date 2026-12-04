import { describe, expect, test } from "bun:test";
import { CloudflareClient } from "../src/cloudflare.ts";
import { ingestMessages, memoryRow, recallRow } from "../src/services/agent_memory.ts";
import {
  batchResultRows,
  completionRows,
  embeddingVectors,
  inferenceOptions,
  modelPath,
  rerankRows,
} from "../src/services/ai.ts";
import { base64Bytes, bytes, concurrentMap, cursorString, optionInteger } from "../src/services/ai_runtime.ts";
import { searchChatRows, searchMessages, searchOptions, searchRows } from "../src/services/ai_search.ts";
import { browserBody, crawlBody, crawlPage, scrapeRows, snapshotRow } from "../src/services/browser.ts";

describe("Browser Run contracts", () => {
  test("source selection is explicit and options cannot replace the source", () => {
    expect(browserBody("<h1>hello</h1>", { source_type: "html", options_json: '{"viewport":{"width":100}}' })).toEqual({
      html: "<h1>hello</h1>",
      viewport: { width: 100 },
    });
    expect(() => browserBody("file:///tmp/data", { source_type: "url", options_json: "{}" })).toThrow("HTTP or HTTPS");
    expect(() =>
      browserBody("https://example.com", { source_type: "url", options_json: '{"html":"override"}' }),
    ).toThrow("cannot override");
    expect(() => browserBody("https://example.com", { source_type: "url", options_json: "[1]" })).toThrow();
    expect(() => crawlBody("https://example.com", '{"limit":0}')).toThrow("range");
    expect(() => crawlBody("https://example.com", '{"formats":["pdf"]}')).toThrow("formats");
  });
  test("scraping preserves empty text, missing dimensions, and selector position", () => {
    const rows = scrapeRows([
      {
        selector: "a",
        results: [
          { text: "", html: "", attributes: [] },
          { text: "link", width: 10 },
        ],
      },
    ]);
    expect(rows[0]).toMatchObject({ text: "", html: "", element_index: 0n, left: null });
    expect(rows[1]).toMatchObject({ text: "link", element_index: 1n, width: 10 });
    expect(scrapeRows([{ selector: "a", results: [] }])).toEqual([]);
  });
  test("snapshot binaries decode strictly and omitted formats stay NULL", () => {
    const row = snapshotRow({ content: "", screenshot: "AP8=", json: { answer: 42 } });
    expect(row.html).toBe("");
    expect(row.screenshot).toEqual(new Uint8Array([0, 255]));
    expect(row.pdf).toBeNull();
    expect(row.data).toBe('{"answer":42}');
    expect(() => base64Bytes("not-base64", "data")).toThrow("canonical base64");
    expect(() => base64Bytes("AB==", "data")).toThrow("canonical base64");
    expect(() => bytes(new TextEncoder().encode('{"success":false,"errors":[]}'))).toThrow("returned JSON");
  });
  test("crawl scans preserve cursor zero and terminal failures while rejecting incomplete jobs", () => {
    const page = crawlPage({
      id: "job",
      status: "completed",
      cursor: 0,
      records: [{ url: "https://example.com", status: "disallowed", outcome: "robots" }],
    });
    expect(page.cursor).toBe("0");
    expect(page.rows[0]).toMatchObject({ status: "disallowed", markdown: null, http_status: null });
    expect(() => crawlPage({ id: "job", status: "running", records: [] })).toThrow("still running");
    expect(cursorString(0)).toBe("0");
    expect(cursorString(null)).toBeNull();
    expect(() => cursorString({ cursor: 1 })).toThrow("cursor");
  });
});

describe("Workers AI contracts", () => {
  test("model paths retain hierarchy while encoding components", () => {
    const client = new CloudflareClient({
      cf: { type: "cloudflare_services", api_token: "test", account_id: "account" },
    });
    expect(modelPath(client, { account_id: "" }, "@cf/baai/model")).toBe("/accounts/account/ai/run/%40cf/baai/model");
    expect(() => modelPath(client, { account_id: "" }, "@cf/../model")).toThrow("path components");
    expect(() => inferenceOptions('{"stream":true}', [])).toThrow("streaming");
    expect(() => inferenceOptions('{"model":"other"}', ["model"])).toThrow("override");
  });
  test("embeddings reorder returned indexes and reject shape corruption", () => {
    const result = {
      data: [
        { index: 1, embedding: [3, 4] },
        { index: 0, embedding: [1, 2] },
      ],
    };
    expect(embeddingVectors(result, 2)).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(() => embeddingVectors(result, 3)).toThrow("count");
    expect(() =>
      embeddingVectors(
        {
          data: [
            { index: 0, embedding: [1] },
            { index: 0, embedding: [2] },
          ],
        },
        2,
      ),
    ).toThrow("unique");
    expect(() =>
      embeddingVectors(
        {
          data: [
            { index: 0, embedding: [1] },
            { index: 1, embedding: [2, 3] },
          ],
        },
        2,
      ),
    ).toThrow("dimensions");
    expect(() => embeddingVectors({ data: [{ index: 0, embedding: [Number.NaN] }] }, 1)).toThrow("finite");
    expect(() => embeddingVectors({ data: [{ index: 0, embedding: [] }] }, 1)).toThrow("nonzero");
  });
  test("tool-only completions retain tool call JSON without executing tools", () => {
    const rows = completionRows({
      choices: [
        {
          index: 2,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call-1", type: "function", function: { name: "example", arguments: "{}" } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
    expect(rows[0]).toMatchObject({ choice_index: 2n, content: null, finish_reason: "tool_calls", total_tokens: null });
    expect(JSON.parse(String(rows[0]?.message)).tool_calls[0].id).toBe("call-1");
  });
  test("reranking retains candidate index and rejects invalid correlation", () => {
    expect(rerankRows({ response: [{ id: 1, score: 0.9 }] }, ["first", "second"])[0]).toEqual({
      document_index: 1n,
      document: "second",
      score: 0.9,
      rank: 1n,
    });
    expect(() => rerankRows({ response: [{ id: 2, score: 0.9 }] }, ["only"])).toThrow("out-of-range");
    expect(() =>
      rerankRows(
        {
          response: [
            { id: 0, score: 0.9 },
            { id: 0, score: 0.8 },
          ],
        },
        ["only"],
      ),
    ).toThrow("duplicate");
  });
  test("batch pending states and individual failures are distinct", () => {
    expect(batchResultRows({ status: "queued" }, "job")[0]).toMatchObject({
      status: "queued",
      response_index: null,
      success: null,
    });
    const rows = batchResultRows(
      { responses: [{ id: 0, success: false, errors: [{ message: "invalid input" }] }], usage: { tokens: 2 } },
      "job",
    );
    expect(rows[0]).toMatchObject({ status: "completed", response_index: 0n, success: false, result: null });
    expect(rows[0]?.errors).toBe('[{"message":"invalid input"}]');
    expect(() => batchResultRows({ responses: [{ id: 0 }] }, "job")).toThrow("success flag");
  });
});

describe("AI Search and Agent Memory contracts", () => {
  test("retrieval constraints prevent invalid values without constraining supported new options", () => {
    expect(
      searchOptions(
        '{"retrieval":{"max_num_results":50,"match_threshold":0.5,"retrieval_type":"hybrid"},"cache":{"enabled":true}}',
      ),
    ).toMatchObject({ cache: { enabled: true } });
    expect(() => searchOptions('{"retrieval":{"max_num_results":0}}')).toThrow("1 and 50");
    expect(() => searchOptions('{"retrieval":{"match_threshold":1.1}}')).toThrow("0 and 1");
    expect(() => searchMessages("[]")).toThrow("nonempty");
    expect(
      searchMessages(
        '[{"role":"user","content":[{"type":"image_url","image_url":{"url":"https://example.com/a.png"}}]}]',
      ),
    ).toHaveLength(1);
  });
  test("multimodal chunks retain time offsets and absent search text", () => {
    const row = searchRows(
      {
        chunks: [
          {
            id: "chunk",
            type: "audio",
            text: "",
            score: 0.8,
            media_start_ms: 50,
            media_end_ms: 200,
            item: { timestamp: 123 },
          },
        ],
        query_kind: "image",
      },
      "docs",
    )[0];
    expect(row).toMatchObject({
      text: "",
      instance_id: "docs",
      media_start_ms: 50,
      media_end_ms: 200,
      item_timestamp: "123",
      search_query: null,
    });
    expect(searchRows({ chunks: [] })).toEqual([]);
  });
  test("AI Search chat uses its wrapperless response and preserves citations", () => {
    const rows = searchChatRows({
      choices: [{ message: { role: "assistant", content: "Answer [1]" } }],
      chunks: [{ id: "source" }],
    });
    expect(rows[0]).toMatchObject({ answer: "Answer [1]", chunks: '[{"id":"source"}]', choice_index: 0n });
    expect(() => searchChatRows({ result: { choices: [], chunks: [] } })).toThrow();
  });
  test("memory list entries do not fabricate content and empty recall remains one result", () => {
    expect(memoryRow({ id: "memory", summary: "summary", createdAt: "date" })).toMatchObject({
      memory_id: "memory",
      content: null,
      created_at: "date",
    });
    expect(recallRow({ answer: "", count: 0, candidates: [] })).toEqual({
      answer: "",
      candidate_count: 0n,
      candidates: "[]",
    });
    expect(() => recallRow({ count: 0, candidates: [] })).toThrow("missing its answer");
    expect(() => ingestMessages("[]")).toThrow("at least one");
    expect(() => ingestMessages('[{"role":"user","content":"hello","timestamp":123}]')).toThrow("timestamp");
  });
});

describe("bounded row execution", () => {
  test("concurrency stays bounded while output order follows input", async () => {
    let active = 0;
    let maximum = 0;
    const result = await concurrentMap(
      Array.from({ length: 12 }, (_, index) => index),
      async (value) => {
        active++;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, (12 - value) % 3));
        active--;
        return value * 2;
      },
    );
    expect(maximum).toBeLessThanOrEqual(4);
    expect(maximum).toBeGreaterThan(1);
    expect(result).toEqual(Array.from({ length: 12 }, (_, index) => index * 2));
    expect(optionInteger({ count: 100n }, "count", 1, 100)).toBe(100);
    expect(() => optionInteger({ count: 9007199254740993n }, "count", 1, Number.MAX_SAFE_INTEGER)).toThrow("integer");
  });
});
