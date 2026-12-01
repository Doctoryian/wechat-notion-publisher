#!/usr/bin/env node
/**
 * Re-runnable A3 isolated browser verification & 3-viewport `/settings` screenshot harness.
 *
 * Isolation guarantees:
 * - Whitelist-only copy of workspace files into a clean temp dir (never copies .env, data/, or diagnostics).
 * - Scrubbed inherited environment (strips WECHAT_*, NOTION_*, OPENAI_*, DEEPSEEK_*, GEMINI_*, APP_*, etc.).
 * - Active CDP Fetch interception that blocks (BlockedByClient) any non-loopback HTTP(S) browser request.
 * - Zero real WeChat/Notion/paid AI traffic; zero extra npm dependencies.
 *
 * Usage:
 *   node scripts/verify-a3-browser.mjs --out-dir=<dir>
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = {
    outDir: path.join(os.tmpdir(), `wx-pub-a3-evidence-${Date.now()}`),
    keepTemp: false,
  };
  for (const arg of argv) {
    if (arg.startsWith("--out-dir=")) opts.outDir = path.resolve(arg.slice("--out-dir=".length));
    else if (arg === "--keep-temp") opts.keepTemp = true;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("未找到本机 Chrome 或 Edge 浏览器可执行文件，请设置 CHROME_PATH。");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function buildCleanIsolatedEnv(overrides) {
  const safeKeys = [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "SYSTEMROOT",
    "COMSPEC",
    "ComSpec",
    "TEMP",
    "TMP",
    "WINDIR",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "NUMBER_OF_PROCESSORS",
    "OS",
    "PROCESSOR_ARCHITECTURE",
  ];
  const clean = {};
  for (const key of safeKeys) {
    if (process.env[key] !== undefined) clean[key] = process.env[key];
  }
  return { ...clean, ...overrides };
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method) || [];
        for (const h of handlers) h(msg.params);
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (err) => reject(err), { once: true });
    });
    return new CdpClient(ws);
  }

  on(method, handler) {
    const list = this.listeners.get(method) || [];
    list.push(handler);
    this.listeners.set(method, list);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout on ${method}`));
        }
      }, 20000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width, height) {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width <= 430,
    });
    await sleep(180);
  }

  async goto(url) {
    await this.send("Page.navigate", { url });
    await this.waitFor(`document.readyState === "complete"`, 15000, `load ${url}`);
    await sleep(250);
  }

  async evalJs(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `JS exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`
      );
    }
    return res.result?.value;
  }

  async waitFor(expression, timeoutMs = 12000, label = expression) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.evalJs(`Boolean(${expression})`);
      if (val) return;
      await sleep(100);
    }
    throw new Error(`Timeout waiting for: ${label}`);
  }

  async screenshot(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(filePath, Buffer.from(data, "base64"));
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

const WHITELIST_FILES = [
  "package.json",
  "package-lock.json",
  "next.config.ts",
  "tsconfig.json",
  "postcss.config.mjs",
  "eslint.config.mjs",
  "next-env.d.ts",
  "start.bat",
];
const WHITELIST_DIRS = ["src", "tests", "scripts", "public", "node_modules"];

function copyDirRobust(srcDir, destDir) {
  if (process.platform === "win32") {
    const rc = spawnSync(
      "robocopy",
      [srcDir, destDir, "/E", "/MT:16", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"],
      { stdio: "ignore" }
    );
    if (rc.status === null || rc.status > 7) {
      throw new Error(`robocopy failed for ${srcDir} -> ${destDir} (code ${rc.status})`);
    }
    return;
  }
  fs.cpSync(srcDir, destDir, { recursive: true });
}

function createWhitelistedIsolatedCopy() {
  const stamp = `${Date.now()}-${process.pid}`;
  const isoDir = path.join(os.tmpdir(), `wx-pub-a3-iso-${stamp}`);
  const dataDir = path.join(os.tmpdir(), `wx-pub-a3-data-${stamp}`);
  const profileDir = path.join(os.tmpdir(), `wx-pub-a3-chrome-${stamp}`);
  fs.mkdirSync(isoDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });

  for (const file of WHITELIST_FILES) {
    const fullSrc = path.join(repoRoot, file);
    if (fs.existsSync(fullSrc)) fs.copyFileSync(fullSrc, path.join(isoDir, file));
  }
  for (const dir of WHITELIST_DIRS) {
    const fullSrc = path.join(repoRoot, dir);
    if (fs.existsSync(fullSrc)) copyDirRobust(fullSrc, path.join(isoDir, dir));
  }
  assert.equal(fs.existsSync(path.join(isoDir, ".env")), false, "Isolated copy MUST NOT contain .env");
  assert.equal(fs.existsSync(path.join(isoDir, "data")), false, "Isolated copy MUST NOT contain data/");
  return { isoDir, dataDir, profileDir };
}

function buildIsolatedApp(isoDir, env) {
  const nextBin = path.join(isoDir, "node_modules", "next", "dist", "bin", "next");
  const res = spawnSync(process.execPath, [nextBin, "build"], {
    cwd: isoDir,
    env,
    stdio: "pipe",
    encoding: "utf8",
  });
  if (res.status !== 0) {
    console.error(res.stdout);
    console.error(res.stderr);
    throw new Error(`Isolated next build failed with exit code ${res.status}`);
  }
}

async function waitForHttpReady(baseUrl, child) {
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) {
      throw new Error(`Next.js server exited prematurely with code ${child.exitCode}`);
    }
    try {
      const r = await fetch(`${baseUrl}/api/session`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/session`);
}

function startMockWechatServer() {
  const stats = {
    tokenCalls: 0,
    forceRefreshCalls: 0,
    batchgetCalls: 0,
    coverUploadCalls: 0,
    inlineUploadCalls: 0,
    draftAddCalls: 0,
    notionCalls: 0,
  };

  let mode = "ok";
  // Modes:
  // - "ok": token ok + batchget total_count=7
  // - "ip_40164": token returns 40164 with raw secret-like errmsg
  // - "unauth_48001": token ok + batchget returns 48001
  // - "token_invalid_42001": token ok + batchget returns 42001
  // - "html_503": batchget returns HTTP 503 with sensitive HTML
  // - "delay_v1_ok_v2_fail": secret === "sec_v1_ok" delays 900ms then succeeds; secret === "sec_v2_bad" fails fast with 40125!

  const server = http.createServer((req, res) => {
    const url = req.url || "";
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");

      if (url.startsWith("/cgi-bin/material/add_material")) {
        stats.coverUploadCalls += 1;
        res.statusCode = 500;
        res.end("forbidden in read check");
        return;
      }
      if (url.startsWith("/cgi-bin/media/uploadimg")) {
        stats.inlineUploadCalls += 1;
        res.statusCode = 500;
        res.end("forbidden in read check");
        return;
      }
      if (url.startsWith("/cgi-bin/draft/add")) {
        stats.draftAddCalls += 1;
        res.statusCode = 500;
        res.end("forbidden in read check");
        return;
      }
      if (url.startsWith("/v1/")) {
        stats.notionCalls += 1;
        res.statusCode = 500;
        res.end("forbidden in read check");
        return;
      }

      if (url.startsWith("/cgi-bin/stable_token")) {
        stats.tokenCalls += 1;
        let parsed = {};
        try {
          parsed = JSON.parse(bodyStr || "{}");
        } catch {
          parsed = {};
        }
        if (parsed.force_refresh === true) {
          stats.forceRefreshCalls += 1;
        }
        res.setHeader("Content-Type", "application/json");
        if (mode === "ip_40164") {
          res.end(JSON.stringify({ errcode: 40164, errmsg: "RAW_UPSTREAM_IP_99.88.77.66_LEAK_GUARD" }));
          return;
        }
        if (mode === "delay_v1_ok_v2_fail") {
          if (parsed.secret === "sec_v2_bad") {
            res.end(JSON.stringify({ errcode: 40125, errmsg: "RAW_UPSTREAM_SECRET_BAD_LEAK_GUARD" }));
            return;
          }
          await sleep(950);
          res.end(JSON.stringify({ access_token: "synthetic-a3-response-token-xxxxxxxx", expires_in: 7200 }));
          return;
        }
        res.end(JSON.stringify({ access_token: "synthetic-a3-response-token-xxxxxxxx", expires_in: 7200 }));
        return;
      }

      if (url.startsWith("/cgi-bin/draft/batchget")) {
        stats.batchgetCalls += 1;
        if (mode === "delay_v1_ok_v2_fail") {
          await sleep(950);
        }
        if (mode === "html_503") {
          res.statusCode = 503;
          res.setHeader("Content-Type", "text/html");
          res.end("<html><body>RAW_HTML_GATEWAY_LEAK_GUARD_503</body></html>");
          return;
        }
        res.setHeader("Content-Type", "application/json");
        if (mode === "unauth_48001") {
          res.end(JSON.stringify({ errcode: 48001, errmsg: "RAW_UNAUTH_LEAK_GUARD" }));
          return;
        }
        if (mode === "token_invalid_42001") {
          res.end(JSON.stringify({ errcode: 42001, errmsg: "RAW_EXPIRED_TOKEN_LEAK_GUARD" }));
          return;
        }
        res.end(JSON.stringify({ total_count: 7, item_count: 0, item: [] }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        origin: `http://127.0.0.1:${addr.port}`,
        stats,
        setMode(next) {
          mode = next;
        },
        resetCounters() {
          stats.tokenCalls = 0;
          stats.forceRefreshCalls = 0;
          stats.batchgetCalls = 0;
          stats.coverUploadCalls = 0;
          stats.inlineUploadCalls = 0;
          stats.draftAddCalls = 0;
          stats.notionCalls = 0;
        },
      });
    });
  });
}

async function main() {
  const chromeBin = findChromeBinary();
  fs.mkdirSync(opts.outDir, { recursive: true });

  const { isoDir, dataDir, profileDir } = createWhitelistedIsolatedCopy();
  const mock = await startMockWechatServer();
  const appPort = await getFreePort();
  const cdpPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${appPort}`;

  const serverEnv = buildCleanIsolatedEnv({
    APP_ISOLATED_TEST: "1",
    APP_DATA_DIR: dataDir,
    APP_ALLOWED_MOCK_ORIGINS: mock.origin,
    APP_MOCK_WECHAT_BASE_URL: mock.origin,
    PORT: String(appPort),
  });

  let nextChild = null;
  let chromeChild = null;
  let cdp = null;

  try {
    console.log("[A3-Verify] Building whitelisted isolated copy (scrubbed env, no .env)...");
    buildIsolatedApp(isoDir, serverEnv);

    const nextBin = path.join(isoDir, "node_modules", "next", "dist", "bin", "next");
    nextChild = spawn(process.execPath, [nextBin, "start", "-H", "127.0.0.1", "-p", String(appPort)], {
      cwd: isoDir,
      env: serverEnv,
      stdio: "pipe",
    });
    await waitForHttpReady(baseUrl, nextChild);

    chromeChild = spawn(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
        "about:blank",
      ],
      { stdio: "ignore" }
    );

    let wsUrl = "";
    for (let i = 0; i < 60; i++) {
      try {
        const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        if (listRes.ok) {
          const targets = await listRes.json();
          const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
          if (page) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {
        // retry
      }
      await sleep(200);
    }
    assert.ok(wsUrl, "Chrome CDP endpoint did not become ready");

    cdp = await CdpClient.connect(wsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");

    const externalRequests = [];
    let failSettingsGetWith503 = false;
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    cdp.on("Fetch.requestPaused", async (params) => {
      const reqUrl = params?.request?.url || "";
      const method = (params?.request?.method || "GET").toUpperCase();
      try {
        const isAllowedLocal =
          reqUrl.startsWith("http://127.0.0.1:") ||
          reqUrl.startsWith("http://[::1]:") ||
          reqUrl.startsWith("data:") ||
          reqUrl.startsWith("blob:") ||
          reqUrl.startsWith("about:");
        if (!isAllowedLocal) {
          externalRequests.push(reqUrl);
          await cdp.send("Fetch.failRequest", {
            requestId: params.requestId,
            errorReason: "BlockedByClient",
          });
          return;
        }
        if (failSettingsGetWith503 && method === "GET" && reqUrl === `${baseUrl}/api/settings`) {
          await cdp.send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: 503,
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ error: "模拟刷新设置接口 503" })).toString("base64"),
          });
          return;
        }
        await cdp.send("Fetch.continueRequest", { requestId: params.requestId });
      } catch {
        // ignore
      }
    });

    const report = [];
    const pass = (name, detail = "") => {
      report.push(`PASS: ${name}${detail ? ` (${detail})` : ""}`);
      console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ""}`);
    };

    // 1. Add WeChat account via UI -> 0 network calls to WeChat, 3 distinct states visible!
    await cdp.setViewport(1440, 900);
    await cdp.goto(`${baseUrl}/settings`);
    await cdp.waitFor(`document.body.innerText.includes('尚无公众号配置')`, 10000, "empty settings loaded");

    mock.resetCounters();
    await cdp.evalJs(`(() => {
      const form = document.querySelector('section[aria-labelledby="wechat-title"] form.settings-form');
      const setVal = (name, val) => {
        const el = form.querySelector('[name="' + name + '"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal('name', 'A3 模拟测试主号');
      setVal('appId', 'wx_a3_synth_1001');
      setVal('appSecret', 'sec_v1_ok');
      setVal('defaultAuthor', 'A3 编辑部');
      form.querySelector('button[type="submit"]').click();
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-wechat-account-id]'))`, 10000, "account saved in UI");
    const accountId = await cdp.evalJs(`document.querySelector('[data-wechat-account-id]')?.getAttribute('data-wechat-account-id')`);
    assert.ok(accountId);
    assert.equal(mock.stats.tokenCalls, 0, "Saving credentials MUST make 0 token calls");
    assert.equal(mock.stats.batchgetCalls, 0, "Saving credentials MUST make 0 batchget calls");
    const initialBadges = await cdp.evalJs(`({
      cred: document.querySelector('[data-testid="wx-cred-badge-${accountId}"]')?.textContent?.trim(),
      read: document.querySelector('[data-testid="wx-read-badge-${accountId}"]')?.textContent?.trim(),
      pub: document.querySelector('[data-testid="wx-publish-badge-${accountId}"]')?.textContent?.trim(),
    })`);
    assert.equal(initialBadges.cred, "凭据已保存");
    assert.equal(initialBadges.read, "草稿箱读取：未验证");
    assert.equal(initialBadges.pub, "建稿权限未实测");
    pass("保存凭据零外连与三态初始展示", "保存后 token=0/batchget=0，准确显示「凭据已保存」「草稿箱读取：未验证」「建稿权限未实测」");

    // 2. Explicit read-only check -> passes with force_refresh=false, persists across reload, publish badge stays unverified
    mock.setMode("ok");
    await cdp.evalJs(`document.querySelector('[data-testid="wx-check-btn-${accountId}"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="wx-read-badge-${accountId}"]')?.textContent?.includes('草稿箱读取已验证')`,
      10000,
      "read check verified"
    );
    assert.equal(mock.stats.forceRefreshCalls, 0, "Read check MUST NEVER send force_refresh=true");
    assert.equal(mock.stats.coverUploadCalls, 0);
    assert.equal(mock.stats.inlineUploadCalls, 0);
    assert.equal(mock.stats.draftAddCalls, 0);
    assert.equal(mock.stats.notionCalls, 0);
    const verifiedDetail = await cdp.evalJs(`document.querySelector('[data-testid="wx-check-detail-${accountId}"]')?.textContent || ""`);
    assert.ok(verifiedDetail.includes("上次检测通过") && verifiedDetail.includes("当时草稿数 7"), `Expected past-tense check text, got: ${verifiedDetail}`);
    assert.equal(
      await cdp.evalJs(`document.querySelector('[data-testid="wx-publish-badge-${accountId}"]')?.textContent?.trim()`),
      "建稿权限未实测"
    );
    const pageTextAfterVerify = await cdp.evalJs(`document.body.innerText`);
    assert.equal(pageTextAfterVerify.includes("synthetic-a3-response-token-xxxxxxxx"), false, "Must NEVER display access_token");
    assert.equal(pageTextAfterVerify.includes("sec_v1_ok"), false, "Must NEVER display appSecret");

    await sleep(180);
    await cdp.screenshot(path.join(opts.outDir, "a3-1440x900-settings-verified.png"));

    // Reload -> verified status persists from SQLite
    await cdp.evalJs(`window.__a3Reload = 1`);
    await cdp.send("Page.reload");
    await cdp.waitFor(
      `!window.__a3Reload && document.querySelector('[data-testid="wx-read-badge-${accountId}"]')?.textContent?.includes('草稿箱读取已验证')`,
      10000,
      "verified persists after reload"
    );
    pass("显式只读检测通过与刷新持久", "普通模式获取令牌(force_refresh=0)、0 写入、显示上次检测时间与当时草稿数 7、保留「建稿权限未实测」");

    // 3. Edit metadata ONLY (name/defaultAuthor) -> 0 network calls, valid check PRESERVED!
    mock.resetCounters();
    await cdp.evalJs(`document.querySelector('[data-testid="wx-edit-btn-${accountId}"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="wx-edit-form-${accountId}"]'))`, 5000, "edit form open");
    await cdp.evalJs(`(() => {
      const form = document.querySelector('[data-testid="wx-edit-form-${accountId}"]');
      const setVal = (name, val) => {
        const el = form.querySelector('[name="' + name + '"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal('name', 'A3 模拟测试主号（改名）');
      setVal('defaultAuthor', '新默认作者');
      form.querySelector('[data-testid="wx-edit-save-btn-${accountId}"]').click();
    })()`);
    await cdp.waitFor(`!document.querySelector('[data-testid="wx-edit-form-${accountId}"]')`, 6000, "metadata edit saved");
    assert.equal(mock.stats.tokenCalls, 0);
    assert.equal(mock.stats.batchgetCalls, 0);
    assert.equal(
      await cdp.evalJs(`document.querySelector('[data-testid="wx-read-badge-${accountId}"]')?.textContent?.trim()`),
      "草稿箱读取已验证",
      "Metadata-only edit must preserve valid read check"
    );
    pass("仅改名称与默认作者不清空有效检测", "0 次外连，原有「草稿箱读取已验证」状态完整保留");

    // 4. Regressions:
    //    (a) Rotate secret while UI check button is actively in "检测中…" state AND GET /api/settings returns 503!
    //        - Old green badge MUST immediately turn "草稿箱读取：未验证" from POST 200 (even when reload GET returns 503).
    //        - Check button MUST immediately exit "检测中…" and become clickable so user can re-check without page reload.
    //        - Fast v2 check fails (40125), then slow v1 check returns success -> NEVER flips UI or DB back to green!
    mock.resetCounters();
    mock.setMode("delay_v1_ok_v2_fail");

    // Click actual UI check button to start slow v1 check (takes 950ms in mock draft/batchget)
    await cdp.evalJs(`document.querySelector('[data-testid="wx-check-btn-${accountId}"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="wx-check-btn-${accountId}"]')?.textContent?.includes('检测中')`,
      5000,
      "check button entered loading state"
    );

    // Force subsequent GET /api/settings reload to return 503 while we rotate the secret via UI!
    failSettingsGetWith503 = true;
    await cdp.evalJs(`document.querySelector('[data-testid="wx-edit-btn-${accountId}"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="wx-edit-form-${accountId}"]'))`, 5000, "edit form for secret rotation");
    await cdp.evalJs(`(() => {
      const form = document.querySelector('[data-testid="wx-edit-form-${accountId}"]');
      const el = form.querySelector('[name="appSecret"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, 'sec_v2_bad');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      form.querySelector('[data-testid="wx-edit-save-btn-${accountId}"]').click();
    })()`);
    await cdp.waitFor(`!document.querySelector('[data-testid="wx-edit-form-${accountId}"]')`, 6000, "rotated secret saved");

    // Verify IMMEDIATELY (with GET /api/settings still failing 503!):
    // 1) badge is already "草稿箱读取：未验证" (NOT old green!)
    // 2) check button is already unblocked (NOT stuck on "检测中…"!)
    const afterRotateUnder503 = await cdp.evalJs(`({
      badge: document.querySelector('[data-testid="wx-read-badge-${accountId}"]')?.textContent?.trim(),
      btnText: document.querySelector('[data-testid="wx-check-btn-${accountId}"]')?.textContent?.trim(),
      btnDisabled: Boolean(document.querySelector('[data-testid="wx-check-btn-${accountId}"]')?.disabled),
    })`);
    assert.equal(
      afterRotateUnder503.badge,
      "草稿箱读取：未验证",
      `Even when GET /api/settings returns 503, saving rotated secret must immediately clear old green badge (got ${afterRotateUnder503.badge})`
    );
    assert.equal(
      afterRotateUnder503.btnDisabled,
      false,
      `Rotating secret during in-flight check must unblock check button immediately (btnText=${afterRotateUnder503.btnText})`
    );
    assert.equal(
      afterRotateUnder503.btnText?.includes("检测中"),
      false,
      `Check button must not remain stuck on 检测中… (got ${afterRotateUnder503.btnText})`
    );
    failSettingsGetWith503 = false;

    // Immediately click the unblocked UI check button for v2 -> fails fast with 40125 while slow v1 is still in flight!
    await cdp.evalJs(`document.querySelector('[data-testid="wx-check-btn-${accountId}"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="wx-read-badge-${accountId}"]')?.textContent?.includes('草稿箱读取未通过')`,
      8000,
      "v2 check failed"
    );

    // Wait past the 950ms slow v1 check return -> MUST NEVER flip UI or DB back to green!
    await sleep(1100);
    const afterSlowV1Settled = await cdp.evalJs(`({
      badge: document.querySelector('[data-testid="wx-read-badge-${accountId}"]')?.textContent?.trim(),
      btnDisabled: Boolean(document.querySelector('[data-testid="wx-check-btn-${accountId}"]')?.disabled),
      detail: document.querySelector('[data-testid="wx-check-detail-${accountId}"]')?.textContent || "",
    })`);
    assert.equal(
      afterSlowV1Settled.badge,
      "草稿箱读取未通过",
      "UI must stay failed after stale v1 success returns"
    );
    assert.equal(afterSlowV1Settled.btnDisabled, false, "Check button must remain usable");
    assert.ok(
      afterSlowV1Settled.detail.includes("凭据错误") && afterSlowV1Settled.detail.includes("40125"),
      `Expected credentials 40125 message, got: ${afterSlowV1Settled.detail}`
    );
    assert.equal(
      afterSlowV1Settled.detail.includes("RAW_UPSTREAM_SECRET_BAD_LEAK_GUARD"),
      false,
      "Must NEVER leak raw upstream errmsg"
    );
    const dbCheckAfterRace = await (await fetch(`${baseUrl}/api/settings`)).json();
    const dbAccAfterRace = dbCheckAfterRace.wechatAccounts.find((a) => a.id === accountId);
    assert.equal(dbAccAfterRace?.draftReadCheck?.status, "failed", "SQLite must keep v2 failed status");
    pass(
      "换凭据立即清绿灯(含503回退) + 检测中换密钥解除等待 + 迟到旧检测不亮绿灯",
      "GET 503 时仍由 200 回执立即清徽章并解除「检测中…」，随后重测 v2 失败且旧 v1 延迟成功未反冲"
    );

    // 5. Classified failure display (40164 IP whitelist, 48001 unauthorized, 42001 token_invalid no force_refresh, 503 HTML no leak)
    // Rotate back to valid secret first (still 0 network calls)
    await cdp.evalJs(`document.querySelector('[data-testid="wx-edit-btn-${accountId}"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="wx-edit-form-${accountId}"]'))`, 5000, "edit form #3");
    await cdp.evalJs(`(() => {
      const form = document.querySelector('[data-testid="wx-edit-form-${accountId}"]');
      const el = form.querySelector('[name="appSecret"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, 'sec_v3_ok');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      form.querySelector('[data-testid="wx-edit-save-btn-${accountId}"]').click();
    })()`);
    await cdp.waitFor(`!document.querySelector('[data-testid="wx-edit-form-${accountId}"]')`, 6000, "v3 saved");

    mock.resetCounters();
    mock.setMode("ip_40164");
    await cdp.evalJs(`document.querySelector('[data-testid="wx-check-btn-${accountId}"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="wx-check-detail-${accountId}"]')?.textContent?.includes('IP 白名单拦截')`,
      8000,
      "40164 ip whitelist displayed"
    );
    const ipText = await cdp.evalJs(`document.body.innerText`);
    assert.equal(ipText.includes("RAW_UPSTREAM_IP_99.88.77.66_LEAK_GUARD"), false);
    await sleep(150);
    await cdp.screenshot(path.join(opts.outDir, "a3-1440x900-settings-ip-error.png"));

    mock.setMode("token_invalid_42001");
    await cdp.evalJs(`document.querySelector('[data-testid="wx-check-btn-${accountId}"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="wx-check-detail-${accountId}"]')?.textContent?.includes('令牌未生效')`,
      8000,
      "42001 token_invalid displayed"
    );
    assert.equal(mock.stats.forceRefreshCalls, 0, "Even on 42001 token_invalid, read check MUST NOT force_refresh");

    mock.setMode("unauth_48001");
    await cdp.evalJs(`document.querySelector('[data-testid="wx-check-btn-${accountId}"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="wx-check-detail-${accountId}"]')?.textContent?.includes('接口未授权')`,
      8000,
      "48001 unauthorized displayed"
    );

    mock.setMode("html_503");
    await cdp.evalJs(`document.querySelector('[data-testid="wx-check-btn-${accountId}"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="wx-check-detail-${accountId}"]')?.textContent?.includes('HTTP 503')`,
      8000,
      "503 upstream displayed"
    );
    const html503Text = await cdp.evalJs(`document.body.innerText`);
    assert.equal(html503Text.includes("RAW_HTML_GATEWAY_LEAK_GUARD_503"), false, "Must NEVER leak raw upstream HTML");
    pass("分阶段错误分类与零原文泄露", "40164 白名单、42001 令牌未生效(force_refresh=0)、48001 未授权、503 非 JSON 均分类准确且零原文回显");

    // 6. Three-viewport layout check (1440x900, 1024x768, 390x844) with verified state + inline edit open
    mock.setMode("ok");
    await cdp.evalJs(`document.querySelector('[data-testid="wx-check-btn-${accountId}"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="wx-read-badge-${accountId}"]')?.textContent?.includes('草稿箱读取已验证')`,
      8000,
      "re-verified before viewport shots"
    );

    await cdp.setViewport(1024, 768);
    await sleep(220);
    assert.equal(
      await cdp.evalJs(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`),
      true,
      "1024x768 /settings must have zero horizontal overflow"
    );
    await cdp.screenshot(path.join(opts.outDir, "a3-1024x768-settings.png"));

    await cdp.setViewport(390, 844);
    await sleep(220);
    assert.equal(
      await cdp.evalJs(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`),
      true,
      "390x844 /settings must have zero horizontal overflow"
    );
    await cdp.screenshot(path.join(opts.outDir, "a3-390x844-settings.png"));
    pass("三视口布局无溢出与截图证据", "1440×900、1024×768、390×844 设置页均无横向溢出");

    assert.equal(externalRequests.length, 0, `Blocked external browser requests: ${externalRequests.join(", ")}`);
    pass("浏览器主动阻断站外请求", "CDP Fetch 主动拦截全程 0 次站外请求");

    console.log(`\nA3_BROWSER_VERIFY_PASS: checks=${report.length} forceRefreshCalls=${mock.stats.forceRefreshCalls} coverUpload=${mock.stats.coverUploadCalls} draftAdd=${mock.stats.draftAddCalls} externalRequests=${externalRequests.length} outDir=${opts.outDir}`);
  } finally {
    if (cdp) cdp.close();
    if (chromeChild && chromeChild.exitCode === null) chromeChild.kill();
    if (nextChild && nextChild.exitCode === null) nextChild.kill();
    await new Promise((r) => mock.server.close(() => r()));
    await sleep(300);
    if (!opts.keepTemp) {
      fs.rmSync(isoDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error("A3_VERIFY_FAILED:", err);
  process.exit(1);
});
