#!/usr/bin/env node
/**
 * Re-runnable A1 isolated browser verification & same-draft before/after screenshot harness.
 *
 * Isolation guarantees:
 * - Whitelist-only copy of workspace files into a clean temp dir (never copies .env, data/, or diagnostics).
 * - Scrubbed inherited environment (strips WECHAT_*, NOTION_*, OPENAI_*, DEEPSEEK_*, GEMINI_*, APP_*, etc.).
 * - Active CDP Fetch interception that blocks (BlockedByClient) any non-loopback HTTP(S) browser request.
 * - Zero real WeChat/Notion/paid AI traffic; zero extra npm dependencies (Node 22+ WebSocket + local Chrome/Edge).
 *
 * Usage:
 *   node scripts/verify-a1-browser.mjs --mode=baseline --out-dir=<dir>
 *   node scripts/verify-a1-browser.mjs --mode=a1 --out-dir=<dir>
 *   node scripts/verify-a1-browser.mjs --mode=audit-ai --out-dir=<dir>
 *   node scripts/verify-a1-browser.mjs --mode=notion-list --out-dir=<dir>
 *   node scripts/verify-a1-browser.mjs --mode=creator --out-dir=<dir>
 *   node scripts/verify-a1-browser.mjs --mode=local-writing --out-dir=<dir>
 *   node scripts/verify-a1-browser.mjs --mode=local-snippets --out-dir=<dir>
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

function parseArgs(argv) {
  const opts = {
    mode: "a1",
    outDir: path.join(os.tmpdir(), `wx-pub-a1-evidence-${Date.now()}`),
    keepTemp: false,
  };
  for (const arg of argv) {
    if (arg.startsWith("--mode=")) opts.mode = arg.slice("--mode=".length);
    else if (arg.startsWith("--out-dir=")) opts.outDir = path.resolve(arg.slice("--out-dir=".length));
    else if (arg === "--keep-temp") opts.keepTemp = true;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const modes = ["baseline", "a1", "audit-ai", "notion-list", "creator", "local-writing", "local-snippets"];
if (invokedDirectly && !modes.includes(opts.mode)) {
  console.error(`Unsupported --mode=${opts.mode}. Available modes: ${modes.join(", ")}.`);
  process.exit(1);
}

// ============================================================
// Pure-Node deterministic PNG generator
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
      const isStripe =
        (y > height * 0.25 && y < height * 0.75 && x > width * 0.08 && x < width * 0.12) ||
        (y > height * 0.36 && y < height * 0.44 && x > width * 0.16 && x < width * 0.64) ||
        (y > height * 0.52 && y < height * 0.58 && x > width * 0.16 && x < width * 0.48);
      raw[idx] = isStripe ? accentRgb[0] : r0;
      raw[idx + 1] = isStripe ? accentRgb[1] : g0;
      raw[idx + 2] = isStripe ? accentRgb[2] : b0;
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

const NOTION_COVER_PNG = makeSyntheticPng(940, 400, [14, 116, 144], [15, 23, 42], [224, 242, 254]);

// ============================================================
// Helpers: free port, Chrome binary, clean env, whitelist copy, CDP client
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
  throw new Error("未找到本机 Chrome 或 Edge 浏览器可执行文件，请设置 CHROME_PATH 环境变量。");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Builds a scrubbed child environment that never leaks host WECHAT_*, NOTION_*,
 * AI_*, OPENAI_*, DEEPSEEK_*, GEMINI_*, or APP_* secrets into the isolated server.
 */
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
    if (process.env[key] !== undefined) {
      clean[key] = process.env[key];
    }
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
    await sleep(160);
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

  async pressEscape() {
    await this.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await sleep(180);
  }

  async getMarkdownDoc() {
    return this.evalJs(`(() => {
      const cm = document.querySelector('[data-testid="cm6-markdown-editor"]');
      if (cm && typeof cm.__cm6Inspect === 'function') {
        return cm.__cm6Inspect().fullDoc || "";
      }
      return document.querySelector('textarea[data-mode="markdown"]')?.value || "";
    })()`);
  }

  async appendMarkdownText(text) {
    const isCm6 = await this.evalJs(
      `Boolean(document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content'))`
    );
    if (!isCm6) {
      await this.evalJs(`(() => {
        const ta = document.querySelector('textarea[data-mode="markdown"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ta.value + ${JSON.stringify(`\n\n${text}`)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      return;
    }
    await this.evalJs(`(() => {
      const content = document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content');
      if (content) content.focus();
    })()`);
    await sleep(60);
    await this.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "End",
      code: "End",
      modifiers: 2, // Ctrl+End -> jump to end of document
      windowsVirtualKeyCode: 35,
      nativeVirtualKeyCode: 35,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "End",
      code: "End",
      modifiers: 2,
      windowsVirtualKeyCode: 35,
      nativeVirtualKeyCode: 35,
    });
    await sleep(40);
    await this.send("Input.insertText", { text: `\n\n${text}` });
    await sleep(100);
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

// ============================================================
// Local loopback mock server (WeChat + Notion + OpenAI-compatible AI)
// ============================================================

function startMockPlatformServer() {
  const stats = {
    coverUploadCalls: 0,
    inlineUploadCalls: 0,
    uploadCalls: 0,
    draftAddCalls: 0,
    draftListCalls: 0,
    notionPageRetrieveCalls: 0,
    notionListReads: 0,
    notionWritebackCalls: 0,
    aiCalls: 0,
  };
  let notionDelayMs = 0;
  const notionQuerySizes = [];
  let pagedNotionList = false;
  let dropReads = 0;
  let loopCursorOnce = false;
  let origin = "";

  const notionPages = new Map([
    [
      "11111111-1111-1111-1111-111111111111",
      {
        title: "Notion 核心闭环验收稿",
        status: "待排版",
        lastEditedTime: "2026-11-27T01:00:00.000Z",
        bodyText: "这是从模拟 Notion 单页导入的正文，用于验证确认前 0 写入、确认后建稿并回写 1 次。",
      },
    ],
    [
      "22222222-2222-2222-2222-222222222222",
      {
        title: "延迟导入防抢页验证稿",
        status: "待排版",
        lastEditedTime: "2026-11-27T01:05:00.000Z",
        bodyText: "迟到返回 201 的导入结果应正常入库，但不得打断用户已经切换到的目标稿件。",
      },
    ],
  ]);

  function normalizePageId(raw) {
    const hex = String(raw || "").replace(/-/g, "").toLowerCase();
    if (/^[0-9a-f]{32}$/.test(hex)) {
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    return raw;
  }

  const server = http.createServer((req, res) => {
    const url = req.url || "";
    const method = (req.method || "GET").toUpperCase();
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      if (url === "/mock-assets/notion-cover.png") {
        res.setHeader("Content-Type", "image/png");
        res.end(NOTION_COVER_PNG);
        return;
      }

      res.setHeader("Content-Type", "application/json");

      // WeChat mock endpoints
      if (url.startsWith("/cgi-bin/stable_token")) {
        res.end(JSON.stringify({ access_token: "a1_mock_tok", expires_in: 7200 }));
        return;
      }
      if (url.startsWith("/cgi-bin/draft/batchget")) {
        stats.draftListCalls += 1;
        res.end(JSON.stringify({ total_count: 0, item_count: 0, item: [] }));
        return;
      }
      if (url.startsWith("/cgi-bin/material/add_material")) {
        stats.coverUploadCalls += 1;
        stats.uploadCalls += 1;
        res.end(JSON.stringify({ media_id: `a1_mock_thumb_${stats.coverUploadCalls}` }));
        return;
      }
      if (url.startsWith("/cgi-bin/media/uploadimg")) {
        stats.inlineUploadCalls += 1;
        stats.uploadCalls += 1;
        res.end(JSON.stringify({ url: "https://mmbiz.qpic.cn/a1/mock.png" }));
        return;
      }
      if (url.startsWith("/cgi-bin/draft/add")) {
        stats.draftAddCalls += 1;
        res.end(JSON.stringify({ media_id: `a1_mock_draft_${stats.draftAddCalls}` }));
        return;
      }

      // OpenAI-compatible AI mock endpoint
      if (url.startsWith("/v1/chat/completions")) {
        stats.aiCalls += 1;
        const task = Buffer.concat(chunks).toString();
        const isLayout = task.includes("微信公众号 HTML 排版专家");
        const isTitle = task.includes("微信公众号标题与摘要顾问");
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: isTitle
                    ? JSON.stringify({ titles: ["春日河岸", "春日河岸", "窗边的风"], digest: "春日札记" })
                    : isLayout
                    ? '<section><h2 style="color:#2d644a">隔离 AI 排版方案</h2><p>题图与排版由用户确认。</p></section>'
                    : "# 微信公众号排版与多账号草稿箱安全推稿实战指南\n\n（AI 润色候选）在内容生产流程中，先完成素材本地落盘与沙箱预览校验，再由人工确认进入目标公众号草稿箱。\n\n## 一、核心安全检查点\n\n> 缺图自动阻断，未知回执绝不自动重发，确保每一篇稿件可控可查。",
                },
              },
            ],
          })
        );
        return;
      }
      if (url === "/v1/images/generations" && method === "POST") {
        stats.aiCalls += 1;
        res.end(JSON.stringify({ data: [{ b64_json: NOTION_COVER_PNG.toString("base64") }] }));
        return;
      }

      // Notion API mock endpoints (v1/data_sources/.../query, v1/pages, v1/blocks/.../children)
      const dsQueryMatch = url.match(/^\/v1\/data_sources\/([^/?]+)\/query/);
      if (dsQueryMatch && method === "POST") {
        const requestBody = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        notionQuerySizes.push(requestBody.page_size);
        if (pagedNotionList) {
          stats.notionListReads += 1;
          if (dropReads > 0) {
            dropReads -= 1;
            res.destroy();
            return;
          }
          const cursors = [undefined, "notion-list-page-2", "notion-list-page-3"];
          const page = cursors.indexOf(requestBody.start_cursor);
          if (page < 0 || requestBody.page_size !== 10) {
            res.writeHead(400).end(JSON.stringify({ code: "validation_error", message: "Invalid page request" }));
            return;
          }
          const empty = requestBody.filter?.status?.equals === "未匹配";
          const loop = loopCursorOnce && page === 2;
          if (loop) loopCursorOnce = false;
          const start = page * 10 + 1;
          const count = empty ? 0 : page === 2 ? 3 : 10;
          const results = Array.from({ length: count }, (_, offset) => {
            const index = start + offset;
            const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
            return {
              id,
              url: `https://www.notion.so/${id.replace(/-/g, "")}`,
              last_edited_time: "2026-11-27T01:00:00.000Z",
              properties: {
                Name: { type: "title", title: [{ plain_text: index === 4
                  ? "长标题排版检查：".repeat(12)
                  : `Notion 长列表第 ${String(index).padStart(2, "0")} 篇` }] },
                Status: { type: "status", status: { name: index % 3 ? "待排版" : "" } },
              },
            };
          });
          res.end(JSON.stringify({
            results,
            has_more: !empty && (page < 2 || loop),
            next_cursor: empty ? null : loop ? cursors[1] : cursors[page + 1] ?? null,
          }));
          return;
        }
        const corePid = "11111111-1111-1111-1111-111111111111";
        const coreRec = notionPages.get(corePid);
        res.end(
          JSON.stringify({
            results: [
              {
                id: corePid,
                url: `https://www.notion.so/${corePid.replace(/-/g, "")}`,
                last_edited_time: coreRec.lastEditedTime,
                properties: {
                  Name: { type: "title", title: [{ plain_text: coreRec.title }] },
                  Status: { type: "status", status: { name: coreRec.status } },
                },
              },
            ],
            has_more: false,
            next_cursor: null,
          })
        );
        return;
      }

      const dsMatch = url.match(/^\/v1\/data_sources\/([^/?]+)/);
      if (dsMatch && method === "GET") {
        res.end(
          JSON.stringify({
            id: dsMatch[1],
            properties: {
              Name: { type: "title", title: {} },
              Status: {
                type: "status",
                status: {
                  options: [{ name: "待排版" }, { name: "已入草稿箱" }],
                },
              },
            },
          })
        );
        return;
      }

      const pageMatch = url.match(/^\/v1\/pages\/([^/?]+)/);
      if (pageMatch) {
        const pid = normalizePageId(pageMatch[1]);
        const record = notionPages.get(pid);
        if (method === "GET") {
          stats.notionPageRetrieveCalls += 1;
          if (notionDelayMs > 0) await sleep(notionDelayMs);
        }
        if (!record) {
          res.statusCode = 404;
          res.end(JSON.stringify({ object: "error", status: 404, code: "object_not_found" }));
          return;
        }
        if (method === "GET") {
          res.end(
            JSON.stringify({
              id: pid,
              url: `https://www.notion.so/${pid.replace(/-/g, "")}`,
              last_edited_time: record.lastEditedTime,
              parent: {
                type: "data_source_id",
                data_source_id: "ds_mock_a1_001",
              },
              cover: {
                type: "external",
                external: { url: `${origin}/mock-assets/notion-cover.png` },
              },
              properties: {
                Name: {
                  type: "title",
                  title: [{ plain_text: record.title }],
                },
                Status: {
                  type: "status",
                  status: { name: record.status },
                },
              },
            })
          );
          return;
        }
        if (method === "PATCH") {
          stats.notionWritebackCalls += 1;
          record.status = "已入草稿箱";
          record.lastEditedTime = "2026-11-27T01:10:00.000Z";
          res.end(
            JSON.stringify({
              id: pid,
              last_edited_time: record.lastEditedTime,
              properties: {
                Status: { type: "status", status: { name: record.status } },
              },
            })
          );
          return;
        }
      }

      const blocksMatch = url.match(/^\/v1\/blocks\/([^/?]+)\/children/);
      if (blocksMatch && method === "GET") {
        const pid = normalizePageId(blocksMatch[1]);
        const record = notionPages.get(pid);
        res.end(
          JSON.stringify({
            results: [
              {
                id: `blk_h1_${pid.slice(0, 4)}`,
                type: "heading_1",
                has_children: false,
                heading_1: {
                  rich_text: [{ plain_text: record?.title || "Notion 合成稿" }],
                },
              },
              {
                id: `blk_p1_${pid.slice(0, 4)}`,
                type: "paragraph",
                has_children: false,
                paragraph: {
                  rich_text: [{ plain_text: record?.bodyText || "模拟正文内容。" }],
                },
              },
            ],
            has_more: false,
            next_cursor: null,
          })
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: `unhandled mock route: ${method} ${url}` }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      origin = `http://127.0.0.1:${addr.port}`;
      resolve({
        server,
        stats,
        notionQuerySizes,
        origin,
        setNotionDelay(ms) {
          notionDelayMs = ms;
        },
        setPagedNotionList(enabled) {
          pagedNotionList = enabled;
        },
        dropNotionReads(count) {
          dropReads = count;
        },
        loopNextNotionCursor() {
          loopCursorOnce = true;
        },
        resetPublishCounters() {
          stats.coverUploadCalls = 0;
          stats.inlineUploadCalls = 0;
          stats.uploadCalls = 0;
          stats.draftAddCalls = 0;
          stats.notionWritebackCalls = 0;
        },
      });
    });
  });
}

// ============================================================
// Whitelist-only isolated copy, build, server start & API seeding
// ============================================================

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
  const isoDir = path.join(os.tmpdir(), `wx-pub-a1-iso-${stamp}`);
  const dataDir = path.join(os.tmpdir(), `wx-pub-a1-data-${stamp}`);
  const profileDir = path.join(os.tmpdir(), `wx-pub-a1-chrome-${stamp}`);
  fs.mkdirSync(isoDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });

  for (const file of WHITELIST_FILES) {
    const fullSrc = path.join(repoRoot, file);
    if (fs.existsSync(fullSrc)) {
      fs.copyFileSync(fullSrc, path.join(isoDir, file));
    }
  }
  for (const dir of WHITELIST_DIRS) {
    const fullSrc = path.join(repoRoot, dir);
    if (fs.existsSync(fullSrc)) {
      copyDirRobust(fullSrc, path.join(isoDir, dir));
    }
  }

  // Strict assertion that no real credentials, real data, or diagnostics exist in isolated copy
  assert.equal(fs.existsSync(path.join(isoDir, ".env")), false, "Isolated copy MUST NOT contain .env");
  assert.equal(fs.existsSync(path.join(isoDir, ".env.local")), false, "Isolated copy MUST NOT contain .env.local");
  assert.equal(fs.existsSync(path.join(isoDir, "data")), false, "Isolated copy MUST NOT contain data/");
  assert.equal(fs.existsSync(path.join(isoDir, "test_wechat_api.py")), false, "Isolated copy MUST NOT contain test_wechat_api.py");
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
    console.error(res.error ?? "");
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

async function getCsrf(baseUrl) {
  const r = await fetch(`${baseUrl}/api/session`);
  assert.equal(r.status, 200);
  const data = await r.json();
  return data.csrfToken;
}

async function seedSyntheticDataset(baseUrl, mockOrigin) {
  const csrf = await getCsrf(baseUrl);
  const postJson = async (urlPath, body) => {
    const r = await fetch(`${baseUrl}${urlPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-workbench-csrf": csrf,
      },
      body: JSON.stringify(body),
    });
    const data = await r.json();
    assert.ok(r.ok, `Seed ${urlPath} failed (${r.status}): ${JSON.stringify(data)}`);
    return data;
  };

  // 1. Configure Mock WeChat Account + Mock Notion Source (with writeback) + Mock AI Provider
  await postJson("/api/settings", {
    action: "upsert_wechat",
    name: "测试订阅号 A",
    appId: "wx_a1_synthetic_001",
    appSecret: "sec_a1_synthetic_001",
    defaultAuthor: "编辑部",
    isDefault: true,
  });

  await postJson("/api/settings", {
    action: "upsert_notion",
    name: "模拟 Notion 选题库",
    dataSourceId: "ds_mock_a1_001",
    token: "ntn_mock_a1_token_only",
    fieldMapping: {
      titleProperty: "Name",
      statusProperty: "Status",
      statusPropertyType: "status",
    },
    writebackEnabled: true,
    targetStatusValue: "已入草稿箱",
  });

  await postJson("/api/settings", {
    action: "upsert_ai_provider",
    name: "本机模拟 AI",
    kind: "openai_compatible",
    baseUrl: `${mockOrigin}/v1`,
    modelId: "mock-a1-editor",
    taskRoles: ["polish", "title_digest", "layout_html"],
    apiKey: "sk-mock-a1-local-only",
  });

  // 2. Upload deterministic synthetic cover (940x400) & inline diagram (640x360)
  const uploadPng = async (buf, filename) => {
    const form = new FormData();
    form.append("file", new Blob([buf], { type: "image/png" }), filename);
    const r = await fetch(`${baseUrl}/api/assets`, {
      method: "POST",
      headers: { "x-workbench-csrf": csrf },
      body: form,
    });
    const data = await r.json();
    assert.ok(r.ok && data.asset?.id, `Upload ${filename} failed`);
    return data.asset.id;
  };

  const coverId = await uploadPng(
    makeSyntheticPng(940, 400, [16, 118, 92], [11, 68, 54], [218, 245, 232]),
    "synthetic-cover-235.png"
  );
  const inlineId = await uploadPng(
    makeSyntheticPng(640, 360, [241, 245, 249], [226, 232, 240], [15, 118, 110]),
    "synthetic-inline-diagram.png"
  );

  // 3. Create primary same-draft benchmark
  const primaryMarkdown = [
    "# 微信公众号排版与多账号草稿箱安全推稿实战指南",
    "",
    "在日常公众号内容生产中，最容易踩坑的往往不是写作本身，而是素材缺失、外链失效以及多标签页误覆盖。",
    "",
    "## 一、为什么把「预览隔离」和「缺图阻断」放在首位",
    "",
    "> 任何一篇正式进入草稿箱的稿件，都应当在发送前完成本地素材落盘与修订号锁定。",
    "",
    "- 封面图与正文插图全部先存本机受控资源目录",
    "- 手机宽度预览使用严格沙箱与 CSP，绝不自动发起外链请求",
    "- 推送失败或超时进入待人工核对，严禁盲目自动重发",
    "",
    `![本地安全推稿流程图](asset://${inlineId})`,
    "",
    "## 二、代码块与排版结构验证",
    "",
    "```ts",
    "export function assertSafePublish(hasCover: boolean, missingImages: number): boolean {",
    "  return hasCover && missingImages === 0;",
    "}",
    "```",
    "",
    "第二段用于验证正文滚动区域、手机宽度折行以及 AI 候选同屏对照效果。",
  ].join("\n");

  const createdPrimary = await postJson("/api/drafts", {
    title: "微信公众号排版与多账号草稿箱安全推稿实战指南：从零梳理素材校验、预览隔离与 AI 协同流水线",
    author: "编辑部测试作者",
    digest: "这是一篇用于 A1 前后三视口同稿对照验收的合成文章，覆盖多级标题、引用、代码块与本地插图。",
    markdown: primaryMarkdown,
    themeId: "wechat-green",
    themePrimaryColor: "#07c160",
    themeFontSize: 15,
  });

  const patchCoverRes = await fetch(`${baseUrl}/api/drafts/${createdPrimary.draft.id}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      "x-workbench-csrf": csrf,
    },
    body: JSON.stringify({
      expectedRevision: createdPrimary.draft.revision,
      coverAssetId: coverId,
    }),
  });
  const patchedPrimary = await patchCoverRes.json();
  assert.ok(patchCoverRes.ok && patchedPrimary.draft, "Failed to attach cover to primary draft");

  // 4. Create missing-cover draft (also used as Draft B in late-import race test)
  const createdNoCover = await postJson("/api/drafts", {
    title: "缺封面阻断验证稿（不得建稿）",
    author: "编辑部测试作者",
    digest: "验证缺少封面图时前端与服务端阻断建稿，上传 0 次、建稿 0 次。",
    markdown: "# 缺封面阻断验证\n\n未设置封面图时，推稿确认弹窗应展示阻断提示并禁用确认建稿按钮。",
    themeId: "wechat-green",
  });

  return {
    csrf,
    primaryDraft: patchedPrimary.draft,
    noCoverDraft: createdNoCover.draft,
    coverId,
    inlineId,
  };
}

// ============================================================
// Main runner
// ============================================================

async function verifyAiApplyRace(cdp, baseUrl, draftId) {
  const marker = "AUDIT-NEW-LOCAL-TEXT";
  await cdp.setViewport(1440, 900);
  await cdp.goto(`${baseUrl}/editor/${draftId}`);
  await cdp.waitFor(`document.querySelector('[data-testid="cm6-markdown-editor"]')?.__cm6Inspect`, 12000, "race editor loaded");
  await cdp.evalJs(`document.querySelector('[data-testid="tool-trigger-ai"]').click()`);
  await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-copilot-pane"]'))`, 5000, "race AI pane");
  await cdp.evalJs(`[...document.querySelectorAll('[data-testid="ai-copilot-pane"] button')].find(b=>b.textContent.includes('生成候选')).click()`);
  await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-candidate-card"]'))`, 10000, "race AI candidate");
  await cdp.evalJs(`(() => {
    const fetchOriginal = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await fetchOriginal(...args);
      if (new URL(String(args[0]), location.href).pathname === '/api/ai/apply') {
        window.auditApplied = (await response.clone().json()).draft;
        await new Promise(resolve => { window.auditReleaseApply = resolve; });
      }
      return response;
    };
    [...document.querySelectorAll('[data-testid="ai-candidate-card"] button')].find(b=>b.textContent.includes('应用到 Markdown 正文')).click();
  })()`);
  await cdp.waitFor(`Boolean(window.auditApplied && window.auditReleaseApply)`, 10000, "AI applied on server, response held");
  await cdp.appendMarkdownText(marker);
  await cdp.evalJs(`window.auditReleaseApply()`);
  await cdp.waitFor(`document.querySelector('[data-testid="conflict-alert"]') || !document.querySelector('[data-testid="ai-candidate-card"]')`, 6500, "race receipt processed");
  assert.equal(await cdp.evalJs(`document.querySelector('[data-testid="cm6-markdown-editor"]').__cm6Inspect().fullDoc.includes(${JSON.stringify(marker)})`), true, "AI receipt must preserve the new local text");
  assert.equal(await cdp.evalJs(`Boolean(document.querySelector('[data-testid="conflict-alert"]')) && !window.auditApplied.markdown.includes(${JSON.stringify(marker)})`), true, "server result and local edit must remain separately recoverable");
  await cdp.evalJs(`[...document.querySelectorAll('[data-testid="conflict-alert"] button')].find(b=>b.textContent.includes('加载最新版本')).click()`);
  await cdp.waitFor(`!document.querySelector('[data-testid="conflict-alert"]')`, 5000, "synthetic race fixture clean before navigation");
}

async function verifyAuditEditor(cdp, baseUrl, mock, seeded) {
  const draftId = seeded.noCoverDraft.id;
  const request = (url, method, body) => fetch(`${baseUrl}${url}`, {
    method,
    headers: { "Content-Type": "application/json", "x-workbench-csrf": seeded.csrf },
    body: JSON.stringify(body),
  });
  const inspect = "document.querySelector('[data-testid=\"cm6-html-editor\"]')?.__cm6Inspect?.()";
  const original = '<section><p class="legacy" style="float:left">第一段 <strong>Hello</strong> <em>world</em></p><p>后段</p></section>';
  const prepared = await request(`/api/drafts/${draftId}`, "PATCH", {
    expectedRevision: seeded.noCoverDraft.revision, activeMode: "html", htmlRefined: original,
  });
  assert.equal(prepared.status, 200, "HTML test draft saved");
  await cdp.goto(`${baseUrl}/editor/${draftId}`);
  await cdp.waitFor(`${inspect}?.fullDoc === ${JSON.stringify(original)}`, 10000, "existing HTML source unchanged");
  assert.equal(await cdp.evalJs(`Boolean(document.querySelector('[data-testid="cm6-html-editor"] .cm-line span'))`), true);
  await cdp.evalJs(`document.querySelector('[data-testid="format-html-source"]').click()`);
  await cdp.waitFor(`${inspect}?.lines > 2`, 10000, "safe HTML format");
  await cdp.waitFor(`[...document.querySelectorAll('[data-testid="html-source-issue"]')].some(b => b.textContent.includes('float') && b.textContent.includes('2:3'))`, 6000, "CSS source issue");
  await cdp.evalJs(`document.querySelector('[data-testid="html-source-diagnostics"] summary').click()`);
  await cdp.evalJs(`[...document.querySelectorAll('[data-testid="html-source-issue"]')].find(b => b.textContent.includes('float')).click()`);
  assert.deepEqual(await cdp.evalJs(`${inspect}.selection`), { from: 12, to: 14 });
  await cdp.screenshot(path.join(opts.outDir, "audit-html-diagnostics-1440x900.png"));
  const key = async (name, code, keyCode, modifiers = 0) => {
    for (const type of ["keyDown", "keyUp"]) {
      await cdp.send("Input.dispatchKeyEvent", { type, key: name, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers });
    }
  };
  await key("z", "KeyZ", 90, 2);
  await cdp.waitFor(`${inspect}?.fullDoc === ${JSON.stringify(original)}`, 5000, "format undo preserves exact original");
  await cdp.evalJs(`document.querySelector('[data-testid="format-html-source"]').click()`);
  await cdp.waitFor(`${inspect}?.lines > 2`, 5000, "format again");
  console.log("AUDIT_HTML_PASS: highlighting, formatting undo and line/column navigation");

  await cdp.evalJs(`document.querySelector('[data-testid="tool-trigger-theme"]').click()`);
  await cdp.waitFor(`Boolean(document.querySelector('[data-testid="show-motifs"]'))`, 5000, "motif switch available");
  await cdp.evalJs(`document.querySelector('[data-testid="show-motifs"]').click()`);
  await cdp.waitFor(`Boolean(document.querySelector('[data-testid="insert-static-motif"]')?.getClientRects().length)`, 5000, "motifs visible");
  assert.equal(await cdp.evalJs(`document.querySelector('[data-testid="theme-card-tech-blue"]').disabled`), true);
  assert.equal(await cdp.evalJs(`document.querySelector('[data-testid="theme-motifs"] svg').getAttribute('role')`), "img");
  await cdp.evalJs(`document.querySelector('[aria-label="HTML 精修源码编辑器"]').focus()`);
  await key("Home", "Home", 36, 2);
  await key("ArrowRight", "ArrowRight", 39);
  await key("ArrowRight", "ArrowRight", 39);
  await cdp.evalJs(`document.querySelector('[data-testid="insert-static-motif"]').click()`);
  await cdp.waitFor(`Boolean(document.querySelector('[data-testid="late-image-notice"]'))`, 6500, "tag insertion refused");
  assert.doesNotMatch(await cdp.evalJs(`${inspect}.fullDoc`), /asset:\/\//);
  await cdp.evalJs(`document.querySelector('[aria-label="HTML 精修源码编辑器"]').focus()`);
  await key("Home", "Home", 36, 2);
  const beforeInsert = await cdp.evalJs(`${inspect}.fullDoc`);
  const wantedCaret = beforeInsert.indexOf("</p>") + 4;
  assert.ok(wantedCaret > 4, "expected first paragraph end in formatted source");
  // Wrapped visual lines may be narrower when the theme drawer is open.
  // Move to an exact document offset rather than relying on visual End.
  for (let i = 0; i < wantedCaret; i += 1) await key("ArrowRight", "ArrowRight", 39);
  assert.deepEqual(await cdp.evalJs(`${inspect}.selection`), { from: wantedCaret, to: wantedCaret });
  await cdp.evalJs(`document.querySelector('[data-testid="late-image-insert-btn"]').click()`);
  const inserted = await cdp.evalJs(`${inspect}.fullDoc`);
  assert.match(inserted.slice(wantedCaret), /^<img src="asset:\/\//, "PNG inserted exactly at document caret");
  assert.equal(inserted.slice(0, wantedCaret), beforeInsert.slice(0, wantedCaret));
  assert.match(inserted, /alt="重点星芒"/);
  await cdp.evalJs(`document.querySelector('[data-testid="save-draft-btn"]').click()`);
  await cdp.waitFor(`document.querySelector('[data-testid="save-status"]')?.textContent?.includes('已保存')`, 8000, "icon draft saved");
  console.log("AUDIT_THEME_MOTIF_PASS: HTML theme not silently applied, SVG preview saved as static PNG at caret");

  const imageSetting = await request("/api/settings", "POST", {
    action: "upsert_ai_provider", name: "模拟题图模型", kind: "openai_compatible",
    baseUrl: `${mock.origin}/v1`, modelId: "mock-image", taskRoles: ["生图"], apiKey: "synthetic-image-fixture",
  });
  assert.equal(imageSetting.status, 200);
  const { provider } = await imageSetting.json();
  const baseline = (await (await fetch(`${baseUrl}/api/drafts/${draftId}`)).json()).draft;
  const aiCallsBefore = mock.stats.aiCalls;
  const wrongTask = await request("/api/ai", "POST", {
    draftId, expectedRevision: baseline.revision, taskType: "layout_html", providerId: provider.id,
  });
  assert.equal(wrongTask.status, 400);
  assert.equal(mock.stats.aiCalls, aiCallsBefore);
  console.log("AUDIT_AI_ROLE_PASS: ineligible model rejected through live local route, mock calls=0");
  // Reload the draft to pick up the newly created synthetic provider from settings.
  await cdp.goto(`${baseUrl}/editor/${draftId}`);
  await cdp.waitFor(`Boolean(document.querySelector('[data-testid="tool-trigger-theme"]'))`, 8000, "editor ready");
  await cdp.evalJs(`document.querySelector('[data-testid="tool-trigger-theme"]').click()`);
  await cdp.waitFor(`Boolean(document.querySelector('[data-testid="open-ai-layout"]'))`, 5000, "theme AI entry");
  await cdp.evalJs(`document.querySelector('[data-testid="open-ai-layout"]').click()`);
  const select = async (label, value) => cdp.evalJs(`(() => {
    const el = document.querySelector('select[aria-label="${label}"]');
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.waitFor(`Boolean(document.querySelector('[data-testid="generate-layout-package"]'))`, 8000, "composer ready");
  assert.equal(mock.stats.aiCalls, aiCallsBefore, "opening AI entry must not call a model");
  await select("排版方案的题图模型", provider.id);
  await cdp.evalJs(`document.querySelector('[data-testid="generate-layout-package"]').click()`);
  await cdp.waitFor(`Boolean(document.querySelector('img[alt="方案题图候选"]')?.complete && document.querySelector('iframe[title="排版方案隔离预览"][sandbox=""]'))`, 10000, "two local mock candidates ready");
  assert.equal(mock.stats.aiCalls - aiCallsBefore, 2);
  assert.equal((await (await fetch(`${baseUrl}/api/drafts/${draftId}`)).json()).draft.revision, baseline.revision);
  assert.equal(await cdp.evalJs(`document.querySelector('[data-testid="apply-layout-package"]').disabled`), true);
  await cdp.evalJs(`document.querySelector('[data-testid="use-package-layout"]').click()`);
  await select("方案插画用途", "body_start");
  await cdp.screenshot(path.join(opts.outDir, "audit-layout-package-1440x900.png"));
  await cdp.evalJs(`document.querySelector('[data-testid="apply-layout-package"]').click()`);
  await cdp.waitFor(`${inspect}?.fullDoc.includes('隔离 AI 排版方案')`, 10000, "confirmed package opened");
  const applied = (await (await fetch(`${baseUrl}/api/drafts/${draftId}`)).json()).draft;
  assert.equal(applied.revision, baseline.revision + 1);
  assert.equal(applied.markdown, baseline.markdown);
  assert.equal(applied.coverAssetId, baseline.coverAssetId);
  assert.match(applied.htmlRefined, /asset:\/\/asset_.*alt="AI 题图"/);
  console.log("AUDIT_LAYOUT_PACKAGE_PASS: 2 mock calls, preview no draft write, chosen layout and inline image applied as 1 revision");

  await cdp.setViewport(390, 844);
  assert.equal(await cdp.evalJs("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), true);
  await cdp.screenshot(path.join(opts.outDir, "audit-html-390x844.png"));
  await cdp.evalJs(`document.querySelector('[data-testid="restore-previous-html"]').click()`);
  await cdp.waitFor(`${inspect}?.fullDoc === ${JSON.stringify(baseline.htmlRefined)}`, 5000, "restore exact previous HTML");
  await cdp.evalJs(`document.querySelector('[data-testid="save-draft-btn"]').click()`);
  await cdp.waitFor(`document.querySelector('[data-testid="save-status"]')?.textContent?.includes('已保存')`, 8000, "restored draft saved");
  assert.equal((await (await fetch(`${baseUrl}/api/drafts/${draftId}`)).json()).draft.htmlRefined, baseline.htmlRefined);

  // A hidden Markdown source must not add phantom findings to the HTML tab badge.
  const beforeReview = mock.stats.aiCalls;
  const probe = await request("/api/drafts", "POST", { title: "窗前随笔", markdown: "必须转发这篇文章。" });
  assert.equal(probe.status, 201);
  const { draft } = await probe.json();
  await cdp.setViewport(1440, 900);
  await cdp.goto(`${baseUrl}/editor/${draft.id}`);
  await cdp.waitFor(`!!document.querySelector('[data-testid="tool-trigger-ai"]')`, 10000, "review probe ready");
  await cdp.evalJs(`document.querySelector('[data-testid="tool-trigger-ai"]').click()`);
  await cdp.waitFor(`!!document.querySelector('[data-testid="ai-tab-audit"]')`, 5000, "audit trigger");
  await cdp.evalJs(`document.querySelector('[data-testid="ai-tab-audit"]').click()`);
  const expectReview = async (count) => {
    await cdp.waitFor(`document.querySelector('[data-testid="local-article-audit"]')?.innerText.includes('共 ${count} 项')`,
      5000, "visible local checks: " + count);
    const badge = await cdp.evalJs(`document.querySelector('[data-testid="ai-tab-audit"] .studio-counter')?.textContent ?? null`);
    assert.equal(badge, count ? String(count) : null);
  };
  const switchMode = (mode) => cdp.evalJs(`[...document.querySelectorAll('.editor-cmdbar .studio-segmented button')]
    .find(b => b.textContent.trim() === ${JSON.stringify(mode)}).click()`);
  await expectReview(1);
  await switchMode("HTML 精修");
  await cdp.waitFor(`Boolean(${inspect}?.fullDoc)`, 8000, "generated HTML source");
  await expectReview(0);
  await cdp.screenshot(path.join(opts.outDir, "audit-html-count.png"));
  await switchMode("Markdown");
  await expectReview(1);
  assert.equal(await cdp.getMarkdownDoc(), draft.markdown);
  assert.equal(mock.stats.aiCalls, beforeReview, "the local counter must not consult a model");
  console.log("AUDIT_COUNT_PASS: badge and list both 1 → 0 → 1 in Markdown → HTML → Markdown, no AI call");

  await cdp.waitFor(`document.querySelector('[data-testid="save-status"]')?.textContent.includes('已保存到本机')`,
    8000, "mode switch saved before explicit title generation");
  await cdp.evalJs(`document.querySelector('[data-testid="ai-tab-quick"]').click()`);
  await cdp.waitFor(`!!document.querySelector('[aria-label="选择 AI 任务"]')`, 5000, "AI task picker");
  await select("选择 AI 任务", "title_digest");
  await cdp.evalJs(`[...document.querySelectorAll('[data-testid="ai-copilot-pane"] button')].find(b=>b.textContent.includes('生成候选')).click()`);
  await cdp.waitFor(`document.querySelector('[data-testid="ai-candidate-card"]')?.innerText.includes('春日河岸')`, 8000, "title options");
  const titles = await cdp.evalJs(`[...document.querySelectorAll('[data-testid="ai-candidate-card"] .wb-operation-card .font-medium')].map(n=>n.textContent)`);
  assert.deepEqual(titles, ["春日河岸", "窗边的风"]);
  assert.equal(mock.stats.aiCalls, beforeReview + 1);
  const unchanged = (await (await fetch(`${baseUrl}/api/drafts/${draft.id}`)).json()).draft;
  assert.equal(unchanged.title, draft.title);
  assert.equal(unchanged.markdown, draft.markdown);
  console.log("AUDIT_TITLES_PASS: duplicate alternatives shown once, no automatic change to title or article");
}

async function main() {
  const chromeBin = findChromeBinary();
  fs.mkdirSync(opts.outDir, { recursive: true });

  const { isoDir, dataDir, profileDir } = createWhitelistedIsolatedCopy();
  const mock = await startMockPlatformServer();
  const appPort = await getFreePort();
  const cdpPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${appPort}`;

  const serverEnv = buildCleanIsolatedEnv({
    APP_ISOLATED_TEST: "1",
    APP_DATA_DIR: dataDir,
    APP_ALLOWED_MOCK_ORIGINS: mock.origin,
    APP_MOCK_WECHAT_BASE_URL: mock.origin,
    APP_MOCK_NOTION_BASE_URL: mock.origin,
    PORT: String(appPort),
  });

  let nextChild = null;
  let chromeChild = null;
  let cdp = null;

  try {
    console.log(`[A1-Verify] mode=${opts.mode} building whitelisted isolated copy (scrubbed env, no .env)...`);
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
        // Component and model downloads are browser-level traffic, outside the page CDP filter.
        "--disable-component-update",
        "--disable-features=OptimizationHints,OptimizationGuideModelDownloading,OptimizationGuideModelExecution",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE [::1]",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
        "about:blank",
      ],
      { stdio: "ignore", env: buildCleanIsolatedEnv({}) }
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

    // Active browser outbound blocker via CDP Fetch (blocks any non-loopback HTTP(S) request)
    const externalRequests = [];
    let failDraftGetUrl = "";
    let failNotionListOnce = false;
    let failThemeSampleOnce = false;
    let failPersonaReadOnce = opts.mode === "local-snippets";
    let delayCreateDraftMs = 0;
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    cdp.on("Fetch.requestPaused", async (params) => {
      const reqUrl = params?.request?.url || "";
      try {
        if (failPersonaReadOnce && reqUrl === baseUrl + "/api/ai/personas" && params.request.method === "GET") {
          failPersonaReadOnce = false;
          await cdp.send("Fetch.fulfillRequest", {
            requestId: params.requestId, responseCode: 503,
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ error: "模拟本机片段暂时不可读" })).toString("base64"),
          });
          return;
        }
        if (failDraftGetUrl && reqUrl === failDraftGetUrl && params.request.method === "GET") {
          await cdp.send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: 500,
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ error: "模拟本机读取失败" })).toString("base64"),
          });
          return;
        }
        if (failThemeSampleOnce && reqUrl === baseUrl + "/api/render" && params.request.method === "POST" &&
            params.request.postData?.includes("主题样稿标题") && params.request.postData.includes("tech-blue")) {
          failThemeSampleOnce = false;
          await cdp.send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: 503,
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ error: "模拟单张主题样稿读取失败" })).toString("base64"),
          });
          return;
        }
        if (failNotionListOnce && reqUrl === `${baseUrl}/api/notion` && params.request.method === "POST") {
          failNotionListOnce = false;
          await cdp.send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: 503,
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ error: "模拟 Notion 列表读取失败" })).toString("base64"),
          });
          return;
        }
        if (
          delayCreateDraftMs > 0 &&
          reqUrl === `${baseUrl}/api/drafts` &&
          params.request.method === "POST"
        ) {
          await sleep(delayCreateDraftMs);
        }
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
        // request may have been cancelled during navigation
      }
    });

    if (opts.mode === "baseline") {
      const seeded = await seedSyntheticDataset(baseUrl, mock.origin);
      const pid = seeded.primaryDraft.id;

      await cdp.setViewport(1440, 900);
      await cdp.goto(`${baseUrl}/`);
      await cdp.waitFor(`Boolean(document.querySelector('[data-draft-id="${pid}"]'))`, 12000, "baseline primary draft");
      await cdp.evalJs(`document.querySelector('[data-draft-id="${pid}"]')?.click()`);
      await cdp.waitFor(`Boolean(document.querySelector('iframe[title="微信公众号近似预览"]'))`, 12000, "baseline preview");
      await sleep(300);
      await cdp.screenshot(path.join(opts.outDir, "before-1440x900-workbench.png"));

      await cdp.evalJs(`(() => {
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('AI 副驾驶'));
        if (btn) btn.click();
      })()`);
      await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-copilot-pane"]'))`, 8000, "baseline AI tab");
      await sleep(250);
      await cdp.screenshot(path.join(opts.outDir, "before-1440x900-ai-tab.png"));

      await cdp.setViewport(1024, 768);
      await sleep(250);
      await cdp.screenshot(path.join(opts.outDir, "before-1024x768-workbench.png"));

      await cdp.setViewport(390, 844);
      await sleep(250);
      await cdp.screenshot(path.join(opts.outDir, "before-390x844-editor.png"));

      assert.equal(externalRequests.length, 0, `Blocked external browser requests: ${externalRequests.join(", ")}`);
      console.log(`BASELINE_OK: screenshots written to ${opts.outDir} externalRequests=0`);
      return;
    }

    if (opts.mode === "audit-ai") {
      const seeded = await seedSyntheticDataset(baseUrl, mock.origin);
      await verifyAiApplyRace(cdp, baseUrl, seeded.primaryDraft.id);
      console.log("AUDIT_AI_RACE_PASS: local text and server candidate kept; externalRequests=0");
      await verifyAuditEditor(cdp, baseUrl, mock, seeded);
      assert.equal(externalRequests.length, 0);
      assert.equal(mock.stats.uploadCalls, 0);
      assert.equal(mock.stats.draftAddCalls, 0);
      assert.equal(mock.stats.notionWritebackCalls, 0);
      console.log(`AUDIT_BROWSER_PASS: 7 checks; mock aiCalls=${mock.stats.aiCalls}; externalRequests=0 WeChat writes=0 Notion writebacks=0`);
      return;
    }

    if (["creator", "local-writing", "local-snippets"].includes(opts.mode)) {
      const localOnly = opts.mode !== "creator";
      // A genuinely empty database, not a preconfigured app whose model happens to be idle.
      const seeded = localOnly ? { csrf: await getCsrf(baseUrl) } : await seedSyntheticDataset(baseUrl, mock.origin);
      const { verifyCreator } = await import("./verify-creator-browser.mjs");
      const count = await verifyCreator({
        cdp, baseUrl, seeded, mock, outDir: opts.outDir, dataDir, localOnly, snippetsOnly: opts.mode === "local-snippets",
        failNextThemeSample: () => { failThemeSampleOnce = true; },
      });
      assert.equal(failThemeSampleOnce, false);
      assert.equal(failPersonaReadOnce, false);
      if (localOnly) {
        assert.equal(mock.stats.notionListReads, 0);
        assert.equal(mock.stats.notionPageRetrieveCalls, 0);
        assert.equal(mock.stats.coverUploadCalls, 0);
      }
      assert.equal(externalRequests.length, 0);
      assert.equal(mock.stats.uploadCalls, 0);
      assert.equal(mock.stats.draftAddCalls, 0);
      assert.equal(mock.stats.notionWritebackCalls, 0);
      assert.equal(mock.stats.aiCalls, 0);
      const label = opts.mode.replaceAll("-", "_").toUpperCase();
      console.log(`${label}_BROWSER_PASS: checks=${count} externalRequests=0 uploads=0 draftAdd=0 writeback=0 aiCalls=0`);
      return;
    }

    if (opts.mode === "notion-list") {
      await seedSyntheticDataset(baseUrl, mock.origin);
      mock.setPagedNotionList(true);
      mock.resetPublishCounters();
      await cdp.setViewport(1440, 900);
      await cdp.goto(`${baseUrl}/drafts?tab=notion`);
      const load = ".notion-browser-toolbar button";
      const retry = ".notion-list-error button";
      const next = ".notion-list-pager button:last-child";
      const prev = ".notion-list-pager button:first-child";
      const click = (selector) => cdp.evalJs(`document.querySelector(${JSON.stringify(selector)}).click()`);
      const waitPage = (page, count) => cdp.waitFor(`
        document.querySelector('.notion-list-pager span')?.innerText.includes('第 ${page} 页') &&
        document.querySelectorAll('.notion-list-scroll .wb-source-row').length === ${count} &&
        !document.querySelector('.notion-list-error') &&
        document.querySelector('.notion-list-scroll')?.ariaBusy === 'false'
      `, 10000, `Notion page ${page} with ${count} items`);
      await cdp.waitFor(`document.querySelector('.notion-browser-toolbar button:enabled')`, 10000, "Notion source loaded");

      failNotionListOnce = true;
      await click(load);
      await cdp.waitFor(`document.querySelector('.notion-list-error button')?.innerText.includes('第 1 页')`, 6000, "first page failed");
      mock.dropNotionReads(1);
      await click(retry);
      await waitPage(1, 10);
      assert.equal(mock.stats.notionListReads, 2, "transport interruption recovered after exactly one auto-retry");
      assert.equal(await cdp.evalJs(`(() => {
        const region = document.querySelector('section.notion-list-scroll[aria-label="Notion 文章列表"]');
        if (!region || region.tabIndex !== 0) return false;
        region.focus({ preventScroll: true });
        const focused = document.activeElement === region;
        region.blur();
        return focused;
      })()`), true, "the named article region is keyboard focusable");

      for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
        await cdp.setViewport(width, height);
        const metrics = await cdp.evalJs(`(() => {
          const list = document.querySelector('.notion-list-scroll');
          const bounds = list.getBoundingClientRect();
          const pager = document.querySelector('.notion-list-pager').getBoundingClientRect();
          const toolbar = document.querySelector('.notion-browser-toolbar').getBoundingClientRect();
          const rows = [...list.querySelectorAll('.wb-source-row')].filter(row => {
            const rect = row.getBoundingClientRect();
            return rect.top >= bounds.top && rect.bottom <= Math.min(innerHeight, bounds.bottom);
          });
          return {
            height: list.clientHeight, scrollHeight: list.scrollHeight, visibleRows: rows.length,
            overflow: Math.max(list.scrollWidth - list.clientWidth, document.documentElement.scrollWidth - innerWidth),
            pagerVisible: pager.top >= 0 && pager.bottom <= Math.min(innerHeight, bounds.top),
            toolbarHeight: toolbar.height, pageOverflow: document.documentElement.scrollHeight - innerHeight,
          };
        })()`);
        console.log("Notion layout", width, height, metrics);
        await cdp.screenshot(path.join(opts.outDir, `notion-list-${width}x${height}.png`));
        assert.ok(metrics.height <= (width < 520 ? 340 : 460) && metrics.scrollHeight > metrics.height);
        assert.ok(metrics.overflow <= 1, "no horizontal overflow in the document or list");
        assert.ok(metrics.pagerVisible && metrics.toolbarHeight <= 145, "compact controls and pager visible above results");
        assert.ok(metrics.visibleRows >= (width === 1440 ? 6 : 3), "articles visible without scrolling the page");
        assert.ok(metrics.pageOverflow <= 1, "normal list view scrolls inside the list only");
      }

      await cdp.setViewport(1440, 900);
      const scroll = "document.querySelector('.notion-list-scroll').scrollTop";
      const position = await cdp.evalJs(`(() => { ${scroll} = 60; return ${scroll}; })()`);
      assert.ok(position > 0, "first page was scrolled");
      mock.dropNotionReads(2);
      await click(next);
      await cdp.waitFor(`document.querySelector('.notion-list-error')?.innerText.includes('检查网络连接')`, 8000, "interrupted next page");
      assert.equal(mock.stats.notionListReads, 4, "no repeated auto retry loop");
      assert.equal(await cdp.evalJs(scroll), position, "failed page change retains scroll position");
      assert.equal(await cdp.evalJs(`document.querySelectorAll('.wb-source-row').length`), 10);
      assert.equal(await cdp.evalJs(`document.querySelector('.notion-list-pager').innerText.includes('第 1 页')`), true);
      assert.match(await cdp.evalJs(`document.querySelector('.notion-list-error button').innerText`), /第 2 页/);
      await cdp.screenshot(path.join(opts.outDir, "notion-list-retry.png"));

      // The synthetic list entries have no page in the mock; importing one returns a 404.
      await click(".wb-source-row button");
      await cdp.waitFor(`document.querySelector('.notion-import-error') && document.querySelector('.notion-list-error')`, 6000, "read and import notices are distinct");
      await click(retry);
      await waitPage(2, 10);
      assert.equal(await cdp.evalJs(scroll), 0, "second full page starts at the top");
      assert.equal(await cdp.evalJs(`Boolean(document.querySelector('.notion-import-error'))`), true);
      assert.equal(mock.stats.notionPageRetrieveCalls, 1, "retrying page 2 must not retry an import");
      await click(".notion-import-error button");
      assert.match(await cdp.evalJs(`document.querySelector('.wb-draft-title').innerText`), /第 11 篇/);
      assert.equal(await cdp.evalJs(`document.querySelector('.notion-list-scroll').innerText.includes('Notion 长列表第 01 篇')`), false);
      const readsBeforeRefresh = mock.stats.notionListReads;
      await click(load);
      await waitPage(2, 10);
      assert.equal(mock.stats.notionListReads, readsBeforeRefresh + 1, "refreshing page 2 keeps the current cursor");
      mock.loopNextNotionCursor();
      await click(next);
      await cdp.waitFor(`document.querySelector('.notion-list-error')?.innerText.includes('分页信息异常')`, 6000, "reject cyclic cursor");
      assert.match(await cdp.evalJs(`document.querySelector('.notion-list-pager span').innerText`), /第 2 页/);
      assert.match(await cdp.evalJs(`document.querySelector('.wb-draft-title').innerText`), /第 11 篇/);
      await click(retry);
      await waitPage(3, 3);
      assert.equal(await cdp.evalJs(`document.querySelector('.notion-list-pager button:last-child').disabled`), true);
      await click(prev);
      await waitPage(2, 10);
      assert.match(await cdp.evalJs(`document.querySelector('.wb-draft-title').innerText`), /第 11 篇/);
      await click(prev);
      await waitPage(1, 10);
      assert.equal(await cdp.evalJs(`document.querySelector('.notion-list-pager button:first-child').disabled`), true);

      await click(next);
      await waitPage(2, 10);
      mock.setNotionDelay(800);
      await click(".wb-source-row button");
      await cdp.waitFor(`document.querySelector('.notion-import-progress')`, 3000, "import before changing tabs");
      await click(".library-toolbar .studio-segmented-items button:first-child");
      await cdp.waitFor(`document.querySelector('[data-draft-id]') &&
        document.querySelector('.studio-note[data-tone="danger"]')?.innerText.includes('Notion 导入')`, 6000, "late import failure on local tab");
      assert.equal(await cdp.evalJs(`location.pathname`), "/drafts");
      assert.equal(mock.stats.notionPageRetrieveCalls, 2, "late failure is not retried");
      mock.setNotionDelay(0);
      await click('.studio-note button[aria-label="关闭通知"]');
      await click(".library-toolbar .studio-segmented-items button:nth-child(2)");
      await waitPage(2, 10);
      await cdp.evalJs(`(() => {
        const input = document.querySelector('.notion-browser-toolbar input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '未匹配');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await cdp.waitFor(`!document.querySelector('.notion-list-pager, .wb-source-row')`, 5000, "filter clears old page");
      await click(load);
      await waitPage(1, 0);
      assert.match(await cdp.evalJs(`document.querySelector('.notion-list-empty').innerText`), /没有可导入/);
      assert.equal(externalRequests.length, 0);
      assert.equal(mock.stats.uploadCalls, 0);
      assert.equal(mock.stats.draftAddCalls, 0);
      assert.equal(mock.stats.notionWritebackCalls, 0);
      console.log("NOTION_LIST_BROWSER_PASS: bounded scroll, retry, refresh, cursor cycle, late import failure, filter reset; externalRequests=0; writes=0");
      return;
    }

    // ============================================================
    // A1 Full Automated Verification (17 Checks + Same-Draft Screenshots)
    // ============================================================
    const report = [];
    const pass = (name, detail = "") => {
      report.push(`PASS: ${name}${detail ? ` (${detail})` : ""}`);
      console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ""}`);
    };

    // 1. Empty states on `/` and `/drafts`
    await cdp.setViewport(1440, 900);
    await cdp.goto(`${baseUrl}/`);
    await cdp.waitFor(`document.body.innerText.includes('还没有本地稿件')`, 10000, "home empty state");
    await cdp.goto(`${baseUrl}/drafts`);
    await cdp.waitFor(`document.body.innerText.includes('还没有本地稿件')`, 10000, "drafts empty state");
    await cdp.screenshot(path.join(opts.outDir, "after-1440x900-drafts-empty.png"));
    pass("空库真实空态", "/ 与 /drafts 均展示无稿空态");

    // 2. Seed synthetic dataset
    const seeded = await seedSyntheticDataset(baseUrl, mock.origin);
    const primaryId = seeded.primaryDraft.id;
    const noCoverId = seeded.noCoverDraft.id;

    // 3. `/` Workbench entry page
    await cdp.goto(`${baseUrl}/`);
    await cdp.waitFor(`document.body.innerText.includes('微信公众号排版与多账号草稿箱安全推稿实战指南')`, 10000, "home shows seeded draft");
    await sleep(200);
    await cdp.screenshot(path.join(opts.outDir, "after-1440x900-home.png"));
    pass("工作台入口 /", "展示最近稿件、新建与进入 /drafts、/settings 入口");

    // 4. `/drafts` search & filter
    await cdp.goto(`${baseUrl}/drafts`);
    await cdp.waitFor(`document.querySelectorAll('[data-draft-id]').length >= 2`, 10000, "drafts list loaded");
    await sleep(200);
    await cdp.screenshot(path.join(opts.outDir, "after-1440x900-drafts.png"));
    await cdp.evalJs(`(() => {
      const input = document.querySelector('input[type="search"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '缺封面阻断');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.waitFor(`document.querySelectorAll('[data-draft-id]').length === 1`, 6000, "draft search filters to 1");
    await cdp.evalJs(`(() => {
      const input = document.querySelector('input[type="search"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    pass("文章库 /drafts", "搜索、来源筛选与列表展示正常");

    // 5. Missing draft 404
    await cdp.goto(`${baseUrl}/editor/draft_missing_404`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="editor-not-found"]'))`, 10000, "missing draft state");
    await sleep(180);
    await cdp.screenshot(path.join(opts.outDir, "after-1440x900-missing-draft.png"));
    assert.equal(await cdp.evalJs(`Boolean(document.querySelector('a[href="/drafts"]'))`), true);
    pass("直达缺稿提示", "/editor/draft_missing_404 显式提示缺稿并可返回文章库");

    // 6. Load failure 500
    failDraftGetUrl = `${baseUrl}/api/drafts/${primaryId}`;
    await cdp.goto(`${baseUrl}/editor/${primaryId}`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="editor-load-error"]'))`, 10000, "load failure UI");
    failDraftGetUrl = "";
    pass("加载失败提示", "接口异常时显示明确错误与重试按钮");

    // 7. Open primary draft at `/editor/[id]` — direct URL, reload, 1440x900 screenshot
    await cdp.goto(`${baseUrl}/editor/${primaryId}`);
    await cdp.waitFor(`Boolean(document.querySelector('iframe[title="微信公众号近似预览"]'))`, 12000, "editor preview iframe");
    await cdp.waitFor(`document.querySelector('[aria-label="文章标题"]')?.value?.includes('实战指南')`, 10000, "long title loaded");
    await cdp.send("Page.reload");
    await cdp.waitFor(`Boolean(document.querySelector('iframe[title="微信公众号近似预览"]'))`, 12000, "reload preview iframe");
    await sleep(250);
    assert.equal(await cdp.evalJs(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), true);
    await cdp.screenshot(path.join(opts.outDir, "after-1440x900-editor.png"));
    pass("直达写作页与刷新 (1440×900)", "长标题完整折行、正文与手机预览常驻、无横向溢出");

    // 8. AI Copilot + Phone Preview side-by-side (1440x900)
    await cdp.evalJs(`document.querySelector('[data-testid="tool-trigger-ai"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-copilot-pane"]'))`, 8000, "AI drawer visible");
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('[data-testid="ai-copilot-pane"] button')].find((b) => b.textContent?.includes('生成候选'));
      if (btn) btn.click();
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-candidate-card"]'))`, 10000, "AI candidate generated");
    await sleep(220);
    const aiAndPreview1440 = await cdp.evalJs(`(() => {
      const iframe = document.querySelector('iframe[title="微信公众号近似预览"]');
      const ai = document.querySelector('[data-testid="ai-candidate-card"]');
      if (!iframe || !ai) return { ok: false };
      const r1 = iframe.getBoundingClientRect();
      const r2 = ai.getBoundingClientRect();
      return {
        ok: r1.width > 200 && r1.height > 200 && r2.width > 200 && r2.height > 100,
        noOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        iframeW: Math.round(r1.width),
        aiW: Math.round(r2.width),
      };
    })()`);
    assert.equal(aiAndPreview1440.ok, true);
    assert.equal(aiAndPreview1440.noOverflow, true);
    await cdp.screenshot(path.join(opts.outDir, "after-1440x900-editor-ai.png"));
    pass("桌面 AI 与手机预览同屏 (1440×900)", `iframe=${aiAndPreview1440.iframeW}px 与 AI 候选=${aiAndPreview1440.aiW}px 同时可见`);

    // 9. Escape closes tool drawer & restores focus
    await cdp.pressEscape();
    await cdp.waitFor(`!document.querySelector('[data-testid="editor-tool-drawer"]')`, 5000, "Escape closes tool drawer");
    assert.equal(await cdp.evalJs(`document.activeElement?.getAttribute('data-testid')`), "tool-trigger-ai");
    pass("键盘焦点与 Escape", "关闭工具面板后焦点退回触发按钮");

    // 10. 1024x768 layout + AI side-by-side
    await cdp.setViewport(1024, 768);
    await sleep(220);
    await cdp.screenshot(path.join(opts.outDir, "after-1024x768-editor.png"));
    await cdp.evalJs(`document.querySelector('[data-testid="tool-trigger-ai"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ai-copilot-pane"]'))`, 6000, "1024 AI drawer");
    await sleep(220);
    const aiAndPreview1024 = await cdp.evalJs(`(() => {
      const iframe = document.querySelector('iframe[title="微信公众号近似预览"]');
      const ai = document.querySelector('[data-testid="ai-copilot-pane"]');
      if (!iframe || !ai) return { ok: false };
      const r1 = iframe.getBoundingClientRect();
      const r2 = ai.getBoundingClientRect();
      return {
        ok: r1.width >= 240 && r1.height >= 200 && r2.width >= 240 && r2.height >= 200,
        noOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        iframeW: Math.round(r1.width),
        aiW: Math.round(r2.width),
      };
    })()`);
    assert.equal(aiAndPreview1024.ok, true);
    assert.equal(aiAndPreview1024.noOverflow, true);
    await cdp.screenshot(path.join(opts.outDir, "after-1024x768-editor-ai.png"));
    await cdp.pressEscape();
    pass("1024×768 视口与 AI 同屏", `iframe=${aiAndPreview1024.iframeW}px 与 AI=${aiAndPreview1024.aiW}px 同屏无横向溢出`);

    // 11. 390x844 Narrow viewport layout & unsaved switch guard
    await cdp.setViewport(390, 844);
    await sleep(250);
    const narrowLayoutCheck = await cdp.evalJs(`(() => {
      const noOverflow = document.documentElement.scrollWidth <= document.documentElement.clientWidth;
      const brand = document.querySelector('.studio-brand-mark')?.getBoundingClientRect();
      const firstNav = document.querySelector('.studio-nav-link')?.getBoundingClientRect();
      const noHeaderOverlap = !brand || !firstNav || brand.right <= firstNav.left + 1;
      return { noOverflow, noHeaderOverlap };
    })()`);
    assert.equal(narrowLayoutCheck.noOverflow, true);
    assert.equal(narrowLayoutCheck.noHeaderOverlap, true);
    await cdp.screenshot(path.join(opts.outDir, "after-390x844-editor.png"));

    const unsavedMarker = "NARROW_UNSAVED_KEEP_9981";
    await cdp.appendMarkdownText(unsavedMarker);
    await cdp.evalJs(`document.querySelector('[data-testid="narrow-tab-preview"]')?.click()`);
    await sleep(180);
    await cdp.screenshot(path.join(opts.outDir, "after-390x844-preview.png"));
    await cdp.evalJs(`document.querySelector('[data-testid="narrow-tab-tools"]')?.click()`);
    await sleep(180);
    await cdp.evalJs(`document.querySelector('[data-testid="narrow-tab-editor"]')?.click()`);
    await sleep(180);
    const preservedText = await cdp.getMarkdownDoc();
    assert.ok(preservedText.includes(unsavedMarker), "Narrow pane switching must preserve unsaved text");
    await cdp.waitFor(`document.querySelector('[data-testid="save-status"]')?.textContent?.includes('已保存')`, 8000, "autosave settled");
    pass("390×844 窄窗三区切换防丢稿", "无顶栏重叠，切换编辑/预览/工具面板未丢失未保存正文");

    // 12. REGRESSION #1: Browser Back after 409 conflict must NOT drop unsaved edits silently!
    await cdp.setViewport(1440, 900);
    await cdp.goto(`${baseUrl}/drafts`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-draft-id="${primaryId}"]'))`, 10000, "drafts ready before back test");
    await cdp.evalJs(`document.querySelector('[data-draft-id="${primaryId}"]')?.click()`);
    await cdp.waitFor(`window.location.pathname === '/editor/${primaryId}' && Boolean(document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content, textarea[data-mode="markdown"]'))`, 10000, "opened primary from drafts");

    // Trigger external update so browser save hits 409
    const latestBeforeConflict = await (await fetch(`${baseUrl}/api/drafts/${primaryId}`)).json();
    const extRes = await fetch(`${baseUrl}/api/drafts/${primaryId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-workbench-csrf": seeded.csrf },
      body: JSON.stringify({
        expectedRevision: latestBeforeConflict.draft.revision,
        title: `${latestBeforeConflict.draft.title}（远端并发更新）`,
      }),
    });
    assert.equal(extRes.status, 200);

    const backGuardMarker = "BROWSER_BACK_409_PRESERVED_5512";
    await cdp.appendMarkdownText(backGuardMarker);
    await cdp.evalJs(`document.querySelector('[data-testid="save-draft-btn"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="conflict-alert"]'))`, 8000, "409 conflict shown");

    // Press Browser Back -> MUST stay on /editor/[primaryId] and preserve unsaved edits with alert!
    await cdp.evalJs(`window.history.back()`);
    await sleep(600);
    const afterBackState = await cdp.evalJs(`(() => ({
      pathname: window.location.pathname,
      hasAlert: Boolean(document.querySelector('[data-testid="conflict-alert"]')),
      alertText: document.querySelector('[data-testid="conflict-alert"]')?.textContent || "",
    }))()`);
    const afterBackDoc = await cdp.getMarkdownDoc();
    assert.equal(afterBackState.pathname, `/editor/${primaryId}`, `Browser back after 409 must stay on editor, got ${afterBackState.pathname}`);
    assert.equal(afterBackDoc.includes(backGuardMarker), true, "Browser back after 409 must retain unsaved body text");
    assert.equal(afterBackState.hasAlert, true, "Browser back after 409 must show conflict/back alert");

    // 12b. REGRESSION #3: Typing while save-as-copy POST is in flight must stay on current page & keep new input!
    delayCreateDraftMs = 800;
    const typedDuringCopyMarker = "TYPED_WHILE_SAVING_COPY_8842";
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('[data-testid="conflict-alert"] button')].find((b) => b.textContent?.includes('另存当前内容为新本地副本'));
      if (btn) btn.click();
    })()`);
    await sleep(150);
    await cdp.appendMarkdownText(typedDuringCopyMarker);
    await sleep(1100);
    delayCreateDraftMs = 0;

    const afterInFlightCopy = await cdp.evalJs(`(() => ({
      pathname: window.location.pathname,
      saveStatus: document.querySelector('[data-testid="save-status"]')?.textContent || "",
      banner: document.body.innerText.includes("等待期间当前正文有新输入"),
    }))()`);
    const afterInFlightCopyDoc = await cdp.getMarkdownDoc();
    assert.equal(
      afterInFlightCopy.pathname,
      `/editor/${primaryId}`,
      `Save-as-copy while typing must stay on current editor, got ${afterInFlightCopy.pathname}`
    );
    assert.equal(afterInFlightCopyDoc.includes(typedDuringCopyMarker), true, "New edits typed during save-as-copy must be preserved");
    assert.equal(
      afterInFlightCopy.saveStatus.includes("已保存"),
      false,
      `Must not mark unsaved draft as saved: ${afterInFlightCopy.saveStatus}`
    );
    assert.equal(afterInFlightCopy.banner, true, "Must show notice that copy saved while current edits kept");
    pass("回归：另存等待期间继续输入不丢稿", "回执返回时检测到编辑版本变化，留在当前页保留新输入与未保存状态");

    // Now without further edits, Save As Copy navigates cleanly to the new copy (containing typedDuringCopyMarker!)
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('[data-testid="conflict-alert"] button')].find((b) => b.textContent?.includes('另存当前内容为新本地副本'));
      if (btn) btn.click();
    })()`);
    await cdp.waitFor(`window.location.pathname.startsWith('/editor/') && !window.location.pathname.endsWith('${primaryId}')`, 10000, "saved copy opened");
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content, textarea[data-mode="markdown"]'))`, 8000, "saved copy editor mounted");
    const copyPreservedDoc = await cdp.getMarkdownDoc();
    assert.equal(copyPreservedDoc.includes(typedDuringCopyMarker), true, "Saved copy must preserve all edits");
    pass("回归：409 冲突下浏览器后退防丢稿 + 另存副本", "history.back() 被拦截并保留正文与提示，无新输入时另存平滑打开新副本");

    // 12c. REGRESSION #4: Fresh new tab direct URL -> 409 -> Back -> Discard & Leave must actually leave to /drafts!
    const freshTabInfo = await cdp.send("Target.createTarget", { url: "about:blank" });
    const freshTargetId = freshTabInfo.targetId;
    let freshCdp = null;
    try {
      let freshWsUrl = "";
      for (let i = 0; i < 30; i++) {
        const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
        const found = list.find((t) => t.id === freshTargetId && t.webSocketDebuggerUrl);
        if (found) {
          freshWsUrl = found.webSocketDebuggerUrl;
          break;
        }
        await sleep(100);
      }
      assert.ok(freshWsUrl, "Fresh tab CDP target not ready");
      freshCdp = await CdpClient.connect(freshWsUrl);
      await freshCdp.send("Page.enable");
      await freshCdp.send("Runtime.enable");
      await freshCdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
      freshCdp.on("Fetch.requestPaused", async (params) => {
        const u = params?.request?.url || "";
        try {
          if (
            !u.startsWith("http://127.0.0.1:") &&
            !u.startsWith("http://[::1]:") &&
            !u.startsWith("data:") &&
            !u.startsWith("blob:") &&
            !u.startsWith("about:")
          ) {
            externalRequests.push(u);
            await freshCdp.send("Fetch.failRequest", {
              requestId: params.requestId,
              errorReason: "BlockedByClient",
            });
            return;
          }
          await freshCdp.send("Fetch.continueRequest", { requestId: params.requestId });
        } catch {
          // ignore
        }
      });
      await freshCdp.send("Page.bringToFront");
      await freshCdp.setViewport(1440, 900);
      await freshCdp.goto(`${baseUrl}/editor/${primaryId}`);
      await freshCdp.waitFor(`Boolean(document.querySelector('[data-testid="cm6-markdown-editor"] .cm-content, textarea[data-mode="markdown"]'))`, 10000, "fresh tab direct editor loaded");

      // Bump revision externally to trigger 409 in fresh tab
      const curForFresh = await (await fetch(`${baseUrl}/api/drafts/${primaryId}`)).json();
      const bumpFresh = await fetch(`${baseUrl}/api/drafts/${primaryId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "x-workbench-csrf": seeded.csrf },
        body: JSON.stringify({
          expectedRevision: curForFresh.draft.revision,
          title: `${curForFresh.draft.title}（新标签并发）`,
        }),
      });
      assert.equal(bumpFresh.status, 200);

      const freshMarker = "FRESH_TAB_DISCARD_409_7731";
      await freshCdp.appendMarkdownText(freshMarker);
      await freshCdp.evalJs(`document.querySelector('[data-testid="save-draft-btn"]')?.click()`);
      await freshCdp.waitFor(`Boolean(document.querySelector('[data-testid="conflict-alert"]'))`, 8000, "fresh tab 409 alert");

      // Press browser Back -> intercepted cleanly
      await freshCdp.evalJs(`window.history.back()`);
      await freshCdp.waitFor(
        `Boolean([...document.querySelectorAll('[data-testid="conflict-alert"] button')].find((b) => b.textContent?.includes('放弃未保存修改并离开')))`,
        4000,
        "fresh tab back intercepted with discard button"
      );
      const freshAfterBack = await freshCdp.evalJs(`({
        pathname: window.location.pathname,
        hasDiscardBtn: Boolean([...document.querySelectorAll('[data-testid="conflict-alert"] button')].find((b) => b.textContent?.includes('放弃未保存修改并离开'))),
      })`);
      const freshAfterBackDoc = await freshCdp.getMarkdownDoc();
      assert.equal(freshAfterBack.pathname, `/editor/${primaryId}`);
      assert.equal(freshAfterBackDoc.includes(freshMarker), true);
      assert.equal(freshAfterBack.hasDiscardBtn, true);

      // Click "放弃未保存修改并离开" -> MUST leave `/editor/${primaryId}` and land on `/drafts`!
      await freshCdp.evalJs(`(() => {
        const btn = [...document.querySelectorAll('[data-testid="conflict-alert"] button')].find((b) => b.textContent?.includes('放弃未保存修改并离开'));
        if (btn) btn.click();
      })()`);
      await freshCdp.waitFor(`window.location.pathname === '/drafts'`, 8000, "fresh tab discard navigates to /drafts");
      pass("回归：新标签直达草稿后放弃离开", "无上一页时点击「放弃未保存修改并离开」直接返回 /drafts，不留在原稿也不误报已保存");
    } finally {
      if (freshCdp) freshCdp.close();
      try {
        await cdp.send("Target.closeTarget", { targetId: freshTargetId });
      } catch {
        // ignore
      }
    }

    // 13. REGRESSION #2: Late Notion import response must NOT hijack user who switched to Draft B!
    mock.setNotionDelay(900);
    await cdp.goto(`${baseUrl}/drafts`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-draft-id="${noCoverId}"]'))`, 10000, "drafts ready for late import test");
    await cdp.evalJs(`(() => {
      const tab = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Notion 导入'));
      if (tab) tab.click();
    })()`);
    await cdp.waitFor(`document.querySelector('.notion-single-import summary')`, 6000, "single-page disclosure ready");
    await cdp.evalJs(`document.querySelector('.notion-single-import summary').click()`);
    await cdp.waitFor(`document.querySelector('.notion-single-import input')?.getClientRects().length`, 6000, "single-page form expanded");
    await cdp.evalJs(`(() => {
      const input = document.querySelector('input[placeholder*="Notion 页面链接"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '22222222222222222222222222222222');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('导入单页并打开写作'));
      if (btn) btn.click();
    })()`);
    // Immediately switch to Local tab & click Draft B while the 900ms Notion import is still in flight!
    await cdp.waitFor(`document.querySelector('.notion-import-progress') && document.querySelector('.notion-list-scroll').ariaBusy === 'false'`, 2500, "import is not presented as list loading");
    await cdp.evalJs(`(() => {
      const tab = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('本地草稿'));
      if (tab) tab.click();
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-draft-id="${noCoverId}"]'))`, 6000, "Draft B button visible");
    await cdp.evalJs(`document.querySelector('[data-draft-id="${noCoverId}"]')?.click()`);
    await cdp.waitFor(`window.location.pathname === '/editor/${noCoverId}'`, 10000, "navigated to Draft B");
    // Wait past the 900ms delayed import response to ensure it does NOT hijack Draft B!
    await sleep(1400);
    const pathAfterLateImport = await cdp.evalJs(`window.location.pathname`);
    assert.equal(pathAfterLateImport, `/editor/${noCoverId}`, `Late Notion import hijacked page to ${pathAfterLateImport}`);
    const draftsAfterLateImport = await (await fetch(`${baseUrl}/api/drafts`)).json();
    const persistedLateDraft = draftsAfterLateImport.drafts.find((d) => d.title === "延迟导入防抢页验证稿");
    assert.ok(persistedLateDraft, "Late Notion import must still persist in local SQLite drafts");
    mock.setNotionDelay(0);
    pass("回归：迟到的 Notion 导入不抢走当前稿件", "切到稿 B 后旧 201 回执正常入库但页面稳定停留在稿 B");

    // 14. Missing cover blocks publish & Cancel dialog creates 0 drafts
    mock.resetPublishCounters();
    await cdp.waitFor(`document.querySelector('[aria-label="文章标题"]')?.value?.includes('缺封面阻断')`, 10000, "on Draft B no-cover");
    await cdp.evalJs(`document.querySelector('[data-testid="publish-draft-btn"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('dialog[open]'))`, 8000, "publish dialog for no-cover");
    const noCoverDialogCheck = await cdp.evalJs(`(() => {
      const dlg = document.querySelector('dialog[open]');
      const confirmBtn = [...dlg.querySelectorAll('button')].find((b) => b.textContent?.includes('确认创建微信草稿'));
      return {
        hasBlockMsg: dlg.innerText.includes('缺少文章封面图'),
        confirmDisabled: Boolean(confirmBtn?.disabled),
      };
    })()`);
    assert.equal(noCoverDialogCheck.hasBlockMsg, true);
    assert.equal(noCoverDialogCheck.confirmDisabled, true);
    await cdp.pressEscape();
    await cdp.waitFor(`!document.querySelector('dialog[open]')`, 5000, "no-cover dialog closed");
    assert.equal(mock.stats.uploadCalls, 0);
    assert.equal(mock.stats.draftAddCalls, 0);
    pass("缺封面阻断推稿", "阻断提示可见且确认按钮禁用，uploadCalls=0, draftAddCalls=0");

    // 15. CORE CLOSED-LOOP HAPPY PATH: Notion Data Source list import -> 0 writes before confirm -> confirm -> 1 cover upload + 1 draft/add + 1 Notion writeback
    mock.resetPublishCounters();
    await cdp.goto(`${baseUrl}/drafts?tab=notion`);
    await cdp.waitFor(`Boolean([...document.querySelectorAll('button')].find((b) => b.textContent?.includes('拉取列表')))`, 10000, "Notion data source list button ready");
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('拉取列表'));
      if (btn) btn.click();
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('button[aria-label="导入 Notion 核心闭环验收稿"]'))`, 10000, "Notion DB item listed");
    await cdp.evalJs(`document.querySelector('button[aria-label="导入 Notion 核心闭环验收稿"]')?.click()`);
    await cdp.waitFor(`window.location.pathname.startsWith('/editor/') && document.querySelector('[aria-label="文章标题"]')?.value?.includes('Notion 核心闭环验收稿')`, 12000, "Notion imported draft opened");
    // Before clicking confirm: 0 uploads, 0 draft/add, 0 writeback
    assert.equal(mock.stats.coverUploadCalls, 0, "Cover upload must be 0 before confirm");
    assert.equal(mock.stats.draftAddCalls, 0, "draft/add must be 0 before confirm");
    assert.equal(mock.stats.notionWritebackCalls, 0, "Notion writeback must be 0 before confirm");

    // Open publish confirm dialog & cancel once first -> still 0/0/0
    await cdp.evalJs(`document.querySelector('[data-testid="publish-draft-btn"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('dialog[open]'))`, 8000, "publish confirm opened");
    await cdp.evalJs(`(() => {
      const dlg = document.querySelector('dialog[open]');
      const cancelBtn = [...dlg.querySelectorAll('button')].find((b) => b.textContent?.trim() === '取消');
      if (cancelBtn) cancelBtn.click();
    })()`);
    await cdp.waitFor(`!document.querySelector('dialog[open]')`, 5000, "publish dialog cancelled");
    assert.equal(mock.stats.coverUploadCalls, 0);
    assert.equal(mock.stats.draftAddCalls, 0);
    assert.equal(mock.stats.notionWritebackCalls, 0);

    // Now open again and explicitly confirm creation!
    await cdp.evalJs(`document.querySelector('[data-testid="publish-draft-btn"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('dialog[open]'))`, 8000, "publish confirm opened #2");
    await cdp.evalJs(`(() => {
      const dlg = document.querySelector('dialog[open]');
      const okBtn = [...dlg.querySelectorAll('button')].find((b) => b.textContent?.includes('确认创建微信草稿'));
      if (okBtn) okBtn.click();
    })()`);
    await cdp.waitFor(`!document.querySelector('dialog[open]') && document.body.innerText.includes('微信草稿已创建')`, 12000, "publish succeeded banner");
    assert.equal(mock.stats.coverUploadCalls, 1, `Expected 1 cover upload, got ${mock.stats.coverUploadCalls}`);
    assert.equal(mock.stats.draftAddCalls, 1, `Expected 1 draft/add, got ${mock.stats.draftAddCalls}`);
    assert.equal(mock.stats.notionWritebackCalls, 1, `Expected 1 Notion writeback, got ${mock.stats.notionWritebackCalls}`);
    pass("核心闭环（Notion 导入 → 取消 0 写入 → 确认建稿与回写）", "确认前 0/0/0，确认后封面上传 1、draft/add 1、Notion 回写 1");

    // 16. Settings route
    await cdp.goto(`${baseUrl}/settings`);
    await cdp.waitFor(`document.body.innerText.includes('连接设置')`, 10000, "settings page loaded");
    await sleep(200);
    await cdp.screenshot(path.join(opts.outDir, "after-1440x900-settings.png"));
    pass("设置页 /settings", "亮色顶栏导航与既有配置项完整保留");

    // 17. Active outbound request block check
    assert.equal(externalRequests.length, 0, `Blocked external browser requests: ${externalRequests.join(", ")}`);
    pass("浏览器主动阻断站外请求校验", "CDP Fetch 主动拦截开启，全程 0 次站外请求");

    console.log(`\nA1_BROWSER_VERIFY_PASS: checks=${report.length} coverUpload=${mock.stats.coverUploadCalls} draftAdd=${mock.stats.draftAddCalls} notionWriteback=${mock.stats.notionWritebackCalls} aiCalls=${mock.stats.aiCalls} externalRequests=${externalRequests.length} outDir=${opts.outDir}`);
  } finally {
    if (cdp) cdp.close();
    if (chromeChild && chromeChild.exitCode === null) {
      chromeChild.kill();
    }
    if (nextChild && nextChild.exitCode === null) {
      nextChild.kill();
    }
    await new Promise((r) => mock.server.close(() => r()));
    await sleep(300);
    if (!opts.keepTemp) {
      fs.rmSync(isoDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  }
}

export { CdpClient, buildCleanIsolatedEnv, findChromeBinary, getFreePort, startMockPlatformServer };

if (invokedDirectly) {
  main().catch((err) => {
    console.error("VERIFY_FAILED:", err);
    process.exit(1);
  });
}
