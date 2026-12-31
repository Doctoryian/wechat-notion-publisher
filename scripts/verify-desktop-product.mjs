import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CdpClient, buildCleanIsolatedEnv, findChromeBinary, getFreePort, startMockPlatformServer } from "./verify-a1-browser.mjs";
import { verifyDesktopUi } from "./verify-desktop-ui.mjs";
import { verifyPublicPaths } from "./desktop-package-check.mjs";

const managedHeader = "x-workbench-preview-session";
const guard = fileURLToPath(new URL("../desktop/build-network-guard.cjs", import.meta.url));

function launch(program, args, cwd, env, log) {
  const fd = fs.openSync(log, "wx");
  let child;
  try {
    child = spawn(program, args, { cwd, env, windowsHide: true, stdio: ["ignore", fd, fd] });
  } finally {
    fs.closeSync(fd);
  }
  const run = { child, log, error: null };
  child.once("error", (error) => { run.error = error; });
  run.closed = new Promise((resolve) => child.once("close", () => resolve(true)));
  return run;
}

async function stop(run) {
  if (run.child.pid && run.child.exitCode === null && run.child.signalCode === null) run.child.kill();
  if (!(await Promise.race([run.closed, delay(6000, false, { ref: false })]))) {
    throw new Error("Owned test process did not close: " + run.log);
  }
}

async function ready(run, url, headers) {
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    if (run.error || run.child.exitCode !== null || run.child.signalCode !== null) {
      throw new Error("Owned test process failed: " + run.log, { cause: run.error });
    }
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(1200), redirect: "error" });
      if (res.ok) return await res.json();
    } catch (error) {
      if (!["TypeError", "TimeoutError"].includes(error.name)) throw error;
    }
    await delay(120);
  }
  throw new Error("Owned test process did not become ready: " + run.log);
}

function isolatedEnv(dir, overrides) {
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  return buildCleanIsolatedEnv({
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home,
    ...overrides,
  });
}

async function verifyManualDraftRead({ origin, managed, dir, mock, resources }) {
  const port = await getFreePort();
  // Keep Windows known-folder resolution intact; Chrome uses it to distinguish this fresh profile from the default.
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wx-product-cdp-"));
  const run = launch(findChromeBinary(), [
    "--headless=new", "--disable-gpu", "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--no-first-run", "--no-default-browser-check", "--disable-default-apps", "--proxy-server=http://127.0.0.1:1",
    "--proxy-bypass-list=127.0.0.1", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "about:blank",
  ], profile, buildCleanIsolatedEnv({ TEMP: profile, TMP: profile }), path.join(dir, "browser.log"));
  let cdp;
  let blocked = 0;
  let interceptError;
  try {
    const pages = await ready(run, "http://127.0.0.1:" + port + "/json/list");
    const ws = new URL(pages.find((page) => page.type === "page").webSocketDebuggerUrl);
    assert.equal(ws.origin, "ws://127.0.0.1:" + port);
    cdp = await CdpClient.connect(ws.href);
    cdp.on("Fetch.requestPaused", ({ requestId, request }) => {
      const local = new URL(request.url).origin === origin;
      if (!local) blocked++;
      void cdp.send(local ? "Fetch.continueRequest" : "Fetch.failRequest",
        local ? { requestId } : { requestId, errorReason: "BlockedByClient" })
        .catch((error) => { interceptError ??= error; });
    });
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "http*" }] });
    await cdp.send("Network.enable");
    await cdp.send("Network.setExtraHTTPHeaders", { headers: managed });
    await cdp.send("Page.enable");
    await cdp.goto(origin + "/drafts?tab=wechat");
    const refresh = "Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '刷新' && !b.disabled)";
    await cdp.waitFor(refresh, 12000, "待手动刷新的草稿箱");
    assert.equal(mock.stats.draftListCalls, 0, "opening the WeChat tab must not call the provider");
    await cdp.evalJs(refresh + ".click(); true");
    await cdp.waitFor("document.body.innerText.includes('当前共 0 条')", 12000, "显式刷新读取完成");
    assert.equal(mock.stats.draftListCalls, 1);
    await cdp.goto(origin + "/settings");
    await cdp.waitFor("document.body.innerText.includes('合成公众号')", 12000, "桌面连接设置加载");
    assert.equal(await cdp.evalJs("document.body.innerText.includes('OpenCode / 本地脚本 API')"), false);
    assert.equal(await cdp.evalJs("Boolean(document.querySelector('[data-testid=desktop-settings]') || window.workbenchDesktop)"), false);
    await verifyDesktopUi({ cdp, dir, resources, origin });
    if (interceptError) throw interceptError;
    assert.equal(blocked, 0, "browser must not issue non-loopback requests");
  } finally {
    cdp?.close();
    await stop(run);
  }
}

async function withRuntime({ node, service, dir, product, mock }, check) {
  const port = await getFreePort();
  const origin = "http://127.0.0.1:" + port;
  const managed = { [managedHeader]: randomBytes(32).toString("hex") };
  const env = isolatedEnv(dir, {
    NODE_ENV: "production", HOSTNAME: "127.0.0.1", PORT: String(port), NEXT_TELEMETRY_DISABLED: "1",
    APP_DATA_DIR: path.join(dir, "data"), APP_PREVIEW_SESSION: managed[managedHeader],
    AUDIT_LOCAL_ORIGINS: origin,
    ...(product ? {
      APP_DESKTOP_PRODUCT: "1", APP_ISOLATED_TEST: "1", APP_ALLOWED_MOCK_ORIGINS: mock.origin,
      APP_MOCK_NOTION_BASE_URL: mock.origin, APP_MOCK_WECHAT_BASE_URL: mock.origin,
    } : { APP_DESKTOP_CREDENTIALS_ONLY: "1" }),
  });
  const run = launch(node, ["--require", guard, path.join(service, "server.js")], service, env, path.join(dir, "server.log"));
  try {
    const state = await ready(run, origin + "/api/session", managed);
    assert.equal(state.desktopProduct, product);
    assert.equal(state.desktopCredentialsOnly, !product);
    assert.equal(state.isolatedTestMode, product);
    assert.equal(typeof state.csrfToken, "string");
    const csrf = { "x-workbench-csrf": state.csrfToken };
    const http = (url, init = {}) => fetch(origin + url, { redirect: "error", signal: AbortSignal.timeout(15000), ...init });
    const read = (url) => http(url, { headers: { ...managed, ...csrf } });
    const post = (url, body, headers = {}) => http(url, {
      method: "POST", body: JSON.stringify(body),
      headers: { ...managed, ...csrf, origin, "content-type": "application/json", ...headers },
    });
    await check({ origin, managed, http, read, post });
  } finally {
    await stop(run);
  }
}

async function json(res, expected) {
  assert.equal(res.status, expected, new URL(res.url).pathname);
  return res.json();
}

async function main() {
  const input = process.argv[2];
  if (process.argv.length !== 3 || !input || !path.isAbsolute(input)) {
    throw new Error("Pass the absolute STAGING directory of the local desktop candidate build.");
  }
  const work = fs.realpathSync(input);
  const resources = path.join(work, "dist", "win-unpacked", "resources");
  const inventory = () => fs.readdirSync(resources, { recursive: true }).sort();
  const before = inventory();
  const service = path.join(resources, "workbench");
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const scanned = verifyPublicPaths(resources, [path.resolve(repo), process.env.USERPROFILE]);
  console.log(`PACKAGED PATH PASS files=${scanned}`);
  const node = path.join(resources, "node", "node.exe");
  assert.ok(fs.statSync(path.join(service, "server.js")).isFile() && fs.statSync(node).isFile());
  const notice = "THIRD_PARTY_NOTICES.txt";
  assert.deepEqual(fs.readFileSync(path.join(service, notice)), fs.readFileSync(new URL("../" + notice, import.meta.url)));
  assert.ok(!fs.existsSync(path.join(resources, "elevate.exe")));
  assert.ok(!fs.existsSync(path.join(service, "node_modules", "sharp")));
  const img = path.join(service, "node_modules", "@img");
  assert.ok(!fs.existsSync(img) || !fs.readdirSync(img).some((name) => name.startsWith("sharp-")));
  const dir = fs.mkdtempSync(path.join(work, "product-verification-"));
  console.log("PRODUCT_VERIFICATION=" + dir);
  const mock = await startMockPlatformServer();
  const checks = [];
  function passed(check) { checks.push(check); console.log("PASS " + check); }
  try {
    await withRuntime({ node, service, dir: path.join(dir, "preview"), product: false, mock }, async ({ read, post }) => {
      assert.ok((await read("/api/settings")).ok);
      for (const api of ["/api/notion", "/api/ai", "/api/publish", "/api/v1/render"]) assert.equal((await post(api, {})).status, 403);
      assert.equal((await post("/api/settings", { action: "upsert_wechat" })).status, 403);
      assert.equal((await read("/api/wechat/drafts")).status, 403);
      assert.deepEqual(Object.values(mock.stats), Object.values(mock.stats).map(() => 0));
      passed("same packaged service keeps preview offline");
    });
    await withRuntime({ node, service, dir: path.join(dir, "product"), product: true, mock }, async ({ origin, managed, http, read, post }) => {
      assert.equal((await http("/api/settings")).status, 403);
      assert.equal((await post("/api/ai", {}, { origin: "http://127.0.0.1:1" })).status, 403);
      assert.equal((await post("/api/notion", {}, { "x-workbench-csrf": "" })).status, 403);
      assert.equal((await post("/api/v1/render", {})).status, 403);
      assert.equal((await post("/api/settings", { action: "rotate_local_api_token" })).status, 403);
      passed("session, exact origin, CSRF and disabled script API");

      const settings = (body) => post("/api/settings", body).then((res) => json(res, 200));
      const baseUrl = mock.origin + "/v1";
      const { account } = await settings({ action: "upsert_wechat", name: "合成公众号", appId: "wx_a1_synthetic_001",
        appSecret: "desktop-fixture-app-secret", isDefault: true });
      const { source } = await settings({ action: "upsert_notion", name: "合成 Notion", token: "ntn_desktop_fixture_only",
        dataSourceId: "ds_mock_a1_001", fieldMapping: { titleProperty: "Name", statusProperty: "Status", statusPropertyType: "status" },
        writebackEnabled: true, targetStatusValue: "已入草稿箱" });
      const { provider } = await settings({ action: "upsert_ai_provider", name: "合成 AI", kind: "openai_compatible",
        baseUrl, modelId: "mock-a1-editor", taskRoles: ["polish"], apiKey: "sk-desktop-fixture-only" });
      const publicReply = await json(await read("/api/settings"), 200);
      assert.equal(publicReply.desktopProduct, true);
      assert.equal(publicReply.hasLocalApiToken, false);
      assert.ok(publicReply.wechatAccounts.some((item) => item.id === account.id));
      const publicView = JSON.stringify(publicReply);
      assert.ok(!["desktop-fixture-app-secret", "ntn_desktop_fixture_only", "sk-desktop-fixture-only"].some((fixture) => publicView.includes(fixture)));
      assert.ok(Object.values(mock.stats).every((count) => count === 0), "saving settings must not contact providers");
      passed("synthetic settings saved without secret echo or provider calls");

      const library = (action, fields = {}) => post("/api/drafts", { action, ...fields }).then((res) => json(res, 200));
      assert.equal((await post("/api/drafts", { action: "restore_backup" }, { "x-workbench-csrf": "" })).status, 403);
      assert.equal((await post("/api/settings", { action: "check_notion_read", sourceId: source.id },
        { origin: "http://127.0.0.1:1" })).status, 403);
      assert.equal(mock.notionQuerySizes.length, 0);
      assert.deepEqual(await settings({ action: "check_notion_read", sourceId: source.id }), { readable: true });
      assert.deepEqual(mock.notionQuerySizes, [1]);
      assert.equal((await library("list_summaries")).total, 0);
      const preferences = await settings({ action: "update_preferences", patch: { pageSize: 5 } });
      assert.equal(preferences.creatorPreferences.pageSize, 5);
      passed("managed connection check reads one page without importing; invalid session requests blocked");

      assert.equal((await http("/api/wechat/drafts?accountId=" + account.id, { headers: managed })).status, 403);
      await verifyManualDraftRead({ origin, managed, dir, mock, resources });
      passed("real browser: WeChat loads only on refresh, script controls hidden");

      const listing = await json(await post("/api/notion", { action: "list_database", sourceId: source.id }), 200);
      assert.equal(listing.items.length, 1);
      const { draft } = await json(await post("/api/notion", { action: "import_page", sourceId: source.id,
        pageUrlOrId: listing.items[0].pageId, fromDatabase: true }), 201);
      assert.ok(draft.markdown.includes("模拟 Notion 单页导入") && draft.coverAssetId);
      const cover = await read("/api/assets/" + encodeURIComponent(draft.coverAssetId));
      assert.equal(cover.status, 200);
      assert.match(cover.headers.get("content-type"), /^image\//);
      assert.ok((await cover.arrayBuffer()).byteLength > 0);
      assert.equal((await read("/_next/image?url=%2Fapi%2Fassets%2Fcover&w=640&q=75")).status, 404);
      passed("Notion import persisted a readable local cover without the Next image optimizer");

      const duplicate = await json(await post("/api/notion", { action: "import_page", sourceId: source.id,
        pageUrlOrId: listing.items[0].pageId, fromDatabase: true }), 409);
      assert.equal(duplicate.existingDraft.id, draft.id);
      const { items } = await library("list_summaries", { recent: true, pageSize: 6 });
      assert.equal(items.length, 1);
      assert.equal("markdown" in items[0], false);
      const media = await json(await post("/api/assets", { action: "list", page: 1 }), 200);
      assert.ok(media.items.some((item) => item.id === draft.coverAssetId));
      const { archive } = await library("export_archive");
      assert.equal(archive.articles.length, 1);
      assert.doesNotMatch(JSON.stringify(archive), /desktop-fixture-app-secret|ntn_desktop_fixture_only|sk-desktop-fixture-only/);
      const restored = await library("restore_archive", { archive });
      const copy = (await json(await read("/api/drafts/" + restored.firstId), 200)).draft;
      assert.equal(copy.sourceType, "local");
      assert.equal(copy.sourceRef, null);
      assert.notEqual(copy.coverAssetId, draft.coverAssetId);
      await library("manage", { operation: "trash", items: [{ id: copy.id, revision: copy.revision }] });
      const bin = await library("list_summaries", { trash: true });
      assert.equal(bin.trashCount, 1);
      await library("manage", { operation: "restore", items: bin.items });
      assert.equal((await library("list_summaries")).total, 2);
      passed("packaged duplicate prevention, summaries, local media, detached archive restore and recycle bin");

      const { candidate } = await json(await post("/api/ai", { draftId: draft.id, expectedRevision: draft.revision,
        providerId: provider.id, taskType: "polish" }), 200);
      assert.equal(candidate.baseRevision, draft.revision);
      assert.ok(candidate.polishedMarkdown.includes("AI 润色候选"));
      assert.equal(mock.stats.aiCalls, 1);
      const stored = await json(await read("/api/drafts/" + draft.id), 200);
      assert.equal(stored.draft.markdown, draft.markdown);
      passed("explicit AI request returned a candidate without overwriting the source");

      const prepared = await json(await post("/api/publish", { action: "prepare", draftId: draft.id,
        expectedRevision: draft.revision, accountId: account.id }), 200);
      assert.deepEqual(prepared.validationErrors, []);
      assert.equal(prepared.operation.status, "pending_confirm");
      const writes = () => [mock.stats.coverUploadCalls, mock.stats.draftAddCalls, mock.stats.notionWritebackCalls];
      assert.deepEqual(writes(), [0, 0, 0]);
      const confirmation = { action: "execute", operationId: prepared.operation.operationId };
      const sent = await json(await post("/api/publish", confirmation), 200);
      assert.equal(sent.operation.status, "completed");
      assert.ok(sent.operation.wechatDraftId);
      assert.deepEqual(writes(), [1, 1, 1]);
      const repeated = await json(await post("/api/publish", confirmation), 200);
      assert.equal(repeated.duplicate, true);
      assert.deepEqual(writes(), [1, 1, 1]);
      const history = await json(await read("/api/publish?view=activity"), 200);
      assert.equal(history.total, 1);
      assert.equal(history.items[0].status, "completed");
      assert.equal("snapshot" in history.items[0], false);
      passed("zero writes before confirmation, one draft/writeback after, replays do not write");
    });
    assert.deepEqual(inventory(), before, "desktop usage must not add caches inside the installation");
    passed("program file inventory unchanged after runtime and browser lifecycle");
    const report = { status: "passed", checks, simulated: true, providerCounts: mock.stats };
    fs.writeFileSync(path.join(dir, "product-result.json"), JSON.stringify(report, null, 2), { flag: "wx" });
    console.log(JSON.stringify(report));
  } finally {
    await new Promise((resolve, reject) => mock.server.close((error) => error ? reject(error) : resolve()));
  }
}

main().catch((error) => {
  console.error("DESKTOP_PRODUCT_VERIFY_FAILED:", error);
  process.exitCode = 1;
});
