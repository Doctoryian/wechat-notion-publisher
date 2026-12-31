#!/usr/bin/env node
/**
 * Isolated end-to-end browser verification harness for AI Copilot 2.0.
 *
 * Isolation guarantees:
 * - Whitelist-only copy into clean temp dir (never copies .env, data/, or diagnostics).
 * - Scrubbed inherited environment (zero real WeChat/Notion/AI credentials).
 * - Local loopback mock OpenAI SSE + JSON server; CDP Fetch blocks any non-loopback request.
 *
 * Usage:
 *   node scripts/verify-ai-v2-browser.mjs --out-dir=<dir>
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
    outDir: path.join(os.tmpdir(), `wx-pub-ai-v2-evidence-${Date.now()}`),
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
    await sleep(300);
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
  const isoDir = path.join(os.tmpdir(), `wx-pub-aiv2-iso-${stamp}`);
  const dataDir = path.join(os.tmpdir(), `wx-pub-aiv2-data-${stamp}`);
  const profileDir = path.join(os.tmpdir(), `wx-pub-aiv2-chrome-${stamp}`);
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

function startMockAiServer() {
  const stats = {
    streamCalls: 0,
    auditCalls: 0,
    lastSystemPrompt: "",
  };
  const resumeLongReply = Promise.withResolvers();
  const server = http.createServer((req, res) => {
    const url = req.url || "";
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsed = rawBody ? JSON.parse(rawBody) : {};
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const systemPrompt = String(messages[0]?.content || "");
      const userPrompt = String(messages[messages.length - 1]?.content || "");
      stats.lastSystemPrompt = systemPrompt;

      if (url.endsWith("/chat/completions") && parsed.stream === true) {
        stats.streamCalls += 1;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        });

        const isSelection = systemPrompt.includes("只输出替换选中片段") || userPrompt.includes("【需要改写的选中片段】");
        const longReply = userPrompt === "请展开讨论";
        const tokens = isSelection
          ? ["这里已按实测", "改写为自然克制", "的公众号表达。"]
          : longReply
            ? ["分段检验阅读位置。\n".repeat(32), "继续输出。\n".repeat(6), "本轮讨论结束。"]
            : ["共创建议：", "可以在第二段补充一组", "具体实测数据作为论据。"];

        for (const token of tokens) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: token } }] })}\r\n\r\n`);
          if (longReply && token === tokens[0]) await resumeLongReply.promise;
          await sleep(45);
        }
        res.write("data: [DONE]\r\n\r\n");
        res.end();
        return;
      }

      if (url.endsWith("/chat/completions")) {
        stats.auditCalls += 1;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "语义深审完成：建议为末尾结论补充实测对比数据。",
                    issues: [
                      {
                        severity: "medium",
                        category: "logic_fact",
                        quote: "末尾保留段落，用于确认局部改写不误伤。",
                        message: "该句表述偏抽象，建议补充可量化结果。",
                        suggestion: "写明具体提效比例或节省步数。",
                      },
                    ],
                  }),
                },
              },
            ],
          })
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: `Unhandled mock path: ${url}` }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        origin: `http://127.0.0.1:${addr.port}`,
        stats,
        resumeLongReply: resumeLongReply.resolve,
      });
    });
  });
}

async function main() {
  const chromeBin = findChromeBinary();
  fs.mkdirSync(opts.outDir, { recursive: true });

  const { isoDir, dataDir, profileDir } = createWhitelistedIsolatedCopy();
  const mock = await startMockAiServer();
  const appPort = await getFreePort();
  const cdpPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${appPort}`;

  const serverEnv = buildCleanIsolatedEnv({
    APP_ISOLATED_TEST: "1",
    APP_DATA_DIR: dataDir,
    APP_ALLOWED_MOCK_ORIGINS: mock.origin,
    PORT: String(appPort),
  });

  let nextChild = null;
  let chromeChild = null;
  let cdp = null;

  try {
    console.log("[AI-V2-Verify] Building whitelisted isolated copy (scrubbed env, no .env)...");
    buildIsolatedApp(isoDir, serverEnv);

    const nextBin = path.join(isoDir, "node_modules", "next", "dist", "bin", "next");
    nextChild = spawn(process.execPath, [nextBin, "start", "-H", "127.0.0.1", "-p", String(appPort)], {
      cwd: isoDir,
      env: serverEnv,
      stdio: "pipe",
    });
    await waitForHttpReady(baseUrl, nextChild);

    // Seed mock AI provider and test draft via local API
    const sess = await (await fetch(`${baseUrl}/api/session`)).json();
    const csrfHeaders = {
      "Content-Type": "application/json",
      "x-workbench-csrf": sess.csrfToken,
      Origin: baseUrl,
    };

    const providerRes = await fetch(`${baseUrl}/api/settings`, {
      method: "POST",
      headers: csrfHeaders,
      body: JSON.stringify({
        action: "upsert_ai_provider",
        name: "AI2 模拟流式模型",
        kind: "openai_compatible",
        baseUrl: `${mock.origin}/v1`,
        modelId: "mock-v2-chat",
        taskRoles: ["润色"],
        apiKey: "sk-mock-v2-e2e-key",
      }),
    });
    assert.equal(providerRes.status, 200, "Failed to seed mock AI provider");

    const initialMarkdown = [
      "第一段保持原样，用于验证局部改写绝不会污染上下文。",
      "",
      "这里是一段需要局部改写的待优化原文内容。",
      "",
      "综上所述，这个方案号称全网第一，转发到朋友圈领取福利！",
      "",
      "```ts",
      'const insideCodeBlock = "全网第一 综上所述 转发到朋友圈领取";',
      "```",
      "",
      "末尾保留段落，用于确认局部改写不误伤。",
    ].join("\n");

    const draftRes = await fetch(`${baseUrl}/api/drafts`, {
      method: "POST",
      headers: csrfHeaders,
      body: JSON.stringify({
        title: "AI 写作助理 2.0 实测稿件",
        markdown: initialMarkdown,
      }),
    });
    assert.ok(draftRes.ok, `Failed to create test draft (status=${draftRes.status})`);
    const { draft } = await draftRes.json();
    assert.ok(draft?.id);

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
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    cdp.on("Fetch.requestPaused", async (params) => {
      const reqUrl = params?.request?.url || "";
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

    const editorUrl = `${baseUrl}/editor/${encodeURIComponent(draft.id)}`;
    await cdp.setViewport(1440, 900);
    await cdp.goto(editorUrl);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="cm6-markdown-editor"]'))`, 10000, "editor ready");

    // Helper: select a specific line inside CM6 via genuine CDP mouse drag
    async function selectCmLine(lineTextNeedle) {
      const box = await cdp.evalJs(`(() => {
        const lines = Array.from(document.querySelectorAll('[data-testid="cm6-markdown-editor"] .cm-line'));
        const target = lines.find((el) => el.textContent && el.textContent.includes(${JSON.stringify(lineTextNeedle)}));
        if (!target) return null;
        target.scrollIntoView({ block: 'center' });
        const range = document.createRange();
        range.selectNodeContents(target);
        const r = range.getBoundingClientRect();
        return { left: r.left, right: r.right, y: r.top + r.height / 2 };
      })()`);
      assert.ok(box && box.right > box.left, `Could not locate line containing: ${lineTextNeedle}`);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: Math.round(box.left + 1),
        y: Math.round(box.y),
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: Math.round((box.left + box.right) / 2),
        y: Math.round(box.y),
        button: "left",
        buttons: 1,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: Math.round(box.right + 4),
        y: Math.round(box.y),
        button: "left",
        buttons: 1,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: Math.round(box.right + 4),
        y: Math.round(box.y),
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
      await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-selection-bar"]'))`, 6000, "selection bar visible");
    }

    // =========================================================================
    // 1. Selection Quick-Rewrite (SSE streaming) -> Exact Replacement -> Reload
    // =========================================================================
    await selectCmLine("这里是一段需要局部改写的待优化原文内容。");
    await cdp.screenshot(path.join(opts.outDir, "aiv2-1440x900-selection-bar.png"));

    await cdp.evalJs(`document.querySelector('[data-testid="ai-selection-deai"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-apply-selection-btn"]'))`, 12000, "selection rewrite candidate ready");
    await cdp.screenshot(path.join(opts.outDir, "aiv2-1440x900-selection-candidate.png"));

    await cdp.evalJs(`document.querySelector('[data-testid="ai-apply-selection-btn"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="cm6-markdown-editor"]')?.__cm6Inspect?.().fullDoc.includes('这里已按实测改写为自然克制的公众号表达。')`,
      10000,
      "selection applied to doc"
    );

    const docAfterRewrite = await cdp.evalJs(`document.querySelector('[data-testid="cm6-markdown-editor"]').__cm6Inspect().fullDoc`);
    assert.ok(docAfterRewrite.includes("第一段保持原样，用于验证局部改写绝不会污染上下文。"));
    assert.ok(docAfterRewrite.includes("这里已按实测改写为自然克制的公众号表达。"));
    assert.ok(!docAfterRewrite.includes("这里是一段需要局部改写的待优化原文内容。"));
    assert.ok(docAfterRewrite.includes("末尾保留段落，用于确认局部改写不误伤。"));

    // Reload and verify persistence
    await cdp.evalJs(`window.__aiv2Reload1 = 1`);
    await cdp.send("Page.reload");
    await cdp.waitFor(
      `!window.__aiv2Reload1 && document.querySelector('[data-testid="cm6-markdown-editor"]')?.__cm6Inspect?.().fullDoc.includes('这里已按实测改写为自然克制的公众号表达。')`,
      10000,
      "rewrite persisted after reload"
    );
    pass("划词 SSE 流式改写、精准局部替换与刷新持久", "仅替换选中段落，前后上下文完好保留且刷新后持久生效");

    // =========================================================================
    // 2. R05 Stale Guard on Selection Rewrite
    // =========================================================================
    await selectCmLine("这里已按实测改写为自然克制的公众号表达。");
    await cdp.evalJs(`document.querySelector('[data-testid="ai-selection-condense"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-apply-selection-btn"]'))`, 12000, "second candidate ready");

    // Mutate title to make draft dirty -> R05 must immediately block apply!
    await cdp.evalJs(`(() => {
      const el = document.querySelector('textarea[aria-label="文章标题"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, 'AI 写作助理 2.0 实测稿件（已改动）');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-stale-alert"]'))`, 6000, "R05 stale alert shown");
    const applyDisabled = await cdp.evalJs(`Boolean(document.querySelector('[data-testid="ai-apply-selection-btn"]')?.disabled)`);
    assert.equal(applyDisabled, true, "Apply button MUST be disabled when draft is dirty/stale");
    // Save draft so revision advances & clean state restores
    await cdp.evalJs(`document.querySelector('[data-testid="save-draft-btn"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="save-status"]')?.textContent?.includes('已保存到本机')`, 8000, "saved after edit");
    const applyStillDisabledAfterSave = await cdp.evalJs(`Boolean(document.querySelector('[data-testid="ai-apply-selection-btn"]')?.disabled)`);
    assert.equal(applyStillDisabledAfterSave, true, "Apply button MUST remain disabled after revision advanced (R05)");
    pass("R05 划词改写防覆盖门禁", "草稿修改与升版后立即显示过期告警并禁用替换按钮");

    // =========================================================================
    // 3. Writing Persona CRUD, Built-in Protection & Footer Snippet Insertion
    // =========================================================================
    await cdp.evalJs(`document.querySelector('[data-testid="ai-persona-manage-btn"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-persona-dialog"]'))`, 6000, "persona dialog open");
    const builtinHasDelete = await cdp.evalJs(`Boolean(document.querySelector('[data-testid="persona-item-builtin_tech_column"] .studio-button-danger'))`);
    assert.equal(builtinHasDelete, false, "Built-in persona MUST NOT have delete button");

    await cdp.evalJs(`(() => {
      const setInput = (selector, val) => {
        const el = document.querySelector(selector);
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setInput('[data-testid="persona-name-input"]', 'E2E 专栏口吻');
      setInput('[data-testid="persona-prompt-input"]', '简洁务实，数据说话');
      setInput('[data-testid="persona-footer-input"]', '---\\n欢迎在评论区留下你的实战问题。');
      document.querySelector('[data-testid="persona-save-btn"]').click();
    })()`);
    await cdp.waitFor(`document.querySelector('[data-testid="ai-persona-dialog"]')?.innerText.includes('E2E 专栏口吻')`, 8000, "custom persona created");
    await cdp.evalJs(`document.querySelector('dialog[open] button[aria-label="关闭对话框"]')?.click()`);
    await cdp.waitFor(`!document.querySelector('[data-testid="ai-persona-dialog"]')`, 5000, "persona dialog closed");

    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-insert-footer-snippet"]'))`, 5000, "footer snippet button visible");
    await cdp.evalJs(`document.querySelector('[data-testid="ai-insert-footer-snippet"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="cm6-markdown-editor"]')?.__cm6Inspect?.().fullDoc.includes('欢迎在评论区留下你的实战问题。')`,
      6000,
      "footer snippet inserted"
    );
    await cdp.evalJs(`document.querySelector('[data-testid="save-draft-btn"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="save-status"]')?.textContent?.includes('已保存到本机')`, 8000, "saved with footer");
    pass("写作人设增删保护与文末片段插入", "内置人设只读不可删，自定义人设创建成功并手动插入文末引导");

    // =========================================================================
    // 4. Multi-turn Streaming Chat -> Reload Persist -> Insert at Caret -> Clear
    // =========================================================================
    const chatNode = (id) => `document.querySelector('[data-testid="ai-${id}"]')`;
    const question = chatNode("chat-input");
    const list = chatNode("chat-messages");
    const send = chatNode("chat-send-btn");
    const attach = chatNode("chat-include-draft");
    const typeQuestion = (value) => cdp.evalJs(`(() => {
      const el = ${question};
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("input", { bubbles:true }));
    })()`);
    const streamCount = mock.stats.streamCalls;
    await cdp.evalJs(`(() => {
      const original = window.fetch;
      window.fetch = (url, init) => {
        if (String(url).includes("/api/ai/chat?") && (!init?.method || init.method === "GET")) {
          window.fetch = original;
          return Promise.resolve(Response.json({error:"本机历史暂不可用"},{status:503}));
        }
        return original(url,init);
      };
      ${chatNode("tab-chat")}.click();
    })()`);
    await cdp.waitFor(`Boolean(${chatNode("retry-history")})`, 6000, "history unavailable with retry");
    await typeQuestion("帮我补充一句实测论据");
    assert.equal(await cdp.evalJs(send + ".disabled"), true);
    await cdp.evalJs(chatNode("retry-history") + ".click()");
    await cdp.waitFor(send + "?.disabled===false", 6000, "retry recovered");
    assert.equal(await cdp.evalJs(question + ".value"), "帮我补充一句实测论据");
    assert.equal(await cdp.evalJs(attach + ".checked"), false);
    assert.equal(await cdp.evalJs(question + ".dispatchEvent(new KeyboardEvent('keydown'," +
      "{key:'Enter',ctrlKey:true,isComposing:true,bubbles:true,cancelable:true}))"), true);
    await typeQuestion("字".repeat(4001));
    await cdp.waitFor(send + "?.disabled && document.getElementById('ai-chat-limit')", 5000, "oversized input stays local");
    assert.equal(await cdp.evalJs(question + ".value.length"), 4001);
    assert.equal(mock.stats.streamCalls, streamCount);
    await typeQuestion("帮我补充一句实测论据");
    await cdp.waitFor(send + "?.disabled===false");
    await cdp.evalJs(send + ".click()");
    await cdp.waitFor(
      `document.querySelector('[data-testid="ai-chat-messages"]')?.innerText.includes('具体实测数据作为论据') && !document.querySelector('[data-testid="ai-chat-streaming"]')`,
      12000,
      "chat reply completed"
    );
    assert.equal(mock.stats.streamCalls, streamCount + 1);
    assert.doesNotMatch(mock.stats.lastSystemPrompt, /当前草稿上下文|第一段保持原样|AI 写作助理 2.0 实测稿件/);
    pass("对话读取失败可重试，重试保留问题，输入法与超长消息不误发，默认不附原稿");
    await cdp.screenshot(path.join(opts.outDir, "aiv2-1440x900-chat.png"));

    // Reload and verify chat history persisted
    await cdp.evalJs(`window.__aiv2Reload2 = 1`);
    await cdp.send("Page.reload");
    await cdp.waitFor(`!window.__aiv2Reload2 && Boolean(document.querySelector('[data-testid="tool-trigger-ai"]'))`, 10000, "reloaded before chat verify");
    await cdp.evalJs(`document.querySelector('[data-testid="tool-trigger-ai"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-tab-chat"]'))`, 6000, "ai drawer reopened");
    await cdp.evalJs(`document.querySelector('[data-testid="ai-tab-chat"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="ai-chat-messages"]')?.innerText.includes('具体实测数据作为论据')`,
      8000,
      "chat history persisted across reload"
    );

    // Insert AI reply into editor caret
    await cdp.evalJs(`document.querySelector('[data-testid="ai-chat-insert-btn"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="cm6-markdown-editor"]')?.__cm6Inspect?.().fullDoc.includes('具体实测数据作为论据')`,
      6000,
      "chat reply inserted into markdown"
    );

    // A long reply must follow the bottom until the person scrolls up, not pull them back down.
    try {
      await typeQuestion("请展开讨论");
      await cdp.evalJs(attach + ".click()");
      await cdp.waitFor(attach + ".checked && " + send + "?.disabled===false");
      await cdp.evalJs(send + ".click()");
      await cdp.waitFor(list + "?.scrollTop>50 && " + chatNode("chat-streaming"), 8000, "follow long output");
      assert.match(mock.stats.lastSystemPrompt, /第一段保持原样/);
      await cdp.evalJs("(()=>{const box=" + list + ";box.scrollTop=0;box.dispatchEvent(new Event('scroll'));})()");
    } finally {
      mock.resumeLongReply();
    }
    await cdp.waitFor(list + "?.innerText.includes('本轮讨论结束。') && !" + chatNode("chat-streaming"), 8000, "long reply saved");
    assert.equal(await cdp.evalJs(list + ".scrollTop"), 0);
    assert.equal(await cdp.evalJs(attach + ".checked"), false);
    assert.equal(mock.stats.streamCalls, streamCount + 2);
    pass("附带原稿仅本次有效；向上阅读时流式回复不抢滚动位置");

    const historyCount = async () => {
      const response = await fetch(baseUrl + "/api/ai/chat?draftId=" + encodeURIComponent(draft.id));
      assert.equal(response.status, 200);
      return (await response.json()).messages.length;
    };
    await cdp.evalJs(chatNode("chat-clear-btn") + ".click()");
    await cdp.waitFor("!!" + chatNode("clear-cancel"));
    assert.equal(await historyCount(), 4);
    await cdp.evalJs(chatNode("clear-cancel") + ".click()");
    await cdp.waitFor("!" + chatNode("clear-confirm"));
    assert.equal(await historyCount(), 4);
    await cdp.evalJs(chatNode("chat-clear-btn") + ".click()");
    await cdp.waitFor("!!" + chatNode("clear-confirm"));
    await cdp.evalJs(chatNode("clear-confirm") + ".click()");
    await cdp.waitFor(
      `!document.querySelector('[data-testid="ai-chat-insert-btn"]')`,
      8000,
      "chat history cleared"
    );
    assert.equal(await historyCount(), 0);
    pass("多轮流式对话、刷新持久、一键插入与清空", "插入光标处生效，取消清空保留 4 条，确认后本稿历史 0 条");

    // =========================================================================
    // 5. Two-stage Pre-publish Compliance & AI-Cliche Audit
    // =========================================================================
    assert.equal(mock.stats.auditCalls, 0, "Stage 1 local audit MUST NOT call AI API");
    await cdp.evalJs(`document.querySelector('[data-testid="ai-tab-audit"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-audit-tab"]'))`, 6000, "audit tab visible");
    await sleep(150);
    assert.equal(mock.stats.auditCalls, 0, "Opening Audit tab MUST remain zero-network until explicit deep audit click");

    const localIssueInfo = await cdp.evalJs(`(() => {
      const cards = Array.from(document.querySelectorAll('[data-testid="ai-audit-local-issue"]'));
      return cards.map((c) => c.innerText);
    })()`);
    assert.ok(localIssueInfo.length >= 3, `Expected >= 3 local compliance issues, got ${localIssueInfo.length}`);
    assert.ok(localIssueInfo.some((t) => t.includes("广告法风险")), "Must flag ad_law");
    assert.ok(localIssueInfo.some((t) => t.includes("微信规范")), "Must flag wechat_policy");
    assert.ok(localIssueInfo.some((t) => t.includes("AI 腔")), "Must flag ai_cliche");
    assert.equal(
      localIssueInfo.some((t) => t.includes("定位到第 8 行") || t.includes("insideCodeBlock")),
      false,
      "Local audit MUST ignore fenced code block lines"
    );

    // Click jump button -> moves CodeMirror selection to exact line!
    await cdp.evalJs(`document.querySelector('[data-testid="ai-audit-jump-btn"]')?.click()`);
    await sleep(150);
    const selAfterJump = await cdp.evalJs(`document.querySelector('[data-testid="cm6-markdown-editor"]').__cm6Inspect().selection`);
    assert.ok(selAfterJump.to > selAfterJump.from, `Jump to line must highlight matched token, got ${JSON.stringify(selAfterJump)}`);

    // Explicit Stage 2 AI deep semantic audit
    await cdp.evalJs(`document.querySelector('[data-testid="ai-audit-deep-btn"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-audit-deep-result"]'))`, 10000, "AI deep audit finished");
    assert.equal(mock.stats.auditCalls, 1, "Explicit deep audit must make exactly 1 AI call");
    const deepText = await cdp.evalJs(`document.querySelector('[data-testid="ai-audit-deep-result"]').innerText`);
    assert.ok(deepText.includes("逻辑与事实") && deepText.includes("定位到第"), `Expected structured AI deep audit with jump button, got: ${deepText}`);
    await cdp.screenshot(path.join(opts.outDir, "aiv2-1440x900-audit.png"));
    pass("两段式发前体检（零外连初筛 + 精准行定位 + 显式 AI 深审）", "准确检出广告法/微信规范/AI腔并忽略代码块，点击即跳转行号，深审返回结构化建议");

    // =========================================================================
    // 6. 3-Viewport Layout & Zero External Requests
    // =========================================================================
    for (const [w, h, tag] of [
      [1440, 900, "1440x900"],
      [1024, 768, "1024x768"],
      [390, 844, "390x844"],
    ]) {
      await cdp.setViewport(w, h);
      await sleep(220);
      if (w <= 959) {
        await cdp.evalJs(`document.querySelector('[data-testid="narrow-tab-tools"]')?.click()`);
        await sleep(150);
      }
      const noOverflow = await cdp.evalJs(
        `document.documentElement.scrollWidth <= document.documentElement.clientWidth`
      );
      assert.equal(noOverflow, true, `${tag} editor with AI Copilot 2.0 must have zero horizontal overflow`);
      await cdp.screenshot(path.join(opts.outDir, `aiv2-${tag}-copilot.png`));
    }
    pass("三视口布局无横向溢出", "1440×900、1024×768、390×844 下 AI 副驾驶 2.0 全部无横向溢出");

    assert.equal(externalRequests.length, 0, `Blocked external browser requests: ${externalRequests.join(", ")}`);
    pass("浏览器 CDP 主动阻断零站外请求", "全程 externalRequests=0");

    console.log(
      `\nAI_V2_BROWSER_VERIFY_PASS: checks=${report.length} streamCalls=${mock.stats.streamCalls} auditCalls=${mock.stats.auditCalls} externalRequests=${externalRequests.length} outDir=${opts.outDir}`
    );
  } finally {
    mock.resumeLongReply();
    if (cdp) cdp.close();
    if (chromeChild && chromeChild.exitCode === null) chromeChild.kill();
    if (nextChild && nextChild.exitCode === null) nextChild.kill();
    await new Promise((r) => mock.server.close(() => r()));
    await sleep(500);
    if (!opts.keepTemp) {
      for (const dir of [isoDir, dataDir, profileDir]) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
        } catch {
          // Best-effort temp cleanup on Windows
        }
      }
    }
  }
}

main().catch((err) => {
  console.error("AI_V2_VERIFY_FAILED:", err);
  process.exit(1);
});
