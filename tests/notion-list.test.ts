import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyNotionError, readNotionListWithRetry } from "../src/lib/notion";

describe("Notion list read recovery", () => {
  it("retries one transient fetch failure and returns the successful read", async () => {
    let calls = 0;
    const result = await readNotionListWithRetry(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed");
      return ["page"];
    });

    assert.deepEqual(result, ["page"]);
    assert.equal(calls, 2);
  });

  it("does not retry permission or other API errors", async () => {
    const permissionError = Object.assign(new Error("not authorized"), { status: 403 });
    let calls = 0;

    await assert.rejects(
      readNotionListWithRetry(async () => {
        calls += 1;
        throw permissionError;
      }),
      permissionError
    );
    assert.equal(calls, 1);
  });

  it("limits repeated transport failure to two calls and shows actionable copy", async () => {
    let calls = 0;
    await assert.rejects(
      readNotionListWithRetry(async () => {
        calls += 1;
        throw new TypeError("fetch failed");
      }),
      /fetch failed/
    );
    assert.equal(calls, 2);
    assert.equal(
      classifyNotionError(new TypeError("fetch failed")).message,
      "Notion 网络请求失败，请检查网络连接后重试。"
    );
  });
});
