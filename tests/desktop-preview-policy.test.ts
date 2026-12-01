import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { desktopRequestPolicy as middleware } from "../src/lib/desktop-request-policy";

test("desktop proof allows local drafts only from the managed session", () => {
  process.env.PORT = "47771";
  const origin = "http://127.0.0.1:47771";
  const session = "synthetic-desktop-policy-fixture";
  function req(path: string, method = "GET", present = true, caller = origin) {
    const headers = new Headers({ host: "127.0.0.1:47771", origin: caller });
    if (present) headers.set("x-workbench-preview-session", session);
    return new NextRequest(origin + path, { method, headers });
  }
  delete process.env.APP_PREVIEW_SESSION;
  assert.equal(middleware(req("/api/drafts")).status, 403);
  process.env.APP_PREVIEW_SESSION = session;
  assert.equal(middleware(req("/api/drafts", "GET", false)).status, 403);
  assert.equal(middleware(req("/api/drafts", "POST", true, "http://127.0.0.1:47772")).status, 403);
  assert.equal(middleware(req("/api/drafts", "POST")).headers.get("x-middleware-next"), "1");
  assert.equal(middleware(req("/api/drafts/draft_fixture", "PATCH")).headers.get("x-middleware-next"), "1");
  assert.equal(middleware(req("/api/assets/asset_fixture")).headers.get("x-middleware-next"), "1");
  for (const path of ["/api/settings", "/api/ai", "/api/notion", "/api/publish", "/api/v1/publish"]) {
    assert.equal(middleware(req(path, "POST")).status, 403, path);
  }
});
