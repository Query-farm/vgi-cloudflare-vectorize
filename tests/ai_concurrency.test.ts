import { expect, test } from "bun:test";
import { concurrentMap } from "../src/services/ai_runtime.ts";

test("paid row execution stops scheduling on failure and drains calls already started", async () => {
  const failure = new Error("upstream rejected row");
  const started: number[] = [];
  const completed: number[] = [];
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const operation = concurrentMap(
    Array.from({ length: 16 }, (_, index) => index),
    async (value) => {
      started.push(value);
      if (value === 0) throw failure;
      await pending;
      completed.push(value);
      return value;
    },
  );
  let settled = false;
  const observed = operation.then(
    () => {
      settled = true;
    },
    (error: unknown) => {
      settled = true;
      return error;
    },
  );
  await Bun.sleep(0);
  expect(started).toEqual([0, 1, 2, 3]);
  expect(settled).toBe(false);
  release?.();
  expect(await observed).toBe(failure);
  expect(completed).toEqual([1, 2, 3]);
  expect(started).toEqual([0, 1, 2, 3]);
});

test("bounded row execution retains input ordering despite asynchronous completion", async () => {
  const completions: number[] = [];
  const values = await concurrentMap([0, 1, 2, 3, 4], async (value) => {
    await Bun.sleep(4 - value);
    completions.push(value);
    return value * 2;
  });
  expect(values).toEqual([0, 2, 4, 6, 8]);
  expect(completions).not.toEqual([0, 1, 2, 3, 4]);
});
