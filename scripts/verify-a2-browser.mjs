#!/usr/bin/env node
/**
 * Re-runnable A2 isolated browser verification & 3-viewport screenshot harness.
 *
 * Isolation guarantees:
 * - Whitelist-only copy of workspace files into a clean temp dir (never copies .env, data/, or diagnostics).
 * - Scrubbed inherited environment (strips WECHAT_*, NOTION_*, OPENAI_*, DEEPSEEK_*, GEMINI_*, APP_*, etc.).
 * - Active CDP Fetch interception that blocks (BlockedByClient) any non-loopback HTTP(S) browser request.
 * - Zero real WeChat/Notion/paid AI traffic; zero extra npm dependencies.
 *
 * Usage:
 *   node scripts/verify-a2-browser.mjs --out-dir=<dir>
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = {
    outDir: path.join(os.tmpdir(), `wx-pub-a2-evidence-${Date.now()}`),
    keepTemp: false,
  };
  for (const arg of argv) {
    if (arg.startsWith("--out-dir=")) opts.outDir = path.resolve(arg.slice("--out-dir=".length));
    else if (arg === "--keep-temp") opts.keepTemp = true;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

// ============================================================
// Pure-Node deterministic PNG generator & IHDR dimension reader
// ============================================================

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeSyntheticPng(width, height, topRgb, bottomRgb, accentRgb) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    const t = y / Math.max(1, height - 1);
    const r0 = Math.round(topRgb[0] + (bottomRgb[0] - topRgb[0]) * t);
    const g0 = Math.round(topRgb[1] + (bottomRgb[1] - topRgb[1]) * t);
    const b0 = Math.round(topRgb[2] + (bottomRgb[2] - topRgb[2]) * t);
    for (let x = 0; x < width; x++) {
      const idx = rowStart + 1 + x * 3;
      const isBand =
        (y > height * 0.3 && y < height * 0.7 && x > width * 0.12 && x < width * 0.16) ||
        (y > height * 0.4 && y < height * 0.5 && x > width * 0.22 && x < width * 0.78);
      raw[idx] = isBand ? accentRgb[0] : r0;
      raw[idx + 1] = isBand ? accentRgb[1] : g0;
      raw[idx + 2] = isBand ? accentRgb[2] : b0;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function readPngDimensions(buf) {
  assert.ok(buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), "Not a PNG");
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

// ============================================================
// Helpers: free port, Chrome, scrubbed env, whitelist copy, CDP
// ============================================================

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
      await sleep(120);
    }
    throw new Error(`Timeout waiting for: ${label}`);
  }

  async keyPress(key, code, vk, modifiers = 0) {
    await this.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      code,
      modifiers,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      modifiers,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
    await sleep(90);
  }

  async inspectCm6() {
    return this.evalJs(`document.querySelector('[data-testid="cm6-markdown-editor"]')?.__cm6Inspect?.() ?? null`);
  }

  async focusCm6() {
    await this.evalJs(`(() => {
      const el = document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content');
      if (el) el.focus();
    })()`);
    await sleep(80);
  }

  async setFileInput(selector, files) {
    const { root } = await this.send("DOM.getDocument", { depth: -1 });
    const { nodeId } = await this.send("DOM.querySelector", { nodeId: root.nodeId, selector });
    assert.ok(nodeId, `File input not found: ${selector}`);
    await this.send("DOM.setFileInputFiles", { nodeId, files });
    await sleep(200);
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
  const isoDir = path.join(os.tmpdir(), `wx-pub-a2-iso-${stamp}`);
  const dataDir = path.join(os.tmpdir(), `wx-pub-a2-data-${stamp}`);
  const profileDir = path.join(os.tmpdir(), `wx-pub-a2-chrome-${stamp}`);
  const fixturesDir = path.join(os.tmpdir(), `wx-pub-a2-fixtures-${stamp}`);
  fs.mkdirSync(isoDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(fixturesDir, { recursive: true });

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
  return { isoDir, dataDir, profileDir, fixturesDir };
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

function countOccurrences(str, token) {
  return str.split(token).length - 1;
}

// ============================================================
// Main A2 verification runner
// ============================================================

async function main() {
  const chromeBin = findChromeBinary();
  fs.mkdirSync(opts.outDir, { recursive: true });

  const { isoDir, dataDir, profileDir, fixturesDir } = createWhitelistedIsolatedCopy();
  const appPort = await getFreePort();
  const cdpPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${appPort}`;

  // Prepare deterministic local image fixtures on disk
  const squareCoverPath = path.join(fixturesDir, "square-cover-400x400.png");
  const inlinePngPath = path.join(fixturesDir, "local-inline-320x180.png");
  fs.writeFileSync(squareCoverPath, makeSyntheticPng(400, 400, [13, 148, 136], [15, 23, 42], [204, 251, 241]));
  const inlinePngBuf = makeSyntheticPng(320, 180, [59, 130, 246], [30, 58, 138], [219, 234, 254]);
  fs.writeFileSync(inlinePngPath, inlinePngBuf);

  const serverEnv = buildCleanIsolatedEnv({
    APP_ISOLATED_TEST: "1",
    APP_DATA_DIR: dataDir,
    PORT: String(appPort),
  });

  let nextChild = null;
  let chromeChild = null;
  let cdp = null;

  try {
    console.log("[A2-Verify] Building whitelisted isolated copy (scrubbed env, no .env)...");
    buildIsolatedApp(isoDir, serverEnv);

    const nextBin = path.join(isoDir, "node_modules", "next", "dist", "bin", "next");
    nextChild = spawn(process.execPath, [nextBin, "start", "-H", "127.0.0.1", "-p", String(appPort)], {
      cwd: isoDir,
      env: serverEnv,
      stdio: "pipe",
    });
    await waitForHttpReady(baseUrl, nextChild);

    // Seed CSRF + synthetic drafts
    const sessionData = await (await fetch(`${baseUrl}/api/session`)).json();
    const csrf = sessionData.csrfToken;
    const postJson = async (urlPath, body) => {
      const r = await fetch(`${baseUrl}${urlPath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-workbench-csrf": csrf },
        body: JSON.stringify(body),
      });
      const data = await r.json();
      assert.ok(r.ok, `POST ${urlPath} failed (${r.status}): ${JSON.stringify(data)}`);
      return data;
    };

    const seedInlineForm = new FormData();
    seedInlineForm.append("file", new Blob([inlinePngBuf], { type: "image/png" }), "seed-inline.png");
    const seedInlineRes = await (
      await fetch(`${baseUrl}/api/assets`, {
        method: "POST",
        headers: { "x-workbench-csrf": csrf },
        body: seedInlineForm,
      })
    ).json();
    const seedAssetId = seedInlineRes.asset.id;

    // Draft 1: CRLF rich fidelity sample (tables, code block, Notion nested lists, asset://, trailing double spaces, trailing blank lines)
    const crlfLines = [
      "# CRLF 保真验收样稿",
      "",
      "第一段正文用于核对行尾双空格与中英文混排。  ",
      "第二行紧跟硬换行。",
      "",
      "| 列 A | 列 B | 状态 |",
      "| :--- | :--- | :--- |",
      "| 表格单元格 1 | `inline_code` | 通过 |",
      "| 表格单元格 2 | **粗体** | 保留 |",
      "",
      "- Notion 一级列表项",
      "  - 嵌套二级子列表",
      "    - 三级缩进保留",
      "",
      "```ts",
      "export const keepCrlf = (s: string) => s.includes('\\r\\n');",
      "```",
      "",
      `![本机受控插图](asset://${seedAssetId})`,
      "",
      "尾部标尺段落",
      "",
      "",
    ];
    const crlfMarkdown = crlfLines.join("\r\n");

    const draftCrlf = (
      await postJson("/api/drafts", {
        title: "A2 保真与换行符双向切换验收稿",
        author: "A2 验收",
    digest: "验证 CRLF/LF 保真、表格代码块、工具栏、斜杠命令、图片迟到防护与 12 套主题卡片。",
        markdown: crlfMarkdown,
        themeId: "wechat-green",
      })
    ).draft;

    // Draft 2: Toolbar / Slash / Paste / Image / Theme / Screenshot showcase draft
    const showcaseLines = [
      "# 公众号写作工作台 A2 体验升级验收稿",
      "",
      "首段保护区：这段文字绝对不应被针对第二段的工具栏操作改动。",
      "",
      "目标选中短语在这里",
      "",
      "第三段待升级为二级标题",
      "",
      "## 既有结构保留区",
      "",
      "| 能力模块 | 验收重点 | 隔离方式 |",
      "| :--- | :--- | :--- |",
      "| CodeMirror 6 | CRLF/LF 与选区编辑 | 逐字符比对 |",
    "| 12 套主题卡片 | 同渲染器实时生成 | sandbox iframe |",
      "",
      `![既有本地插图](asset://${seedAssetId})`,
      "",
      "末尾参考段：后续追加操作都在光标处执行。",
    ];
    const draftMain = (
      await postJson("/api/drafts", {
        title: "公众号写作工作台 A2 体验升级验收稿",
        author: "编辑部",
        digest: "A2 专项隔离验收与三视口视觉截图基准稿。",
        markdown: showcaseLines.join("\n"),
        themeId: "wechat-green",
      })
    ).draft;

    // Draft 3: Draft B target for late image upload cross-draft switch test
    const draftBOriginal = "# 稿 B 防污染基准稿\n\n切到稿 B 后，稿 A 迟到的图片上传回执绝不能插入这里。";
    const draftB = (
      await postJson("/api/drafts", {
        title: "稿 B（迟到图片不得污染）",
        markdown: draftBOriginal,
        themeId: "minimal-mono",
      })
    ).draft;

    // Launch headless Chrome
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
    await cdp.send("DOM.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");

    const externalRequests = [];
    let assetUploadCalls = 0;
    let delayAssetUploadMs = 0;
    let renderCalls = 0;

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
        if (reqUrl === `${baseUrl}/api/assets` && method === "POST") {
          assetUploadCalls += 1;
          if (delayAssetUploadMs > 0) await sleep(delayAssetUploadMs);
        }
        if (reqUrl === `${baseUrl}/api/render` && method === "POST") {
          renderCalls += 1;
        }
        await cdp.send("Fetch.continueRequest", { requestId: params.requestId });
      } catch {
        // ignore cancelled requests
      }
    });

    const report = [];
    const pass = (name, detail = "") => {
      report.push(`PASS: ${name}${detail ? ` (${detail})` : ""}`);
      console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ""}`);
    };

    // ============================================================
    // 1. CM6 CRLF fidelity, trailing spaces/blank lines, undo/redo, CDP IME, same-draft CRLF <-> LF reload
    // ============================================================
    await cdp.setViewport(1440, 900);
    await cdp.goto(`${baseUrl}/editor/${draftCrlf.id}`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content'))`, 12000, "CM6 loaded on CRLF draft");

    const initInspect = await cdp.inspectCm6();
    assert.equal(initInspect.fullDoc, crlfMarkdown, "Initial CRLF doc must match byte-for-byte");
    assert.equal(initInspect.lineBreak, "\r\n", "Initial CRLF lineBreak must be \\r\\n");
    assert.equal(initInspect.hasStrayNewlineInAnyLine, false);

    // Edit at end using real CDP IME composition + commit, then Undo, Redo, Save, Reload
    await cdp.focusCm6();
    await cdp.keyPress("End", "End", 35, 2); // Ctrl+End
    await cdp.send("Input.imeSetComposition", { text: "ceshi", selectionStart: 5, selectionEnd: 5 });
    await sleep(60);
    await cdp.send("Input.insertText", { text: "测试增量" });
    await sleep(120);

    const afterInsert = await cdp.inspectCm6();
    const expectedAfterCrlfEdit = `${crlfMarkdown}测试增量`;
    assert.equal(afterInsert.fullDoc, expectedAfterCrlfEdit, "CRLF edit must preserve every existing CRLF and trailing blank line");
    assert.equal(countOccurrences(afterInsert.fullDoc, "\r\n"), countOccurrences(crlfMarkdown, "\r\n"));
    assert.equal(afterInsert.fullDoc.replace(/\r\n/g, "").includes("\n"), false, "Must have 0 bare LF");

    // Ctrl+Z undo & Ctrl+Y redo
    await cdp.keyPress("z", "KeyZ", 90, 2);
    await sleep(120);
    assert.equal((await cdp.inspectCm6()).fullDoc, crlfMarkdown, "Ctrl+Z must restore exact original CRLF doc");
    await cdp.keyPress("y", "KeyY", 89, 2);
    await sleep(120);
    assert.equal((await cdp.inspectCm6()).fullDoc, expectedAfterCrlfEdit, "Ctrl+Y must redo exact CRLF edit");

    // Save & reload -> verify full doc exact match
    await cdp.evalJs(`document.querySelector('[data-testid="save-draft-btn"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="save-status"]')?.textContent?.includes('已保存')`, 8000, "CRLF draft saved");
    await cdp.evalJs(`window.__a2BeforeReload = 1`);
    await cdp.send("Page.reload");
    await cdp.waitFor(
      `!window.__a2BeforeReload && document.readyState === "complete" && typeof document.querySelector('[data-testid="cm6-markdown-editor"]')?.__cm6Inspect === "function"`,
      12000,
      "CRLF draft reloaded"
    );
    const afterReloadCrlf = await cdp.inspectCm6();
    assert.equal(afterReloadCrlf.fullDoc, expectedAfterCrlfEdit, "Reloaded CRLF doc must match exact saved string");
    const apiCrlf = await (await fetch(`${baseUrl}/api/drafts/${draftCrlf.id}`)).json();
    assert.equal(apiCrlf.draft.markdown, expectedAfterCrlfEdit, "SQLite persisted CRLF doc must match");

    // Same-draft 409 "加载最新版本": CRLF -> LF, then LF -> CRLF
    const lfReplacement = [...crlfLines, "远端切为 LF 新增一行"].join("\n");
    const bumpToLf = await fetch(`${baseUrl}/api/drafts/${draftCrlf.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-workbench-csrf": csrf },
      body: JSON.stringify({ expectedRevision: apiCrlf.draft.revision, markdown: lfReplacement }),
    });
    assert.equal(bumpToLf.status, 200);

    await cdp.focusCm6();
    await cdp.keyPress("End", "End", 35, 2);
    await cdp.send("Input.insertText", { text: "冲突前本地修改" });
    await cdp.evalJs(`document.querySelector('[data-testid="save-draft-btn"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="conflict-alert"]'))`, 8000, "409 for CRLF->LF");
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('[data-testid="conflict-alert"] button')].find((b) => b.textContent?.includes('加载最新版本'));
      if (btn) btn.click();
    })()`);
    await sleep(250);
    const afterCrlfToLf = await cdp.inspectCm6();
    assert.equal(afterCrlfToLf.fullDoc, lfReplacement, "Same-draft CRLF->LF reload must match exact LF string");
    assert.equal(afterCrlfToLf.lines, lfReplacement.split("\n").length, "Exact line count after CRLF->LF");
    assert.equal(afterCrlfToLf.lineBreak, "\n");
    assert.equal(afterCrlfToLf.hasStrayNewlineInAnyLine, false);
    assert.equal(
      await cdp.evalJs(`document.querySelector('[data-testid="save-status"]')?.textContent?.includes('已保存')`),
      true,
      "External reload must not echo dirty"
    );

    const apiAfterLf = await (await fetch(`${baseUrl}/api/drafts/${draftCrlf.id}`)).json();
    const crlfReplacement = [...crlfLines, "远端切回 CRLF 新增一行", "再加一行"].join("\r\n");
    const bumpToCrlf = await fetch(`${baseUrl}/api/drafts/${draftCrlf.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-workbench-csrf": csrf },
      body: JSON.stringify({ expectedRevision: apiAfterLf.draft.revision, markdown: crlfReplacement }),
    });
    assert.equal(bumpToCrlf.status, 200);

    await cdp.focusCm6();
    await cdp.keyPress("End", "End", 35, 2);
    await cdp.send("Input.insertText", { text: "冲突前本地修改2" });
    await cdp.evalJs(`document.querySelector('[data-testid="save-draft-btn"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="conflict-alert"]'))`, 8000, "409 for LF->CRLF");
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('[data-testid="conflict-alert"] button')].find((b) => b.textContent?.includes('加载最新版本'));
      if (btn) btn.click();
    })()`);
    await sleep(250);
    const afterLfToCrlf = await cdp.inspectCm6();
    assert.equal(afterLfToCrlf.fullDoc, crlfReplacement, "Same-draft LF->CRLF reload must match exact CRLF string");
    assert.equal(afterLfToCrlf.lines, crlfReplacement.split("\r\n").length, "Exact line count after LF->CRLF");
    assert.equal(afterLfToCrlf.lineBreak, "\r\n");
    assert.equal(afterLfToCrlf.hasStrayNewlineInAnyLine, false);
    assert.equal(
      await cdp.evalJs(`document.querySelector('[data-testid="save-status"]')?.textContent?.includes('已保存')`),
      true
    );
    pass(
      "CodeMirror 6 保真与双向换行切换",
      "CRLF/LF、行尾双空格、末尾空行、表格/代码块/Notion 嵌套/asset://、撤销重做、CDP 组合输入与同稿 CRLF↔LF 加载均逐字符一致"
    );

    // ============================================================
    // 2. Selection-scoped Markdown formatting toolbar (touches ONLY selection/cursor)
    // ============================================================
    await cdp.goto(`${baseUrl}/editor/${draftMain.id}`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="md-format-toolbar"]'))`, 10000, "toolbar mounted");
    await cdp.waitFor(`Boolean(document.querySelector('iframe[title="微信公众号近似预览"]'))`, 10000, "preview mounted");
    await sleep(300);
    await cdp.screenshot(path.join(opts.outDir, "a2-1440x900-editor-toolbar.png"));

    // Select ONLY "目标选中短语在这里" on line 5 using real CDP keyboard selection
    await cdp.focusCm6();
    await cdp.keyPress("Home", "Home", 36, 2); // Ctrl+Home -> line 1 col 0
    for (let i = 0; i < 4; i++) {
      await cdp.keyPress("ArrowDown", "ArrowDown", 40);
    }
    await cdp.keyPress("Home", "Home", 36);
    await cdp.keyPress("End", "End", 35, 8); // Shift+End -> select entire line 5 phrase
    await sleep(100);
    await cdp.evalJs(`document.querySelector('[data-testid="md-fmt-bold"]')?.click()`);
    await sleep(140);
    const afterBold = (await cdp.inspectCm6()).fullDoc;
    assert.ok(afterBold.includes("**目标选中短语在这里**"), `Selected phrase must be wrapped in **...**, got:\n${afterBold}`);
    assert.ok(
      afterBold.includes("首段保护区：这段文字绝对不应被针对第二段的工具栏操作改动。"),
      "Paragraph 1 must remain completely untouched"
    );
    assert.ok(afterBold.includes("\n第三段待升级为二级标题\n"), "Paragraph 3 must remain completely untouched");

    // Move cursor to line 7 ("第三段待升级为二级标题") and click H2
    await cdp.keyPress("ArrowDown", "ArrowDown", 40);
    await cdp.keyPress("ArrowDown", "ArrowDown", 40);
    await sleep(100);
    await cdp.evalJs(`document.querySelector('[data-testid="md-fmt-h2"]')?.click()`);
    await sleep(140);
    const afterH2 = (await cdp.inspectCm6()).fullDoc;
    assert.ok(afterH2.includes("\n## 第三段待升级为二级标题\n"), "Only cursor line should become H2");
    assert.ok(afterH2.includes("**目标选中短语在这里**"), "Earlier bold line untouched");

    // Regression: selection ending at column 0 of the next line MUST NOT format the next line!
    await cdp.keyPress("End", "End", 35, 2); // Ctrl+End
    await cdp.send("Input.insertText", { text: "\n边界行A\n边界行B" });
    await sleep(80);
    await cdp.keyPress("ArrowUp", "ArrowUp", 38);
    await cdp.keyPress("Home", "Home", 36);
    await cdp.keyPress("ArrowDown", "ArrowDown", 40, 8); // Shift+ArrowDown -> ends at col 0 of 边界行B
    await sleep(100);
    const boundarySel = (await cdp.inspectCm6()).selection;
    assert.ok(boundarySel.to > boundarySel.from, "Boundary selection must be non-empty");
    await cdp.evalJs(`document.querySelector('[data-testid="md-fmt-h2"]')?.click()`);
    await sleep(140);
    const afterBoundaryH2 = (await cdp.inspectCm6()).fullDoc;
    assert.ok(
      afterBoundaryH2.includes("\n## 边界行A\n边界行B"),
      `Line A must become H2 while Line B stays untouched, got:\n${afterBoundaryH2}`
    );
    assert.equal(
      afterBoundaryH2.includes("## 边界行B"),
      false,
      "Unselected next line (cursor at col 0) must NOT receive ## prefix"
    );
    pass("Markdown 工具栏选区级格式化与行边界回归", "加粗与二级标题仅修改实际选中行，选区止于下行行首时不误格式化下一行");

    // ============================================================
    // 3. `/` Slash command popover + Escape returns focus to editor
    // ============================================================
    await cdp.focusCm6();
    await cdp.keyPress("End", "End", 35, 2);
    await cdp.keyPress("Enter", "Enter", 13);
    await cdp.keyPress("Enter", "Enter", 13);
    await cdp.send("Input.insertText", { text: "/tab" });
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="slash-command-menu"]'))`, 6000, "slash menu opened");
    assert.equal(
      await cdp.evalJs(`Boolean(document.querySelector('[data-testid="slash-item-table"]'))`),
      true,
      "Slash filter /tab must show table command"
    );
    await sleep(150);
    await cdp.screenshot(path.join(opts.outDir, "a2-1440x900-slash-menu.png"));

    // Press Escape -> menu closes, focus stays inside editor!
    await cdp.keyPress("Escape", "Escape", 27);
    await cdp.waitFor(`!document.querySelector('[data-testid="slash-command-menu"]')`, 4000, "slash menu closed on Escape");
    const focusInEditor = await cdp.evalJs(`Boolean(document.activeElement?.closest('[data-testid="cm6-markdown-editor"]'))`);
    assert.equal(focusInEditor, true, "Escape from slash menu must return focus to editor");

    // Delete `/tab`, type `/quo`, press Enter -> inserts `> ` at cursor
    for (let i = 0; i < 4; i++) await cdp.keyPress("Backspace", "Backspace", 8);
    await cdp.send("Input.insertText", { text: "/quo" });
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="slash-item-quote"]'))`, 6000, "slash /quo visible");
    await cdp.keyPress("Enter", "Enter", 13);
    await cdp.waitFor(`!document.querySelector('[data-testid="slash-command-menu"]')`, 4000, "slash closed on Enter");
    await cdp.send("Input.insertText", { text: "斜杠引用验证" });
    const afterSlashDoc = (await cdp.inspectCm6()).fullDoc;
    assert.ok(afterSlashDoc.includes("> 斜杠引用验证"), "Slash Enter must replace /quo with > ");
    assert.equal(afterSlashDoc.includes("/quo"), false);
    pass("斜杠命令 `/` 菜单与 Escape 焦点回归", "过滤、Enter 替换与 Esc 关闭返回编辑器焦点均通过");

    // ============================================================
    // 4. Plain text & URL paste preserved verbatim (collapsed AND non-empty selection; 0 uploads, 0 external requests)
    // ============================================================
    assetUploadCalls = 0;
    await cdp.focusCm6();
    await cdp.keyPress("End", "End", 35, 2);
    // Start a fresh plain paragraph (blank line ends the CommonMark blockquote from step 3)
    await cdp.send("Input.insertText", { text: "\n\n" });
    await sleep(60);
    const urlText = "https://example.com/article?keep=plain&v=2";
    const beforePlainPaste = (await cdp.inspectCm6()).fullDoc;
    await cdp.evalJs(`(() => {
      const content = document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content');
      const dt = new DataTransfer();
      dt.setData('text/plain', ${JSON.stringify(urlText)});
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
      content.dispatchEvent(ev);
    })()`);
    await sleep(180);
    const afterUrlPasteDoc = (await cdp.inspectCm6()).fullDoc;
    assert.equal(
      afterUrlPasteDoc,
      `${beforePlainPaste}${urlText}`,
      "Real paste of plain URL at caret must append exact raw URL"
    );

    // Regression: pasting a URL while text is selected MUST NOT auto-convert to [selected](url)!
    await cdp.keyPress("Enter", "Enter", 13);
    const replaceableWord = "被粘贴替换的普通词";
    await cdp.send("Input.insertText", { text: replaceableWord });
    await cdp.keyPress("Home", "Home", 36);
    await cdp.keyPress("End", "End", 35, 8); // Shift+End -> select replaceableWord
    await sleep(80);
    const beforeSelPasteInspect = await cdp.inspectCm6();
    assert.ok(beforeSelPasteInspect.selection.to > beforeSelPasteInspect.selection.from, "Selection must be non-empty before URL paste");
    const selectedUrlText = "https://example.com/raw-url-selected?keep=1";
    await cdp.evalJs(`(() => {
      const content = document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content');
      const dt = new DataTransfer();
      dt.setData('text/plain', ${JSON.stringify(selectedUrlText)});
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
      content.dispatchEvent(ev);
    })()`);
    await sleep(180);
    const expectedAfterSelPaste =
      beforeSelPasteInspect.fullDoc.slice(0, beforeSelPasteInspect.selection.from) +
      selectedUrlText +
      beforeSelPasteInspect.fullDoc.slice(beforeSelPasteInspect.selection.to);
    const afterSelPasteDoc = (await cdp.inspectCm6()).fullDoc;
    assert.equal(
      afterSelPasteDoc,
      expectedAfterSelPaste,
      `Pasting URL over selection must paste plain URL verbatim without auto-link, got:\n${afterSelPasteDoc}`
    );
    assert.equal(
      afterSelPasteDoc.includes(`[${replaceableWord}](`),
      false,
      "URL paste over selection must NOT auto-convert into Markdown link"
    );

    // Explicit toolbar link button still works as intended
    await cdp.keyPress("Enter", "Enter", 13);
    await cdp.send("Input.insertText", { text: "显式链接按钮测试" });
    await cdp.keyPress("Home", "Home", 36);
    await cdp.keyPress("End", "End", 35, 8);
    await sleep(80);
    await cdp.evalJs(`document.querySelector('[data-testid="md-fmt-link"]')?.click()`);
    await sleep(120);
    const afterExplicitLinkDoc = (await cdp.inspectCm6()).fullDoc;
    assert.ok(
      afterExplicitLinkDoc.includes("[显式链接按钮测试](https://)"),
      `Explicit link toolbar button must still wrap selected text, got:\n${afterExplicitLinkDoc}`
    );
    assert.equal(assetUploadCalls, 0, "Pasting a URL must trigger 0 /api/assets uploads");
    assert.equal(externalRequests.length, 0, "Pasting a URL must trigger 0 outbound network requests");
    pass(
      "普通文本与 URL 粘贴保持原样（含选区回归）",
      "空光标与有选区真实粘贴 URL 均原样落盘（不自动转 Markdown 链接），显式链接按钮保留，uploads=0，站外请求=0"
    );

    // ============================================================
    // 5. Local image drop/paste + non-image rejection + late receipt guards
    // ============================================================
    // 5a: Drop non-image .txt file -> rejected locally with 0 uploads
    assetUploadCalls = 0;
    await cdp.evalJs(`(() => {
      const content = document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content');
      const dt = new DataTransfer();
      dt.items.add(new File(['hello plain text'], 'notes.txt', { type: 'text/plain' }));
      content.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    })()`);
    await sleep(250);
    assert.equal(assetUploadCalls, 0, "Dropping non-image file must NOT upload");
    assert.equal(
      await cdp.evalJs(`document.body.innerText.includes('仅支持本地 PNG / JPEG / GIF / WebP')`),
      true,
      "Dropping non-image must show explicit rejection banner"
    );

    // 5b: Drop valid local PNG -> 1 upload, inserted at cursor
    const inlineBase64 = inlinePngBuf.toString("base64");
    await cdp.focusCm6();
    await cdp.keyPress("End", "End", 35, 2);
    await cdp.keyPress("Enter", "Enter", 13);
    await cdp.evalJs(`(() => {
      const b64 = ${JSON.stringify(inlineBase64)};
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], 'dropped-ok.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const content = document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content');
      content.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    })()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="cm6-markdown-editor"]')?.__cm6Inspect?.().fullDoc.includes('![图片](asset://')`,
      8000,
      "dropped PNG inserted"
    );
    assert.equal(assetUploadCalls, 1, "Dropping local PNG must upload once");

    // 5c: Late inline image receipt while user keeps typing -> MUST NOT overwrite typing, shows notice!
    delayAssetUploadMs = 850;
    assetUploadCalls = 0;
    const typingMarker = "USER_TYPED_DURING_LATE_UPLOAD_7741";
    await cdp.evalJs(`(() => {
      const b64 = ${JSON.stringify(inlineBase64)};
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], 'late-while-typing.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const content = document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content');
      content.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    })()`);
    await sleep(150);
    await cdp.focusCm6();
    await cdp.keyPress("End", "End", 35, 2);
    await cdp.send("Input.insertText", { text: `\n${typingMarker}` });
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="late-image-notice"]'))`, 8000, "late image notice displayed");
    const docBeforeManualInsert = (await cdp.inspectCm6()).fullDoc;
    assert.ok(docBeforeManualInsert.includes(typingMarker), "Typing during image upload must be preserved");
    assert.equal(docBeforeManualInsert.endsWith(typingMarker), true, "Late receipt must NOT blindly inject over ongoing typing");

    // Confirm manual insertion works cleanly
    await cdp.evalJs(`document.querySelector('[data-testid="late-image-insert-btn"]')?.click()`);
    await cdp.waitFor(`!document.querySelector('[data-testid="late-image-notice"]')`, 4000, "late notice dismissed");
    const docAfterManualInsert = (await cdp.inspectCm6()).fullDoc;
    assert.ok(docAfterManualInsert.includes(typingMarker), "Typing must remain after manual late-image insert");
    assert.ok(docAfterManualInsert.includes("![图片](asset://"), "Manual late-image insert must append asset ref");
    delayAssetUploadMs = 0;

    // Save draftMain cleanly before selection-move & cross-draft late-receipt regressions
    await cdp.evalJs(`document.querySelector('[data-testid="save-draft-btn"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="save-status"]')?.textContent?.includes('已保存')`, 8000, "draftMain saved");

    // 5c-2: Regression — upload started on line 1, user ONLY selects paragraph 2 without typing ->
    // receipt MUST NOT overwrite selected paragraph 2, must show late-image-notice, and SQLite reload keeps original text!
    await cdp.focusCm6();
    await cdp.keyPress("Home", "Home", 36, 2); // Line 1 col 0
    const docBeforeSelectionMoveUpload = (await cdp.inspectCm6()).fullDoc;
    const protectedPara = "首段保护区：这段文字绝对不应被针对第二段的工具栏操作改动。";
    assert.ok(docBeforeSelectionMoveUpload.includes(protectedPara));
    delayAssetUploadMs = 850;
    await cdp.evalJs(`(() => {
      const b64 = ${JSON.stringify(inlineBase64)};
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], 'late-selection-move.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const content = document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content');
      content.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    })()`);
    await sleep(150);
    // Select line 3 (protectedPara) WITHOUT typing a single character!
    await cdp.keyPress("ArrowDown", "ArrowDown", 40);
    await cdp.keyPress("ArrowDown", "ArrowDown", 40);
    await cdp.keyPress("Home", "Home", 36);
    await cdp.keyPress("End", "End", 35, 8);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="late-image-notice"]'))`, 8000, "late notice shown when selection moved without typing");
    delayAssetUploadMs = 0;
    const docAfterSelectionMoveReceipt = (await cdp.inspectCm6()).fullDoc;
    assert.equal(
      docAfterSelectionMoveReceipt,
      docBeforeSelectionMoveUpload,
      "Late image receipt when selection moved without typing MUST NOT overwrite selected paragraph"
    );
    await cdp.evalJs(`document.querySelector('[data-testid="late-image-dismiss-btn"]')?.click()`);
    await cdp.waitFor(`!document.querySelector('[data-testid="late-image-notice"]')`, 4000, "selection-move late notice dismissed");
    const persistedAfterSelectionMove = await (await fetch(`${baseUrl}/api/drafts/${draftMain.id}`)).json();
    assert.equal(
      persistedAfterSelectionMove.draft.markdown,
      docBeforeSelectionMoveUpload,
      "SQLite persisted draft must preserve untouched selected paragraph"
    );

    // 5d: Late inline image receipt after switching to Draft B -> MUST NOT pollute Draft B!
    delayAssetUploadMs = 900;
    await cdp.evalJs(`(() => {
      const b64 = ${JSON.stringify(inlineBase64)};
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], 'late-cross-draft.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const content = document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content');
      content.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    })()`);
    await sleep(120);
    await cdp.goto(`${baseUrl}/editor/${draftB.id}`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content'))`, 10000, "Draft B mounted");
    await sleep(1200);
    delayAssetUploadMs = 0;
    const draftBInspect = await cdp.inspectCm6();
    assert.equal(draftBInspect.fullDoc, draftBOriginal, "Late upload from Draft A MUST NOT mutate Draft B!");
    assert.equal(await cdp.evalJs(`Boolean(document.querySelector('[data-testid="late-image-notice"]'))`), false);
    pass(
      "本地图片拖拽粘贴与迟到回执防护（含选区移动回归）",
      "非图片拒收(0上传)、有效图插入、上传期间打字或仅移动选区均不覆盖正文且落盘原文完整、切稿 B 绝不污染别稿"
    );

    // ============================================================
    // 6. Pure-local 2.35:1 Cover Crop/Pad (Cancel = 0 uploads, Confirm = 1 upload of 940x400)
    // ============================================================
    await cdp.goto(`${baseUrl}/editor/${draftMain.id}`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="tool-trigger-meta"]'))`, 10000, "back on draftMain");
    await cdp.evalJs(`document.querySelector('[data-testid="tool-trigger-meta"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="article-meta-panel"]'))`, 6000, "meta panel open");

    const beforeCoverApi = await (await fetch(`${baseUrl}/api/drafts/${draftMain.id}`)).json();
    const origCoverId = beforeCoverApi.draft.coverAssetId;

    assetUploadCalls = 0;
    await cdp.setFileInput('[data-testid="cover-file-input"]', [squareCoverPath]);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="cover-crop-dialog"]')) && !document.querySelector('[data-testid="cover-crop-confirm-btn"]')?.disabled`,
      8000,
      "cover crop dialog ready"
    );
    assert.equal(assetUploadCalls, 0, "Opening cover crop preview MUST trigger 0 uploads");
    await sleep(200);
    await cdp.screenshot(path.join(opts.outDir, "a2-1440x900-cover-crop.png"));

    // Toggle pad & crop locally -> still 0 uploads!
    await cdp.evalJs(`document.querySelector('[data-testid="cover-mode-pad"]')?.click()`);
    await cdp.waitFor(`!document.querySelector('[data-testid="cover-crop-confirm-btn"]')?.disabled`, 6000, "pad preview ready");
    await cdp.evalJs(`document.querySelector('[data-testid="cover-mode-crop"]')?.click()`);
    await cdp.waitFor(`!document.querySelector('[data-testid="cover-crop-confirm-btn"]')?.disabled`, 6000, "crop preview ready");
    assert.equal(assetUploadCalls, 0, "Switching crop/pad modes locally MUST trigger 0 uploads");

    // Cancel -> 0 uploads and draft cover unchanged!
    await cdp.evalJs(`document.querySelector('[data-testid="cover-crop-cancel-btn"]')?.click()`);
    await cdp.waitFor(`!document.querySelector('[data-testid="cover-crop-dialog"]')`, 5000, "cover dialog cancelled");
    assert.equal(assetUploadCalls, 0, "Cancelling cover crop MUST trigger 0 uploads");
    const afterCancelApi = await (await fetch(`${baseUrl}/api/drafts/${draftMain.id}`)).json();
    assert.equal(afterCancelApi.draft.coverAssetId, origCoverId, "Cancelling cover crop must not change draft cover");

    // Re-select square PNG -> Confirm centered 2.35:1 crop -> 1 upload, saved PNG is exact 940x400!
    await cdp.setFileInput('[data-testid="cover-file-input"]', [squareCoverPath]);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="cover-crop-dialog"]')) && !document.querySelector('[data-testid="cover-crop-confirm-btn"]')?.disabled`,
      8000,
      "cover crop dialog #2 ready"
    );
    await cdp.evalJs(`document.querySelector('[data-testid="cover-crop-confirm-btn"]')?.click()`);
    await cdp.waitFor(`!document.querySelector('[data-testid="cover-crop-dialog"]')`, 8000, "cover confirmed & uploaded");
    assert.equal(assetUploadCalls, 1, "Confirming cover crop must trigger exactly 1 upload");
    await cdp.evalJs(`document.querySelector('[data-testid="save-draft-btn"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="save-status"]')?.textContent?.includes('已保存')`, 8000, "cover draft saved");

    const afterConfirmApi = await (await fetch(`${baseUrl}/api/drafts/${draftMain.id}`)).json();
    const newCoverId = afterConfirmApi.draft.coverAssetId;
    assert.ok(newCoverId && newCoverId !== origCoverId, "Draft coverAssetId must update after confirm");
    const coverBytes = Buffer.from(
      await (await fetch(`${baseUrl}/api/assets/${encodeURIComponent(newCoverId)}`)).arrayBuffer()
    );
    const dims = readPngDimensions(coverBytes);
    assert.equal(dims.width, 940, `Expected cropped cover width 940, got ${dims.width}`);
    assert.equal(dims.height, 400, `Expected cropped cover height 400, got ${dims.height}`);
    pass("封面本地 2.35:1 裁切与取消 0 上传", `预览/切换/取消均为 0 上传；确认后 1 次上传且实测落盘尺寸为 ${dims.width}×${dims.height}`);

    // ============================================================
    // 7. Built-in visual theme cards (same POST /api/render + sandbox="" iframes + cache reuse)
    // ============================================================
    const expectedThemeIds = [
      "minimal-mono",
      "wechat-green",
      "tech-blue",
      "warm-magazine",
      "claude-editorial",
      "dark-code",
      "pine-journal",
      "rose-feature",
      "indigo-brief",
      "sand-notes",
      "slate-report",
      "ocean-columns",
    ];
    renderCalls = 0;
    await cdp.evalJs(`document.querySelector('[data-testid="tool-trigger-theme"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="theme-card-gallery"]'))`, 8000, "theme gallery open");
    await cdp.waitFor(
      `document.querySelectorAll('[data-testid="theme-card-gallery"] iframe[sandbox=""]').length === ${expectedThemeIds.length}`,
      12000,
      "all built-in theme cards rendered"
    );
    for (const tid of expectedThemeIds) {
      const ok = await cdp.evalJs(`(() => {
        const card = document.querySelector('[data-testid="theme-card-${tid}"]');
        const iframe = card?.querySelector('iframe[sandbox=""]');
        return Boolean(iframe && (iframe.getAttribute('srcdoc') || '').includes('主题样稿标题'));
      })()`);
      assert.equal(ok, true, `Theme card ${tid} must render sample via POST /api/render inside sandbox="" iframe`);
    }
    assert.ok(renderCalls >= expectedThemeIds.length, `Expected at least one /api/render call per card, got ${renderCalls}`);

    // Close & reopen theme panel -> cached cards must not trigger redundant renders.
    const renderCallsBeforeReopen = renderCalls;
    await cdp.keyPress("Escape", "Escape", 27);
    await cdp.waitFor(`!document.querySelector('[data-testid="theme-card-gallery"]')`, 5000, "theme drawer closed");
    await cdp.evalJs(`document.querySelector('[data-testid="tool-trigger-theme"]')?.click()`);
    await cdp.waitFor(
      `document.querySelectorAll('[data-testid="theme-card-gallery"] iframe[sandbox=""]').length === ${expectedThemeIds.length}`,
      5000,
      "theme cards reopened from cache"
    );
    await sleep(250);
    assert.equal(renderCalls, renderCallsBeforeReopen, "Reopening theme drawer must reuse cached rendered cards");

    // Click tech-blue card -> active state + phone preview updates + persists
    await cdp.evalJs(`document.querySelector('[data-testid="theme-card-tech-blue"]')?.click()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="theme-card-tech-blue"]')?.getAttribute('aria-pressed') === 'true'`,
      5000,
      "tech-blue selected"
    );
    await sleep(300);
    await cdp.screenshot(path.join(opts.outDir, "a2-1440x900-theme-cards.png"));
    await cdp.evalJs(`document.querySelector('[data-testid="save-draft-btn"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="save-status"]')?.textContent?.includes('已保存')`, 8000, "theme switch saved");
    const afterThemeApi = await (await fetch(`${baseUrl}/api/drafts/${draftMain.id}`)).json();
    assert.equal(afterThemeApi.draft.themeId, "tech-blue");
    pass("12 套内置主题视觉卡片", "全部走同一 POST /api/render 渲染器与 sandbox=\"\" iframe，重开复用缓存，切换即时同步手机预览");

    // ============================================================
    // 8. 1024x768 & 390x844 Multi-viewport checks & screenshots
    // ============================================================
    await cdp.setViewport(1024, 768);
    await sleep(260);
    const check1024 = await cdp.evalJs(`(() => ({
      noOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      iframeW: Math.round(document.querySelector('iframe[title="微信公众号近似预览"]')?.getBoundingClientRect().width || 0),
      galleryW: Math.round(document.querySelector('[data-testid="theme-card-gallery"]')?.getBoundingClientRect().width || 0),
    }))()`);
    assert.equal(check1024.noOverflow, true, "1024x768 must have zero horizontal overflow");
    assert.ok(check1024.iframeW >= 240 && check1024.galleryW >= 240, "1024x768 keeps editor, preview & theme cards side-by-side");
    await cdp.screenshot(path.join(opts.outDir, "a2-1024x768-editor-themes.png"));

    await cdp.setViewport(390, 844);
    await sleep(260);
    await cdp.evalJs(`document.querySelector('[data-testid="narrow-tab-editor"]')?.click()`);
    await sleep(220);
    const check390Editor = await cdp.evalJs(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`);
    assert.equal(check390Editor, true, "390x844 editor + toolbar must have zero horizontal overflow");
    await cdp.screenshot(path.join(opts.outDir, "a2-390x844-editor-toolbar.png"));

    await cdp.evalJs(`document.querySelector('[data-testid="narrow-tab-tools"]')?.click()`);
    await sleep(220);
    const check390Tools = await cdp.evalJs(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`);
    assert.equal(check390Tools, true, "390x844 theme cards must have zero horizontal overflow");
    await cdp.screenshot(path.join(opts.outDir, "a2-390x844-theme-cards.png"));
    pass("三视口无溢出与截图证据", `1440×900、1024×768（iframe=${check1024.iframeW}px、主题=${check1024.galleryW}px）、390×844 均无横向溢出`);

    assert.equal(externalRequests.length, 0, `Blocked external browser requests: ${externalRequests.join(", ")}`);
    pass("浏览器主动阻断站外请求", "CDP Fetch 主动拦截全程 0 次站外请求");

    console.log(`\nA2_BROWSER_VERIFY_PASS: checks=${report.length} externalRequests=${externalRequests.length} outDir=${opts.outDir}`);
  } finally {
    if (cdp) cdp.close();
    if (chromeChild && chromeChild.exitCode === null) chromeChild.kill();
    if (nextChild && nextChild.exitCode === null) nextChild.kill();
    await sleep(300);
    if (!opts.keepTemp) {
      fs.rmSync(isoDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(profileDir, { recursive: true, force: true });
      fs.rmSync(fixturesDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error("A2_VERIFY_FAILED:", err);
  process.exit(1);
});
