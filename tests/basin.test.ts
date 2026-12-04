import { expect, test } from "bun:test";
import { basinSelect, validateJsonNumbers, validateStreamRecord, validateStreamValue } from "../src/services/basin.ts";

test("Basin preserves wide numeric values at the SQL JSON boundary", () => {
  expect(basinSelect({ name: "n", type: "BIGINT" })).toBe('CAST("n" AS VARCHAR) AS "n"');
  expect(basinSelect({ name: "decimal", type: "VARCHAR" })).toBe('CAST("decimal" AS VARCHAR) AS "decimal"');
});
test("structured ingest checks required, nested, range and unknown fields before sending", () => {
  const fields = [
    { name: "id", type: "int64", required: true },
    {
      name: "profile",
      type: "struct",
      fields: [{ name: "tags", type: "list", items: { type: "string", required: true } }],
    },
  ];
  expect(() => validateStreamRecord({ id: 42, profile: { tags: ["a", "b"] } }, fields)).not.toThrow();
  for (const record of [
    {},
    { id: null },
    { id: "42" },
    { id: 9007199254740992 },
    { id: 42, extra: true },
    { id: 42, profile: { tags: [1] } },
  ])
    expect(() => validateStreamRecord(record, fields)).toThrow();
});
test("stream timestamps, blobs and unknown future types fail safely", () => {
  expect(() => validateStreamValue("2026-12-04T13:20:00Z", { type: "timestamp" }, "t")).not.toThrow();
  expect(() => validateStreamValue("not-a-date", { type: "timestamp" }, "t")).toThrow();
  expect(() => validateStreamValue("2026-02-30T13:20:00Z", { type: "timestamp" }, "t")).toThrow();
  expect(() => validateStreamValue("2026-12-04T24:00:00Z", { type: "timestamp" }, "t")).toThrow();
  expect(() => validateStreamValue("AAE=", { type: "binary" }, "b")).not.toThrow();
  expect(() => validateStreamValue("AAA", { type: "binary" }, "b")).toThrow();
  expect(() => validateStreamValue("value", { type: "future" }, "f")).toThrow("Unsupported");
});
test("nested unstructured JSON cannot silently lose large integers", () => {
  expect(() => validateJsonNumbers({ deep: [JSON.parse("9007199254740993")] })).toThrow("safe range");
  expect(() => validateJsonNumbers({ value: 5.5, deep: [null, "text"] })).not.toThrow();
});
