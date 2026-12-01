"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash, randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const digest = (data) => createHash("sha256").update(data).digest("hex");
const makeFixture = () => "desktop-credential-probe-" + randomBytes(24).toString("hex");
const settings = "/api/settings";

function systemEnv() {
  return Object.fromEntries(["SystemRoot", "windir", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"]
    .flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
}

function execute(executable, args, env) {
  return execFileSync(executable, args, {
    env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 12000, windowsHide: true,
  }).trim();
}

function dbProbe(ctx, code, args = [], write = false) {
  const db = path.join(ctx.smokeRoot, "data", "app.db");
  if (!fs.existsSync(db)) throw new Error("fixture DB is missing");
  const script = "const {DatabaseSync}=require('node:sqlite');" +
    "const db=new DatabaseSync(process.argv[1],{readOnly:" + !write + "});" +
    "try{" + code + "}finally{db.close()}";
  return execute(ctx.executable, ["-e", script, db, ...args], systemEnv());
}

function readVault(ctx) {
  const raw = fs.readFileSync(path.join(ctx.smokeRoot, "data", "secrets.vault.json"), "utf8");
  const parsed = JSON.parse(raw);
  assert.equal(parsed.protection, "windows-dpapi", "expected Windows DPAPI, not a test vault");
  return { raw, entries: parsed.entries };
}

function verifyKeyDigest(ctx, providerId, expectedHash) {
  const ref = dbProbe(ctx, "const row=db.prepare('SELECT secret_ref FROM ai_providers WHERE id=?').get(process.argv[2]); process.stdout.write(row?.secret_ref||'');", [providerId]);
  assert.ok(/^sec_[a-f0-9]{24}$/.test(ref), "missing encrypted credential reference");
  const { entries } = readVault(ctx);
  assert.ok(typeof entries[ref] === "string" && entries[ref], "missing DPAPI blob");
  const root = process.env.SystemRoot || process.env.windir;
  assert.ok(root && path.isAbsolute(root), "missing Windows path");
  const ps = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = [
    "$ErrorActionPreference = 'Stop';",
    "Add-Type -AssemblyName System.Security;",
    "$clear = [System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($env:DPAPI_INPUT), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
    "$hasher = [System.Security.Cryptography.SHA256]::Create();",
    "[BitConverter]::ToString($hasher.ComputeHash($clear)).Replace('-','').ToLowerInvariant();",
  ].join(" ");
  const actualHash = execute(ps, ["-NoProfile", "-NonInteractive", "-Command", command], {
    ...systemEnv(), DPAPI_INPUT: entries[ref],
  });
  assert.ok(actualHash === expectedHash, "native DPAPI did not recover the expected fixture");
  return ref;
}

function assertNoFixtureInFiles(ctx, keys) {
  for (const name of ["app.db", "app.db-wal", "app.db-shm", "secrets.vault.json"]) {
    const file = path.join(ctx.smokeRoot, "data", name);
    if (!fs.existsSync(file)) continue;
    const bytes = fs.readFileSync(file);
    for (const key of keys) {
      assert.ok(!bytes.includes(key) && !bytes.includes(Buffer.from(key).toString("base64")), "fixture leaked into " + name);
    }
  }
}

function ui(ctx, expression) {
  return ctx.window.webContents.executeJavaScript(expression);
}

async function tap(ctx, selector) {
  const node = "document.querySelector(" + JSON.stringify(selector) + ")";
  await ctx.waitFor(() => ui(ctx, "Boolean(" + node + " && !" + node + ".disabled)"), "可用控件：" + selector);
  await ui(ctx, node + ".click()");
}

async function fillKey(ctx, selector, key) {
  const node = "document.querySelector(" + JSON.stringify(selector) + ")";
  await ctx.waitFor(() => ui(ctx, "Boolean(" + node + " && !" + node + ".disabled)"), "可用的 Key 输入框");
  await ui(ctx, node + ".focus()");
  await ctx.window.webContents.insertText(key);
  await ctx.waitFor(() => ui(ctx, node + "?.type === 'password' && " + node + ".value.length === " + key.length), "密码框已输入合成值");
}

async function list(ctx) {
  const result = await ctx.rendererJson(settings);
  assert.equal(result.status, 200, "settings read failed");
  assert.equal(result.data.desktopCredentialsOnly, true);
  return result.data.aiProviders;
}

async function openSettings(ctx) {
  await ctx.window.loadURL(ctx.origin + "/settings");
  await ctx.waitFor(() => ui(ctx, "Boolean(document.querySelector('[data-testid=desktop-ai-settings]'))"), "桌面离线设置已载入");
  assert.ok(await ui(ctx, "!document.querySelector('#wechat-title,#notion-title') && !document.body.innerText.includes('OpenCode / 本地脚本 API')"), "platform panels must be hidden");
}

async function first(ctx) {
  await openSettings(ctx);
  const firstKey = makeFixture();
  await fillKey(ctx, "[data-testid=ai-add-key]", firstKey);
  await tap(ctx, "[data-testid=ai-add-config]");
  const provider = await ctx.waitFor(async () => (await list(ctx)).find((entry) => entry.hasApiKey), "UI 新建的 AI 配置显示已配置");
  await ctx.waitFor(() => ui(ctx, "document.querySelector('[data-testid=ai-add-key]')?.value === ''"), "保存后清空密码框");
  assert.ok(!(JSON.stringify(await list(ctx))).includes(firstKey), "settings read disclosed the fixture");
  const initialRef = verifyKeyDigest(ctx, provider.id, digest(firstKey));
  assertNoFixtureInFiles(ctx, [firstKey]);
  ctx.evidence.checked.push("settings-ui-saves-dpapi-ciphertext-without-key-echo");

  const failedKey = makeFixture();
  const originalVault = readVault(ctx).raw;
  dbProbe(ctx, "db.exec(\"CREATE TRIGGER desktop_probe_refusal BEFORE UPDATE ON ai_providers BEGIN SELECT RAISE(ABORT, 'isolated desktop probe'); END\");", [], true);
  try {
    const denied = await ctx.rendererJson(settings, "POST", { action: "replace_ai_provider_key", id: provider.id, apiKey: failedKey });
    assert.equal(denied.status, 400, "forced SQLite write failure must not be reported as success");
    assert.ok(!JSON.stringify(denied.data).includes(failedKey), "failure disclosed a credential");
    assert.ok(readVault(ctx).raw === originalVault, "failed replacement changed the vault");
    assert.equal(verifyKeyDigest(ctx, provider.id, digest(firstKey)), initialRef);
  } finally {
    dbProbe(ctx, "db.exec('DROP TRIGGER desktop_probe_refusal');", [], true);
  }
  ctx.evidence.checked.push("sqlite-write-failure-preserves-old-dpapi-key-and-removes-staged-key");

  const rotated = makeFixture();
  await tap(ctx, "[data-testid=replace-ai-key-trigger]");
  await fillKey(ctx, "[data-testid=replace-ai-key-form] input[name=apiKey]", rotated);
  await tap(ctx, "[data-testid=replace-ai-key-form] button[type=submit]");
  await ctx.waitFor(() => ui(ctx, "document.querySelector('[data-testid=settings-notice]')?.innerText.includes('新密钥已加密保存')"), "UI 已确认换密");
  const after = (await list(ctx)).find((entry) => entry.id === provider.id);
  assert.equal(after?.modelId, provider.modelId, "rotation changed model configuration");
  const replacedRef = verifyKeyDigest(ctx, provider.id, digest(rotated));
  assert.notEqual(replacedRef, initialRef);
  const { entries } = readVault(ctx);
  assert.equal(Object.keys(entries).length, 1);
  assert.equal(Object.hasOwn(entries, initialRef), false);
  assertNoFixtureInFiles(ctx, [firstKey, failedKey, rotated]);
  assert.ok(!JSON.stringify(after).includes(rotated), "settings read disclosed rotated fixture");
  fs.writeFileSync(path.join(ctx.smokeRoot, "verification-digest.json"),
    JSON.stringify({ providerId: provider.id, keyDigest: digest(rotated) }), { flag: "wx" });
  ctx.evidence.checked.push("ui-rotation-cleans-old-key-and-keeps-model-settings");
}

async function reopened(ctx) {
  const expected = JSON.parse(fs.readFileSync(path.join(ctx.smokeRoot, "verification-digest.json"), "utf8"));
  await openSettings(ctx);
  const provider = (await list(ctx)).find((entry) => entry.id === expected.providerId);
  assert.equal(provider?.hasApiKey, true);
  await ctx.waitFor(() => ui(ctx, "document.body.innerText.includes('已配置密钥')"), "重启后 UI 显示密钥已配置");
  verifyKeyDigest(ctx, expected.providerId, expected.keyDigest);
  ctx.evidence.checked.push("fresh-desktop-process-decrypts-same-dpapi-key");

  const label = "移除 " + provider.name;
  await tap(ctx, "button[aria-label=" + JSON.stringify(label) + "]");
  await ctx.waitFor(() => ui(ctx, "Boolean(document.querySelector('dialog[open]'))"), "移除本机连接确认");
  await ui(ctx, "Array.from(document.querySelectorAll('dialog[open] button')).find(b=>b.textContent.trim()==='确认移除')?.click()");
  await ctx.waitFor(async () => (await list(ctx)).length === 0, "UI 删除配置已提交");
  assert.equal(Object.keys(readVault(ctx).entries).length, 0);
  ctx.evidence.checked.push("ui-deletion-removes-dpapi-key-and-config");
}

module.exports = { first, reopened };
