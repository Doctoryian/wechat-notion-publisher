import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { desktopRequestPolicy } from "../src/lib/desktop-request-policy";
import { getEnvFallbackWechatCredentials } from "../src/lib/env-isolation";

const origin = "http://127.0.0.1:47772";
const session = "desktop-product-test-session";

function request(api: string, method = "GET", overrides: Record<string, string> = {}) {
  return new NextRequest(origin + api, {
    method,
    headers: {
      host: "127.0.0.1:47772",
      origin,
      "x-workbench-preview-session": session,
      ...overrides,
    },
  });
}

test("the managed product opens only the workbench operations, not the script API", (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, PORT: "47772", APP_PREVIEW_SESSION: session, APP_DESKTOP_PRODUCT: "1" };
  delete process.env.APP_DESKTOP_CREDENTIALS_ONLY;

  for (const route of ["/api/settings", "/api/notion", "/api/ai", "/api/ai/apply", "/api/publish", "/api/themes"]) {
    assert.equal(desktopRequestPolicy(request(route, "POST")).headers.get("x-middleware-next"), "1", route);
  }
  assert.equal(desktopRequestPolicy(request("/api/wechat/drafts")).headers.get("x-middleware-next"), "1");
  for (const route of ["/api/v1/publish", "/api/publish/send", "/api/unknown"]) {
    assert.equal(desktopRequestPolicy(request(route, "POST")).status, 403, route);
  }
  assert.equal(desktopRequestPolicy(request("/api/settings", "POST", { origin: "http://127.0.0.1:47773" })).status, 403);
  assert.equal(desktopRequestPolicy(request("/api/wechat/drafts", "GET", { "x-workbench-preview-session": "" })).status, 403);
  assert.equal(desktopRequestPolicy(request("/api/ai", "POST", { host: "other.invalid" })).status, 403);

  process.env.APP_DESKTOP_CREDENTIALS_ONLY = "1";
  assert.equal(desktopRequestPolicy(request("/api/ai", "POST")).status, 403, "offline preview takes precedence");
  assert.equal(desktopRequestPolicy(request("/api/wechat/drafts")).status, 403);
});

test("product mode does not import surrounding WeChat credentials", (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, APP_DESKTOP_PRODUCT: "1", WECHAT_APPID: "synthetic-app", WECHAT_APPSECRET: "synthetic-secret" };
  delete process.env.APP_ISOLATED_TEST;
  delete process.env.APP_DESKTOP_CREDENTIALS_ONLY;
  assert.equal(getEnvFallbackWechatCredentials(), null);
  delete process.env.APP_DESKTOP_PRODUCT;
  assert.deepEqual(getEnvFallbackWechatCredentials(), { appId: "synthetic-app", appSecret: "synthetic-secret" });
});
