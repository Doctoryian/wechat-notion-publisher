import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";

// Strict isolated environment BEFORE importing app modules
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-pub-ai-v2-"));
process.env.APP_ISOLATED_TEST = "1";
process.env.APP_DATA_DIR = tempDataDir;
process.env.APP_ALLOWED_MOCK_ORIGINS = "";
process.env.WECHAT_APPID = "wx_AI_V2_MUST_IGNORE";
process.env.WECHAT_APPSECRET = "sec_AI_V2_MUST_IGNORE";

import { POST as aiApplyPost } from "../src/app/api/ai/apply/route";
import { POST as aiAuditPost } from "../src/app/api/ai/audit/route";
import { DELETE as aiChatDelete, GET as aiChatGet } from "../src/app/api/ai/chat/route";
import { GET as aiPersonasGet, POST as aiPersonasPost } from "../src/app/api/ai/personas/route";
import { POST as aiStreamPost } from "../src/app/api/ai/stream/route";
import { GET as sessionGet } from "../src/app/api/session/route";
import {
  BUILTIN_AI_PERSONAS,
  getBuiltinAiPersona,
} from "../src/lib/ai-personas-builtin";
import {
  locateQuoteInMarkdown,
  runLocalComplianceAudit,
} from "../src/lib/compliance-check";
import {
  getAiTaskAvailability,
  isMarkdownAiTask,
} from "../src/lib/ai-presets";
import {
  appendAiChatTurn,
  clearAiChatMessages,
  closeDbForTest,
  createDraft,
  deleteAiPersona,
  deleteDraft,
  getAiPersona,
  getDb,
  getDraft,
  listAiChatMessages,
  listAiPersonas,
  updateDraftWithRevision,
  upsertAiPersona,
  upsertAiProvider,
} from "../src/lib/db";
import {
  applySelectionRewrite,
  computeSelectionTextHash,
} from "../src/lib/ai-router";
import { desktopRequestPolicy } from "../src/lib/desktop-request-policy";
import { redactSecrets } from "../src/lib/security";
import { clearIsolatedSecretsForTest } from "../src/lib/secret-store";

after(() => {
  closeDbForTest();
  clearIsolatedSecretsForTest();
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe("AI 写作助理 2.0 — Task 1: 人设预设与 SQLite 持久化", () => {
  it("内置 4 套只读写作人设完整可用，selection_rewrite 正确映射到润色角色与 Markdown 模式", () => {
    assert.equal(BUILTIN_AI_PERSONAS.length, 4);
    assert.deepEqual(
      BUILTIN_AI_PERSONAS.map((p) => p.id),
      [
        "builtin_tech_column",
        "builtin_warm_narrative",
        "builtin_actionable_list",
        "builtin_casual_share",
      ]
    );
    for (const p of BUILTIN_AI_PERSONAS) {
      assert.equal(p.builtin, true);
      assert.ok(p.systemPrompt.length > 10);
      assert.deepEqual(getBuiltinAiPersona(p.id), p);
    }

    assert.equal(isMarkdownAiTask("selection_rewrite"), true);
    assert.equal(
      getAiTaskAvailability(
        {
          kind: "openai_compatible",
          baseUrl: "https://api.deepseek.com/v1",
          modelId: "deepseek-flash",
          taskRoles: ["润色"],
        },
        "selection_rewrite"
      ),
      "assigned"
    );
  });

  it("自定义人设支持增删改与唯一默认切换，且禁止修改或删除内置人设", () => {
    const p1 = upsertAiPersona({
      name: "我的深度评测人设",
      description: "偏克制与数据导向",
      systemPrompt: "用事实与案例支撑观点，禁用感叹号堆砌。",
      headerSnippet: "> 本文为实测笔记",
      footerSnippet: "---\n欢迎留言交流你的实践体验。",
      isDefault: true,
    });
    assert.equal(p1.builtin, false);
    assert.equal(p1.isDefault, true);
    assert.equal(getAiPersona(p1.id)?.name, "我的深度评测人设");

    const p2 = upsertAiPersona({
      name: "周报速记人设",
      systemPrompt: "精简条理，三点讲透。",
      isDefault: true,
    });
    const all = listAiPersonas();
    assert.ok(all.some((p) => p.id === "builtin_tech_column"));
    assert.equal(all.find((p) => p.id === p1.id)?.isDefault, false);
    assert.equal(all.find((p) => p.id === p2.id)?.isDefault, true);

    assert.throws(
      () =>
        upsertAiPersona({
          id: "builtin_tech_column",
          name: "试图篡改内置人设",
          systemPrompt: "hack",
        }),
      /内置人设/
    );
    assert.throws(() => deleteAiPersona("builtin_tech_column"), /内置人设/);

    assert.equal(deleteAiPersona(p1.id), true);
    assert.equal(getAiPersona(p1.id), null);
  });

  it("多轮对话按草稿严格隔离、支持清空，且删除草稿时级联清理对话记录", () => {
    const d1 = createDraft({ title: "对话草稿1", markdown: "第一篇" });
    const d2 = createDraft({ title: "对话草稿2", markdown: "第二篇" });

    const turn1 = appendAiChatTurn(
      d1.id,
      { content: "帮我优化开头", personaId: "builtin_tech_column" },
      {
        content: "建议以具体痛点切入。",
        providerName: "MockAI",
        modelId: "mock-1",
        personaId: "builtin_tech_column",
      }
    );
    assert.equal(turn1.userMessage.role, "user");
    assert.equal(turn1.assistantMessage.role, "assistant");

    appendAiChatTurn(
      d2.id,
      { content: "列出三点大纲" },
      { content: "1. 背景 2. 拆解 3. 总结", providerName: "MockAI", modelId: "mock-1" }
    );

    assert.equal(listAiChatMessages(d1.id).length, 2);
    assert.equal(listAiChatMessages(d2.id).length, 2);

    assert.equal(clearAiChatMessages(d1.id), 2);
    assert.equal(listAiChatMessages(d1.id).length, 0);
    assert.equal(listAiChatMessages(d2.id).length, 2);

    assert.equal(deleteDraft(d2.id), true);
    assert.equal(listAiChatMessages(d2.id).length, 0);
  });

  it("旧版合成 SQLite 数据库无 ai_personas/ai_chat_messages 表时可安全增量升级", () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-pub-ai-v2-legacy-"));
    const prevDir = process.env.APP_DATA_DIR;
    try {
      closeDbForTest();
      process.env.APP_DATA_DIR = legacyDir;

      const legacyDb = new DatabaseSync(path.join(legacyDir, "app.db"));
      legacyDb.exec(`
        CREATE TABLE drafts (
          id TEXT PRIMARY KEY,
          source_type TEXT NOT NULL,
          source_ref_json TEXT,
          revision INTEGER NOT NULL DEFAULT 1,
          title TEXT NOT NULL DEFAULT '',
          author TEXT NOT NULL DEFAULT '',
          digest TEXT NOT NULL DEFAULT '',
          cover_asset_id TEXT,
          markdown TEXT NOT NULL DEFAULT '',
          html_refined TEXT,
          active_mode TEXT NOT NULL DEFAULT 'markdown',
          html_base_revision INTEGER,
          theme_id TEXT NOT NULL DEFAULT 'wechat-green',
          theme_primary_color TEXT NOT NULL DEFAULT '#07c160',
          theme_font_size INTEGER NOT NULL DEFAULT 15,
          warnings_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      legacyDb.close();

      getDb();
      const created = upsertAiPersona({
        name: "升级后新建人设",
        systemPrompt: "清晰直白",
      });
      assert.equal(getAiPersona(created.id)?.name, "升级后新建人设");
    } finally {
      closeDbForTest();
      process.env.APP_DATA_DIR = prevDir;
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});

describe("AI 写作助理 2.0 — Task 2: 本机零外连合规与 AI 腔体检引擎", () => {
  it("准确检出广告法极限词、微信诱导词、高频 AI 腔与超长段落，并跳过围栏代码块不误报（LF 与 CRLF 均精准行列定位）", () => {
    const mdLines = [
      "第一行正常介绍。",
      "```ts",
      'const slogan = "全网第一 100%有效 转发到朋友圈领取 值得注意的是";',
      "```",
      "~~~md",
      "国家级 总而言之 点在看解锁",
      "~~~",
      "正文里出现全网第一与点在看解锁。",
      "值得注意的是，这个案例很有代表性。",
      "这是一个超长段落测试。".repeat(32), // > 320 chars
    ];
    for (const sep of ["\n", "\r\n"] as const) {
      const issues = runLocalComplianceAudit({
        title: "震惊！！！必看干货？！",
        digest: "100%有效的方法",
        markdown: mdLines.join(sep),
      });

      // Code fence lines (2..7) must NEVER trigger false positives
      assert.equal(
        issues.some((i) => i.line >= 2 && i.line <= 7),
        false,
        `Code block lines must not trigger false positives (${sep === "\r\n" ? "CRLF" : "LF"})`
      );

      // Line 8 hits: 全网第一 (ad_law) & 点在看解锁 (wechat_policy)
      const adHit = issues.find((i) => i.category === "ad_law" && i.line === 8);
      assert.ok(adHit, "Should flag 全网第一 on line 8");
      assert.equal(adHit.column, "正文里出现".length + 1);
      assert.equal(adHit.length, "全网第一".length);

      const wxHit = issues.find((i) => i.category === "wechat_policy" && i.line === 8);
      assert.ok(wxHit, "Should flag 点在看解锁 on line 8");
      assert.equal(wxHit.severity, "high");

      // Line 9 hit: 值得注意的是 (ai_cliche)
      const aiHit = issues.find((i) => i.category === "ai_cliche" && i.line === 9);
      assert.ok(aiHit, "Should flag 值得注意的是 on line 9");
      assert.equal(aiHit.column, 1);

      // Line 10 hit: long paragraph (> 320 chars)
      assert.ok(
        issues.some((i) => i.category === "structure" && i.line === 10),
        "Should flag long paragraph on line 10"
      );

      // Title punctuation & digest ad_law hits (line 0)
      assert.ok(issues.some((i) => i.category === "structure" && i.line === 0));
      assert.ok(issues.some((i) => i.category === "ad_law" && i.line === 0));
    }
  });

  it("locateQuoteInMarkdown 精准返回 1-based 行列号，找不到返回 null", () => {
    const md = "第一行\r\n第二行包含关键句子在这里\r\n第三行";
    const found = locateQuoteInMarkdown(md, "关键句子");
    assert.deepEqual(found, { line: 2, column: 6, length: 4 });
    assert.equal(locateQuoteInMarkdown(md, "不存在的引用"), null);
  });
});

let csrfToken = "";
let mockServer: http.Server;
let mockOrigin = "";
const mockState = {
  failStatus: 0,
  delayBetweenChunksMs: 0,
  lastGeminiKeyHeader: "",
  lastGeminiUrl: "",
  lastSystemPrompt: "",
};

function makeReq(
  urlPath: string,
  method: "GET" | "POST" | "DELETE",
  body?: unknown,
  withCsrf = true,
  signal?: AbortSignal
): NextRequest {
  const headers: Record<string, string> = {
    host: "127.0.0.1:3000",
    origin: "http://127.0.0.1:3000",
  };
  if (withCsrf && method !== "GET") {
    headers["x-workbench-csrf"] = csrfToken;
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  return new NextRequest(`http://127.0.0.1:3000${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });
}

function parseSseTranscript(raw: string): Array<{ event: string; data: unknown }> {
  const events: Array<{ event: string; data: unknown }> = [];
  const blocks = raw.replace(/\r\n/g, "\n").split("\n\n");
  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: JSON.parse(dataLines.join("\n")) });
    }
  }
  return events;
}

describe("AI 写作助理 2.0 — Task 3: SSE 流式引擎、划词改写 R05 门禁与 API 路由", () => {
  before(async () => {
    const sessRes = await sessionGet(makeReq("/api/session", "GET", undefined, false));
    csrfToken = ((await sessRes.json()) as { csrfToken: string }).csrfToken;

    mockServer = http.createServer((req, res) => {
      const url = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        if (mockState.failStatus) {
          res.statusCode = mockState.failStatus;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: "mock upstream error sk-secret-leak" }));
          return;
        }
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

        if (url.endsWith("/chat/completions")) {
          const msgs = (parsed.messages as Array<{ role: string; content: string }>) ?? [];
          mockState.lastSystemPrompt = msgs[0]?.content ?? "";
          if (parsed.stream === true) {
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache",
            });
            // Deliberately split JSON frame AND \r\n\r | \n boundary across TCP writes (Review Focus #1 & #2)
            const frame1 = `data: ${JSON.stringify({ choices: [{ delta: { content: "流式改写" } }] })}\r\n\r\n`;
            const frame2 = `data: ${JSON.stringify({ choices: [{ delta: { content: "后的自然表达。" } }] })}\r\n\r\n`;
            res.write(frame1.slice(0, 19));
            if (mockState.delayBetweenChunksMs > 0) {
              await new Promise((r) => setTimeout(r, mockState.delayBetweenChunksMs));
            }
            if (req.destroyed || res.writableEnded) return;
            res.write(frame1.slice(19, frame1.length - 1));
            res.write(frame1.slice(frame1.length - 1) + frame2);
            res.write("data: [DONE]\r\n\r\n");
            res.end();
            return;
          }

          // Non-streaming audit response
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: "发现 1 处逻辑表述可进一步补充数据来源。",
                      issues: [
                        {
                          severity: "medium",
                          category: "logic_fact",
                          quote: "这个方案可以提升效率",
                          message: "缺少具体对比基线或实测数据。",
                          suggestion: "补充实测耗时或操作步数变化。",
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

        if (url.includes(":streamGenerateContent")) {
          mockState.lastGeminiUrl = url;
          mockState.lastGeminiKeyHeader = String(req.headers["x-goog-api-key"] ?? "");
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
          const p1 = JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Gemini 流式" }] } }],
          });
          const p2 = JSON.stringify({
            candidates: [{ content: { parts: [{ text: "回复完成。" }] } }],
          });
          res.write(`data: ${p1}\r\n\r\n`);
          res.write(`data: ${p2}\r\n\r\n`);
          res.end();
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ error: `unhandled: ${url}` }));
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockServer.address();
    assert.ok(addr && typeof addr !== "string");
    mockOrigin = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (mockServer) {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it("R04: 未放行外部源站时，/api/ai/stream 与 /api/ai/audit 返回 403 且零外连", async () => {
    process.env.APP_ALLOWED_MOCK_ORIGINS = "";
    const blocked = upsertAiProvider({
      name: "未放行模型",
      kind: "openai_compatible",
      baseUrl: "https://api.deepseek.com/v1",
      modelId: "deepseek-flash",
      taskRoles: ["润色"],
      apiKey: "sk-blocked-v2",
    });
    const draft = createDraft({ title: "断网流式测试", markdown: "原始第一段\n\n原始第二段" });

    const streamRes = await aiStreamPost(
      makeReq("/api/ai/stream", "POST", {
        action: "chat",
        draftId: draft.id,
        providerId: blocked.id,
        message: "帮我看看",
      })
    );
    assert.equal(streamRes.status, 403);

    const auditRes = await aiAuditPost(
      makeReq("/api/ai/audit", "POST", {
        draftId: draft.id,
        providerId: blocked.id,
      })
    );
    assert.equal(auditRes.status, 403);
  });

  it("OpenAI 分片 SSE 划词局部改写（含 CRLF/emoji）与 R05 哈希/修订号防覆盖门禁", async () => {
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    mockState.failStatus = 0;
    mockState.delayBetweenChunksMs = 0;

    const provider = upsertAiProvider({
      name: "Mock OpenAI SSE",
      kind: "openai_compatible",
      baseUrl: `${mockOrigin}/v1`,
      modelId: "mock-sse-model",
      taskRoles: ["润色"],
      apiKey: "sk-mock-sse-123",
    });

    const originalMd = "🚀 开篇导语\r\n\r\n需要被局部改写的生硬段落。\r\n\r\n结尾保持原样。";
    const targetPhrase = "需要被局部改写的生硬段落。";
    const from = originalMd.indexOf(targetPhrase);
    const to = from + targetPhrase.length;

    const draft = createDraft({ title: "划词改写测试", markdown: originalMd });

    const res = await aiStreamPost(
      makeReq("/api/ai/stream", "POST", {
        action: "selection_rewrite",
        draftId: draft.id,
        expectedRevision: draft.revision,
        providerId: provider.id,
        personaId: "builtin_tech_column",
        instruction: "去 AI 味",
        selection: { from, to, selectedText: targetPhrase },
      })
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const transcript = parseSseTranscript(await res.text());
    assert.ok(mockState.lastSystemPrompt.includes("技术专栏"));

    const deltas = transcript
      .filter((e) => e.event === "delta")
      .map((e) => (e.data as { text: string }).text)
      .join("");
    assert.equal(deltas, "流式改写后的自然表达。");

    const candEvt = transcript.find((e) => e.event === "candidate");
    assert.ok(candEvt, "Must emit final candidate event");
    const candidate = (candEvt.data as { candidate: {
      baseRevision: number;
      rewrittenSelection: string;
      selectionAnchor: { from: number; to: number; selectedTextHash: string; excerpt: string };
    } }).candidate;
    assert.equal(candidate.rewrittenSelection, "流式改写后的自然表达。");
    assert.equal(candidate.selectionAnchor.from, from);
    assert.equal(candidate.selectionAnchor.to, to);

    // Wrong hash MUST be rejected with 409
    const badHashRes = await aiApplyPost(
      makeReq("/api/ai/apply", "POST", {
        draftId: draft.id,
        baseRevision: draft.revision,
        expectedMode: "markdown",
        taskType: "selection_rewrite",
        rewrittenSelection: candidate.rewrittenSelection,
        selectionAnchor: { ...candidate.selectionAnchor, selectedTextHash: "0000000000000000" },
      })
    );
    assert.equal(badHashRes.status, 409);
    assert.equal(getDraft(draft.id)?.markdown, originalMd);

    // Valid apply replaces ONLY [from, to) and preserves surrounding CRLF + emoji verbatim!
    const okApply = await aiApplyPost(
      makeReq("/api/ai/apply", "POST", {
        draftId: draft.id,
        baseRevision: draft.revision,
        expectedMode: "markdown",
        taskType: "selection_rewrite",
        rewrittenSelection: candidate.rewrittenSelection,
        selectionAnchor: candidate.selectionAnchor,
      })
    );
    assert.equal(okApply.status, 200);
    assert.equal(
      getDraft(draft.id)?.markdown,
      "🚀 开篇导语\r\n\r\n流式改写后的自然表达。\r\n\r\n结尾保持原样。"
    );

    // Re-applying stale v1 candidate now returns 409
    const staleApply = await aiApplyPost(
      makeReq("/api/ai/apply", "POST", {
        draftId: draft.id,
        baseRevision: 1,
        expectedMode: "markdown",
        taskType: "selection_rewrite",
        rewrittenSelection: "不应该覆盖 v2",
        selectionAnchor: candidate.selectionAnchor,
      })
    );
    assert.equal(staleApply.status, 409);

    // Switching to HTML mode also returns 409
    const switched = updateDraftWithRevision(draft.id, 2, {
      activeMode: "html",
      htmlRefined: "<section><p>精修</p></section>",
    });
    assert.equal(switched.ok, true);
    const wrongModeRes = await aiApplyPost(
      makeReq("/api/ai/apply", "POST", {
        draftId: draft.id,
        baseRevision: 3,
        expectedMode: "markdown",
        taskType: "selection_rewrite",
        rewrittenSelection: "不应写入 HTML 模式",
        selectionAnchor: candidate.selectionAnchor,
      })
    );
    assert.equal(wrongModeRes.status, 409);
  });

  it("Gemini SSE 流式多轮对话（密钥仅走 Header）、持久化与中途失败/中止不落脏消息", async () => {
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    mockState.failStatus = 0;
    mockState.delayBetweenChunksMs = 0;

    const geminiProvider = upsertAiProvider({
      name: "Mock Gemini SSE",
      kind: "gemini",
      baseUrl: mockOrigin,
      modelId: "gemini-3.5-flash-lite",
      taskRoles: ["润色"],
      apiKey: "gemini-sse-header-key-999",
    });
    const draft = createDraft({ title: "对话测试稿", markdown: "文章内容正文" });

    // 1. Successful Gemini SSE chat turn
    const chatRes = await aiStreamPost(
      makeReq("/api/ai/stream", "POST", {
        action: "chat",
        draftId: draft.id,
        providerId: geminiProvider.id,
        message: "帮我提炼三个金句",
        includeDraftContext: true,
      })
    );
    assert.equal(chatRes.status, 200);
    const events = parseSseTranscript(await chatRes.text());
    assert.equal(mockState.lastGeminiKeyHeader, "gemini-sse-header-key-999");
    assert.equal(mockState.lastGeminiUrl.includes("key="), false);
    assert.ok(events.some((e) => e.event === "done"));

    const historyRes = await aiChatGet(
      makeReq(`/api/ai/chat?draftId=${encodeURIComponent(draft.id)}`, "GET", undefined, false)
    );
    assert.equal(historyRes.status, 200);
    const historyBody = (await historyRes.json()) as { messages: Array<{ role: string; content: string }> };
    assert.equal(historyBody.messages.length, 2);
    assert.equal(historyBody.messages[1].content, "Gemini 流式回复完成。");

    // 2. Upstream 502 error during chat MUST NOT persist dirty messages and MUST redact secrets (Review Focus #2)
    mockState.failStatus = 502;
    const failRes = await aiStreamPost(
      makeReq("/api/ai/stream", "POST", {
        action: "chat",
        draftId: draft.id,
        providerId: geminiProvider.id,
        message: "这次会失败",
      })
    );
    const failText = await failRes.text();
    assert.equal(failText.includes("sk-secret-leak"), false);
    assert.equal(listAiChatMessages(draft.id).length, 2, "Failed chat must not write partial/dirty messages");
    mockState.failStatus = 0;

    // 2b. Client AbortController mid-stream must NOT write partial/dirty messages (Review Focus #2)
    const slowProvider = upsertAiProvider({
      name: "Mock Slow Stream AI",
      kind: "openai_compatible",
      baseUrl: `${mockOrigin}/v1`,
      modelId: "mock-slow",
      taskRoles: ["润色"],
      apiKey: "sk-slow-abort-test",
    });
    mockState.delayBetweenChunksMs = 180;
    const abortCtrl = new AbortController();
    const abortRes = await aiStreamPost(
      makeReq(
        "/api/ai/stream",
        "POST",
        {
          action: "chat",
          draftId: draft.id,
          providerId: slowProvider.id,
          message: "会被客户端中途取消的消息",
        },
        true,
        abortCtrl.signal
      )
    );
    assert.equal(abortRes.status, 200);
    setTimeout(() => abortCtrl.abort(), 40);
    try {
      await abortRes.text();
    } catch {
      // Expected abort error while reading stream
    }
    mockState.delayBetweenChunksMs = 0;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      listAiChatMessages(draft.id).length,
      2,
      "Aborted mid-stream chat must not persist dirty user or partial assistant message"
    );

    // 3. DELETE /api/ai/chat requires CSRF (403 without) and clears history when valid
    const delNoCsrf = await aiChatDelete(
      makeReq(`/api/ai/chat?draftId=${encodeURIComponent(draft.id)}`, "DELETE", undefined, false)
    );
    assert.equal(delNoCsrf.status, 403);
    const delOk = await aiChatDelete(
      makeReq(`/api/ai/chat?draftId=${encodeURIComponent(draft.id)}`, "DELETE")
    );
    assert.equal(delOk.status, 200);
    assert.equal(listAiChatMessages(draft.id).length, 0);
  });

  it("人设接口 (/api/ai/personas) 与两段式发前体检 (/api/ai/audit) 闭环", async () => {
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    mockState.failStatus = 0;

    // Personas GET/POST/DELETE + builtin 403 guard
    const listRes = await aiPersonasGet(makeReq("/api/ai/personas", "GET", undefined, false));
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { personas: Array<{ id: string }> };
    assert.ok(listBody.personas.length >= 4);

    const forbidEdit = await aiPersonasPost(
      makeReq("/api/ai/personas", "POST", {
        action: "upsert",
        id: "builtin_tech_column",
        name: "覆盖内置",
      })
    );
    assert.equal(forbidEdit.status, 403);

    const createRes = await aiPersonasPost(
      makeReq("/api/ai/personas", "POST", {
        action: "upsert",
        name: "API测试人设",
        systemPrompt: "务实精炼",
      })
    );
    assert.equal(createRes.status, 200);
    const createdPersona = ((await createRes.json()) as { persona: { id: string } }).persona;

    const delRes = await aiPersonasPost(
      makeReq("/api/ai/personas", "POST", {
        action: "delete",
        id: createdPersona.id,
      })
    );
    assert.equal(delRes.status, 200);

    // Two-stage Audit API
    const auditProvider = upsertAiProvider({
      name: "Mock Audit AI",
      kind: "openai_compatible",
      baseUrl: `${mockOrigin}/v1`,
      modelId: "mock-audit",
      taskRoles: ["润色"],
      apiKey: "sk-audit-123",
    });
    const draft = createDraft({
      title: "体检测试稿",
      markdown: "第一行正常。\n值得注意的是，这个方案可以提升效率。\n全网第一的口号。",
    });
    const auditRes = await aiAuditPost(
      makeReq("/api/ai/audit", "POST", {
        draftId: draft.id,
        providerId: auditProvider.id,
      })
    );
    assert.equal(auditRes.status, 200);
    const auditBody = (await auditRes.json()) as {
      localIssues: Array<{ category: string; line: number }>;
      aiIssues: Array<{ category: string; line: number; column: number }>;
      summary: string;
    };
    assert.ok(auditBody.localIssues.some((i) => i.category === "ad_law" && i.line === 3));
    assert.ok(auditBody.localIssues.some((i) => i.category === "ai_cliche" && i.line === 2));
    assert.equal(auditBody.aiIssues.length, 1);
    assert.equal(auditBody.aiIssues[0].line, 2);
    assert.ok(auditBody.summary.includes("1 处"));
  });

  it("回归加固：CRLF 多行局部改写不混入孤立 LF、CommonMark 围栏规则、桌面模式策略与 Gemini Key 脱敏", () => {
    // 1. Multi-line LF replacement inside CRLF draft preserves strict CRLF (zero stray \n)
    const crlfDoc = "第一行\r\n\r\n旧段落内容\r\n\r\n第三行";
    const from = crlfDoc.indexOf("旧段落内容");
    const to = from + "旧段落内容".length;
    const replaced = applySelectionRewrite({
      markdown: crlfDoc,
      anchor: {
        from,
        to,
        selectedTextHash: computeSelectionTextHash("旧段落内容"),
        excerpt: "旧段落内容",
      },
      replacement: "新段落A\n新段落B",
    });
    assert.equal(replaced, "第一行\r\n\r\n新段落A\r\n新段落B\r\n\r\n第三行");
    assert.equal(/(?<!\r)\n/.test(replaced), false, "CRLF draft must never gain lone LF");

    // 2. CommonMark fence scanner: inline triple-backtick does not open fence; ```foo does not close fence
    const fenceIssues = runLocalComplianceAudit({
      title: "围栏规则测试",
      digest: "",
      markdown: [
        "```inline``` 这里的全网第一必须被检出",
        "```ts",
        "```not-a-close-fence",
        "全网第一 在代码块内仍应忽略",
        "```",
        "闭合后的全网第一必须被检出",
      ].join("\n"),
    });
    const adLines = fenceIssues.filter((i) => i.category === "ad_law").map((i) => i.line);
    assert.deepEqual(adLines, [1, 6]);

    // 3. Desktop product policy allows AI 2.0 routes while credentials-only blocks them
    const prevProduct = process.env.APP_DESKTOP_PRODUCT;
    const prevCred = process.env.APP_DESKTOP_CREDENTIALS_ONLY;
    const prevToken = process.env.APP_PREVIEW_SESSION;
    const prevPort = process.env.PORT;
    try {
      process.env.APP_PREVIEW_SESSION = "sess_test_123";
      process.env.PORT = "3210";

      const makeDesktopReq = (p: string, method: string) =>
        new NextRequest(`http://127.0.0.1:3210${p}`, {
          method,
          headers: {
            host: "127.0.0.1:3210",
            origin: "http://127.0.0.1:3210",
            "x-workbench-preview-session": "sess_test_123",
          },
        });

      process.env.APP_DESKTOP_PRODUCT = "1";
      process.env.APP_DESKTOP_CREDENTIALS_ONLY = "0";
      assert.equal(desktopRequestPolicy(makeDesktopReq("/api/ai/stream", "POST")).status, 200);
      assert.equal(desktopRequestPolicy(makeDesktopReq("/api/ai/audit", "POST")).status, 200);
      assert.equal(desktopRequestPolicy(makeDesktopReq("/api/ai/personas", "GET")).status, 200);
      assert.equal(desktopRequestPolicy(makeDesktopReq("/api/ai/personas", "POST")).status, 200);
      assert.equal(desktopRequestPolicy(makeDesktopReq("/api/ai/chat", "GET")).status, 200);
      assert.equal(desktopRequestPolicy(makeDesktopReq("/api/ai/chat", "DELETE")).status, 200);

      process.env.APP_DESKTOP_PRODUCT = "0";
      process.env.APP_DESKTOP_CREDENTIALS_ONLY = "1";
      assert.equal(desktopRequestPolicy(makeDesktopReq("/api/ai/stream", "POST")).status, 403);
      assert.equal(desktopRequestPolicy(makeDesktopReq("/api/ai/chat", "DELETE")).status, 403);
    } finally {
      if (prevProduct === undefined) delete process.env.APP_DESKTOP_PRODUCT;
      else process.env.APP_DESKTOP_PRODUCT = prevProduct;
      if (prevCred === undefined) delete process.env.APP_DESKTOP_CREDENTIALS_ONLY;
      else process.env.APP_DESKTOP_CREDENTIALS_ONLY = prevCred;
      if (prevToken === undefined) delete process.env.APP_PREVIEW_SESSION;
      else process.env.APP_PREVIEW_SESSION = prevToken;
      if (prevPort === undefined) delete process.env.PORT;
      else process.env.PORT = prevPort;
    }

    // 4. Gemini AIza API key redaction
    const redacted = redactSecrets("Upstream rejected AIzaSyDummySecretKeyValue1234567890 in error");
    assert.equal(redacted.includes("AIzaSyDummySecretKeyValue1234567890"), false);
    assert.ok(redacted.includes("[REDACTED_API_KEY]"));
  });
});
