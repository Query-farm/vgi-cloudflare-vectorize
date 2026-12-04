import { describe, expect, test } from "bun:test";
import { commitRow, gitHash } from "../src/services/artifacts.ts";
import { consumeRows, k2Origin, validateRecords } from "../src/services/k2.ts";
import { keyName, validateBulkValues } from "../src/services/kv.ts";
import { queueMessages, validateMessages } from "../src/services/queues.ts";
import { nextCursor, standardBase64 } from "../src/services/storage_helpers.ts";
import { finiteVector, vectorRows, vectorsNdjson } from "../src/services/vectorize.ts";

describe("storage and events data contracts", () => {
  test("vectors retain nullable metadata and reject invalid Float32 embeddings", () => {
    expect(vectorRows([{ id: "a", values: [0.5, -1] }])).toEqual([
      { id: "a", score: null, values: [0.5, -1], metadata: null, namespace: null },
    ]);
    for (const value of [[], [Number.NaN], [Infinity], [3.5e38], new Array(1537).fill(0)])
      expect(() => finiteVector(value)).toThrow();
    expect(() => vectorRows([{ id: "a", score: "0.9" }])).toThrow("nonnumeric");
  });
  test("Vectorize mutation records are strict NDJSON and dimensions must agree", () => {
    expect(vectorsNdjson([{ id: "a", values: [1, 2], metadata: { topic: "guide" } }])).toEqual({
      body: '{"id":"a","values":[1,2],"metadata":{"topic":"guide"}}\n',
      count: 1,
    });
    expect(() =>
      vectorsNdjson([
        { id: "a", values: [1] },
        { id: "b", values: [1, 2] },
      ]),
    ).toThrow();
    expect(() => vectorsNdjson([{ id: "é".repeat(33), values: [1] }])).toThrow();
    expect(() => vectorsNdjson([{ id: "a", values: [1], metadata: { $reserved: "x" } }])).toThrow();
  });
  test("KV keys and expiry options are validated before a bulk mutation", () => {
    expect(keyName("a/b?x")).toBe("a/b?x");
    expect(() => keyName("é".repeat(257))).toThrow("512");
    expect(() => keyName("..")).toThrow();
    expect(
      validateBulkValues([
        { key: "a", value: "", expiration_ttl: 60 },
        { key: "b", value: "AP9B", base64: true },
      ]),
    ).toHaveLength(2);
    expect(() => validateBulkValues([{ key: "a", value: "x", expiration_ttl: 59 }])).toThrow();
    expect(() => validateBulkValues([{ key: "a", value: "x", expiration: 100, expiration_ttl: 60 }])).toThrow(
      "not both",
    );
    expect(() =>
      validateBulkValues([
        { key: "a", value: "x" },
        { key: "a", value: "y" },
      ]),
    ).toThrow("Duplicate");
    expect(() => validateBulkValues([{ key: "a", value: "x", metadata: { x: "é".repeat(512) } }])).toThrow("1024");
  });
  test("base64 decoding is binary safe and refuses malformed or URL-safe encodings", () => {
    expect(standardBase64("AP9B", "content")).toEqual(new Uint8Array([0, 255, 65]));
    expect(standardBase64("", "content")).toEqual(new Uint8Array());
    for (const value of ["a", "aGVsbG8", "AP_B", "aGVs bG8=", "????"])
      expect(() => standardBase64(value, "content")).toThrow();
    expect(() => standardBase64("Zh==", "content")).toThrow("padding bits");
  });
  test("Queues preserves bodies and lease receipts without guessing encodings", () => {
    const rows = queueMessages({
      message_backlog_count: 2,
      messages: [
        {
          id: "id",
          lease_id: "lease",
          body: "aGVsbG8=",
          attempts: 3,
          timestamp_ms: 123,
          metadata: { "CF-Content-Type": "text" },
        },
      ],
    });
    expect(rows[0]).toMatchObject({
      body: "aGVsbG8=",
      lease_id: "lease",
      backlog: 2n,
      attempts: 3n,
      timestamp_ms: 123n,
    });
    expect(() => queueMessages({ messages: [{ id: "id", body: "lost receipt" }] })).toThrow("lease");
    expect(queueMessages({ messages: [] })).toEqual([]);
  });
  test("Queues validates documented per-message and batch limits in bytes", () => {
    expect(
      validateMessages([{ body: { event: "e1" } }, { body: "hello", content_type: "text", delay_seconds: 2 }]),
    ).toHaveLength(2);
    expect(() => validateMessages([{ body: [], content_type: "json" }])).toThrow("JSON body");
    expect(() => validateMessages([{ body: "é".repeat(64000), content_type: "text" }])).toThrow("128 KB");
    expect(() => validateMessages(new Array(3).fill({ body: "a".repeat(100000), content_type: "text" }))).toThrow(
      "256 KB",
    );
    expect(() => validateMessages([{ body: "x", content_type: "text", delay_seconds: -1 }])).toThrow();
  });
  test("K2 restricts stream hosts and validates decoded content plus header sizes", () => {
    expect(k2Origin("a".repeat(32))).toBe(`https://${"a".repeat(32)}.k2.cloudflarestorage.com`);
    for (const id of ["a".repeat(31), "A".repeat(32), "a.evil.test"]) expect(() => k2Origin(id)).toThrow();
    expect(validateRecords([{ content: "AP9B", headers: { "event-id": "e1" } }])).toHaveLength(1);
    expect(JSON.stringify(validateRecords(JSON.parse('[{"content":"","headers":{"__proto__":"preserved"}}]')))).toBe(
      '[{"content":"","headers":{"__proto__":"preserved"}}]',
    );
    expect(() => validateRecords([{ content: "", headers: { ["é".repeat(129)]: "x" } }])).toThrow("UTF-8");
    expect(() => validateRecords([{ content: "", headers: { name: 1 } }])).toThrow();
    expect(() => validateRecords([{ content: "", unexpected: true }])).toThrow("only support");
    expect(() => validateRecords([{ content: Buffer.alloc(1_000_001).toString("base64") }])).toThrow("1000000");
  });
  test("K2 batch decoding keeps full-batch acknowledgment boundaries", () => {
    const rows = consumeRows(
      {
        batch_id: "b1",
        leased_until_ms: 1000,
        records: [
          { content: "AP9B", timestamp_ms: 9 },
          { content: "", timestamp_ms: 10, headers: {} },
        ],
      },
      "worker",
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      batch_id: "b1",
      worker_id: "worker",
      record_index: 0n,
      leased_until_ms: 1000n,
      timestamp_ms: 9n,
      content: new Uint8Array([0, 255, 65]),
      headers: null,
    });
    expect(rows[1]).toMatchObject({ batch_id: "b1", record_index: 1n });
    expect(consumeRows({ records: [], batch_id: null, leased_until_ms: null }, "worker")).toEqual([]);
    expect(() => consumeRows({ records: [], batch_id: "live", leased_until_ms: 1000 }, "worker")).toThrow("live lease");
    expect(() =>
      consumeRows({ records: [{ content: "" }], batch_id: null, leased_until_ms: null }, "worker"),
    ).toThrow();
  });
  test("Artifacts preserves immutable identity, parents and pre-epoch timestamps", () => {
    const hash = "1".repeat(40);
    const row = commitRow({
      hash,
      treeHash: "f".repeat(40),
      message: "",
      author: { name: "Ada", email: "" },
      committer: { name: "", email: "" },
      authoredAt: -1,
      committedAt: 0,
      parents: ["2".repeat(40)],
    });
    expect(row).toMatchObject({ hash, authored_at: -1n, committed_at: 0n, parents: ["2".repeat(40)] });
    expect(() => gitHash("HEAD")).toThrow();
    expect(() => gitHash("A".repeat(40))).toThrow();
  });
  test("cursor scans reject an immediate repeat without retaining fetched pages", () => {
    const state = { done: false, cursor: "", offset: 0, page: 1 };
    expect(nextCursor(state, "next")).toBe(true);
    expect(state.cursor).toBe("next");
    expect(() => nextCursor(state, "next")).toThrow("repeated");
    expect(nextCursor(state, "")).toBe(false);
  });
});
