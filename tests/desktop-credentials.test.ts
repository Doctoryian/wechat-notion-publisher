import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import webConfig from "../next.config";
import { GET as getSettings, POST as postSettings } from "../src/app/api/settings/route";
import { closeDbForTest, deleteAiProvider, getAiProviderWithKey, upsertAiProvider } from "../src/lib/db";
import { getDataDir, guardedFetch } from "../src/lib/env-isolation";
import { desktopRequestPolicy as middleware } from "../src/lib/desktop-request-policy";
import { getSecret, saveSecret } from "../src/lib/secret-store";
import { getOrCreateCsrfToken } from "../src/lib/security";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-key-tests-"));
const model = {
  name: "合成 AI 配置",
  baseUrl: "https://provider.invalid/v1",
  kind: "openai_compatible" as const,
  modelId: "test-text-model",
  taskRoles: ["polish"],
};
const initialKey = "isolated-key-fixture-a18b";
const nextKey = "isolated-key-fixture-b27c";
const origin = "http://127.0.0.1:47771";
const session = "isolated-desktop-header-fixture";

function useData(dir: string, desktop: boolean) {
  closeDbForTest();
  process.env.APP_DATA_DIR = path.join(root, dir);
  delete process.env.APP_ISOLATED_TEST;
  delete process.env.APP_DESKTOP_CREDENTIALS_ONLY;
  if (desktop) process.env.APP_DESKTOP_CREDENTIALS_ONLY = "1";
  else process.env.APP_ISOLATED_TEST = "1";
}

after(() => closeDbForTest());

function request(body?: unknown, csrf = true, referer = origin, trusted = true) {
  const headers = new Headers({
    host: "127.0.0.1:47771",
    origin: referer,
    "content-type": "application/json",
  });
  if (csrf) headers.set("x-workbench-csrf", getOrCreateCsrfToken());
  if (trusted) headers.set("x-workbench-preview-session", session);
  return new NextRequest(origin + "/api/settings", {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function expectKey(id: string, expected: string) {
  assert.ok(getAiProviderWithKey(id)?.apiKey === expected, "stored credential did not match fixture");
}

test("AI 密钥更换与删除遇到 SQLite 锁时保持旧凭据与原密钥库；成功后清除旧引用", () => {
  useData("rollback", false);
  const provider = upsertAiProvider({ ...model, apiKey: initialKey });
  const vault = path.join(getDataDir(), "secrets.vault.json");
  const previous = fs.readFileSync(vault);
  const locker = new DatabaseSync(path.join(getDataDir(), "app.db"));
  try {
    locker.exec("BEGIN IMMEDIATE");
    try {
      assert.throws(() => upsertAiProvider({ ...model, id: provider.id, apiKey: nextKey }), /locked/i);
      expectKey(provider.id, initialKey);
      assert.ok(fs.readFileSync(vault).equals(previous), "failed replacement changed the vault");
      assert.throws(() => deleteAiProvider(provider.id), /locked/i);
      expectKey(provider.id, initialKey);
      assert.ok(fs.readFileSync(vault).equals(previous), "failed deletion changed the vault");
    } finally {
      locker.exec("ROLLBACK");
    }
  } finally {
    locker.close();
  }
  upsertAiProvider({ ...model, id: provider.id, apiKey: nextKey });
  expectKey(provider.id, nextKey);
  const parsed = JSON.parse(fs.readFileSync(vault, "utf8"));
  const oldRef = Object.keys(JSON.parse(previous.toString()).entries)[0];
  assert.equal(Object.keys(parsed.entries).length, 1);
  assert.equal(Object.hasOwn(parsed.entries, oldRef), false);
  deleteAiProvider(provider.id);
  assert.equal(getAiProviderWithKey(provider.id), null);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(vault, "utf8")).entries).length, 0);
});

test("桌面设置入口只让受管同源窗口提交 AI 本机配置，脚本令牌和平台操作保持拒绝", async () => {
  useData("policy", true);
  process.env.PORT = "47771";
  process.env.APP_PREVIEW_SESSION = session;
  const allowed = { action: "upsert_ai_provider" };
  assert.equal(middleware(request(allowed)).headers.get("x-middleware-next"), "1");
  assert.equal(middleware(request(allowed, true, "http://127.0.0.1:47772")).status, 403);
  assert.equal(middleware(request(allowed, true, origin, false)).status, 403);
  assert.equal((await postSettings(request(allowed, false))).status, 403);
  for (const action of [
    "rotate_local_api_token", "upsert_wechat", "check_wechat_read", "upsert_notion",
    "delete_wechat", "delete_notion", "revoke_local_api_token",
  ]) {
    assert.equal((await postSettings(request({ action }))).status, 403, action);
  }
  assert.equal((await postSettings(request({ action: "replace_ai_provider_key", id: "ai_missing", apiKey: initialKey }))).status, 404);
});

test("桌面凭据模式独立封锁出站，即使调用者提供 fetch 或打开测试白名单", async () => {
  useData("offline", true);
  process.env.APP_ALLOWED_MOCK_ORIGINS = "http://127.0.0.1:49998";
  let calls = 0;
  const mockFetch = async () => { calls++; return new Response("{}"); };
  for (const url of ["http://127.0.0.1:49998", "https://provider.invalid"]) {
    await assert.rejects(guardedFetch(url, undefined, mockFetch), /离线/);
  }
  assert.equal(calls, 0);
});

test("桌面不接收 Base64 测试库，也不能误启模拟凭据模式", () => {
  useData("old-vault", false);
  const ref = saveSecret(initialKey);
  const vault = path.join(getDataDir(), "secrets.vault.json");
  const before = fs.readFileSync(vault);
  useData("old-vault", true);
  assert.throws(() => getSecret(ref), /凭据库保护模式/);
  assert.throws(() => saveSecret(nextKey), /凭据库保护模式/);
  assert.ok(fs.readFileSync(vault).equals(before));
  process.env.APP_ISOLATED_TEST = "1";
  assert.throws(() => saveSecret(nextKey), /模拟凭据/);
});

test("Windows DPAPI 在桌面精简 PATH 下持久化真实密文，读取端不回显 Key", {
  skip: process.platform !== "win32",
}, async () => {
  useData("real-dpapi", true);
  const oldPath = process.env.Path;
  process.env.Path = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  try {
    const provider = upsertAiProvider({ ...model, apiKey: initialKey });
    const vault = fs.readFileSync(path.join(getDataDir(), "secrets.vault.json"), "utf8");
    assert.equal(JSON.parse(vault).protection, "windows-dpapi");
    assert.equal(vault.includes(initialKey) || vault.includes(Buffer.from(initialKey).toString("base64")), false);
    closeDbForTest();
    expectKey(provider.id, initialKey);
    const publicRead = await getSettings(request());
    const text = await publicRead.text();
    assert.equal(publicRead.status, 200);
    assert.equal(text.includes(initialKey), false);
    const result = JSON.parse(text);
    assert.equal(result.aiProviders[0].hasApiKey, true);
    assert.equal(result.desktopCredentialsOnly, true);
  } finally {
    if (oldPath === undefined) delete process.env.Path;
    else process.env.Path = oldPath;
  }
});



test("普通 Web 构建不启用独立桌面包或桌面凭据入口", async () => {
  useData("normal-web", false);
  assert.equal(webConfig.outputFileTracingRoot, path.resolve(__dirname, ".."));
  assert.equal(webConfig.output, undefined);
  assert.equal(fs.existsSync(path.join(process.cwd(), "src", "middleware.ts")), false);
  const response = await getSettings(request(undefined, true, origin, false));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).desktopCredentialsOnly, false);
});
