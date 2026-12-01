import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";

// Strict isolated environment BEFORE importing app modules
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-pub-phase2-"));
process.env.APP_ISOLATED_TEST = "1";
process.env.APP_DATA_DIR = tempDataDir;
process.env.APP_ALLOWED_MOCK_ORIGINS = "";
process.env.WECHAT_APPID = "wx_PHASE2_MUST_IGNORE";
process.env.WECHAT_APPSECRET = "sec_PHASE2_MUST_IGNORE";

import { POST as aiApplyPost } from "../src/app/api/ai/apply/route";
import { POST as aiPost } from "../src/app/api/ai/route";
import { GET as sessionGet } from "../src/app/api/session/route";
import { GET as themesGet, POST as themesPost } from "../src/app/api/themes/route";
import {
  AI_PROVIDER_PRESETS,
  extractNotionDatabaseIdFromInput,
} from "../src/lib/ai-presets";
import {
  detectImageDimensions,
  evaluateCoverAspectRatio,
  extractMarkdownParagraphs,
  runAiTask,
} from "../src/lib/ai-router";
import {
  closeDbForTest,
  createDraft,
  getDraft,
  updateDraftWithRevision,
  upsertAiProvider,
} from "../src/lib/db";
import {
  buildManualCopyRichText,
  renderMarkdownToWechatHtml,
  sanitizeAndInspectHtml,
} from "../src/lib/renderer";
import { clearIsolatedSecretsForTest } from "../src/lib/secret-store";
import {
  sanitizeCustomThemeCss,
  sanitizeWechatHtml,
  WECHAT_ALLOWED_TAGS,
} from "../src/lib/security";
import { BUILTIN_THEMES } from "../src/lib/themes-builtin";

// Valid 1x1 PNG (1:1 aspect ratio -> mismatch for 2.35:1 cover)
const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d646420000000049454e44ae426082",
  "hex"
);

let csrfToken = "";
let mockAiServer: http.Server;
let mockAiOrigin = "";
const mockAiState = {
  failStatus: 0,
  delayMs: 0,
  lastGeminiKeyHeader: "",
  lastGeminiUrl: "",
  textCalls: 0,
  imageCalls: 0,
};

function makeReq(urlPath: string, method: "GET" | "POST", body?: unknown): NextRequest {
  const headers: Record<string, string> = {
    host: "127.0.0.1:3000",
    origin: "http://127.0.0.1:3000",
  };
  if (method !== "GET") {
    headers["x-workbench-csrf"] = csrfToken;
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  return new NextRequest(`http://127.0.0.1:3000${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

before(async () => {
  const sessRes = await sessionGet(makeReq("/api/session", "GET"));
  csrfToken = ((await sessRes.json()) as { csrfToken: string }).csrfToken;

  mockAiServer = http.createServer((req, res) => {
    const url = req.url ?? "";
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      if (mockAiState.delayMs > 0) {
        await new Promise((r) => setTimeout(r, mockAiState.delayMs));
      }
      if (res.writableEnded || req.destroyed) return;

      res.setHeader("Content-Type", "application/json");
      if (mockAiState.failStatus) {
        res.statusCode = mockAiState.failStatus;
        res.end(JSON.stringify({ error: "mock provider unavailable" }));
        return;
      }

      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      if (url.endsWith("/chat/completions")) {
        mockAiState.textCalls += 1;
        const msgs = (parsed.messages as Array<{ content: string }>) ?? [];
        const sys = msgs[0]?.content ?? "";
        if (sys.includes("标题与摘要")) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      titles: [
                        "标题候选一：更清晰的公众号工作流",
                        "标题候选二：本地创作闭环指南",
                        "标题候选三：告别反复复制粘贴",
                        "标题候选四：从草稿到推稿全流程",
                        "标题候选五：写作者的自动化助手",
                      ],
                      digest: "这是一段符合微信 120 字上限的测试摘要内容。",
                    }),
                  },
                },
              ],
            })
          );
          return;
        }
        if (sys.includes("HTML 排版")) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content:
                      '<section style="padding:8px;"><p style="color:#16694f;">安全排版段落</p><script>alert("xss")</script></section>',
                  },
                },
              ],
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "# 润色后标题\n\n第一段润色正文。\n\n第二段润色正文。",
                },
              },
            ],
          })
        );
        return;
      }

      if (url.endsWith("/images/generations")) {
        mockAiState.imageCalls += 1;
        res.end(
          JSON.stringify({
            data: [{ b64_json: PNG_1X1.toString("base64") }],
          })
        );
        return;
      }

      if (url.includes(":generateContent")) {
        mockAiState.lastGeminiUrl = url;
        mockAiState.lastGeminiKeyHeader = String(req.headers["x-goog-api-key"] ?? "");
        const genCfg = parsed.generationConfig as { responseModalities?: string[] } | undefined;
        if (genCfg?.responseModalities?.includes("IMAGE")) {
          mockAiState.imageCalls += 1;
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        inlineData: {
                          mimeType: "image/png",
                          data: PNG_1X1.toString("base64"),
                        },
                      },
                    ],
                  },
                },
              ],
            })
          );
          return;
        }
        mockAiState.textCalls += 1;
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: "Gemini 润色后的段落内容。" }],
                },
              },
            ],
          })
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: `unhandled mock AI path: ${url}` }));
    });
  });

  await new Promise<void>((resolve) => mockAiServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = mockAiServer.address();
  assert.ok(addr && typeof addr !== "string");
  mockAiOrigin = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => mockAiServer.close(() => resolve()));
  closeDbForTest();
  clearIsolatedSecretsForTest();
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe("二期: AI 多模型路由、隔离保护、取消与失败保留原文", () => {
  it("未放行外部模型源站时，/api/ai 返回 403 且原草稿无改动", async () => {
    process.env.APP_ALLOWED_MOCK_ORIGINS = "";
    const provider = upsertAiProvider({
      name: "未放行外部模型",
      kind: "openai_compatible",
      baseUrl: "https://api.deepseek.com/v1",
      modelId: "deepseek-chat",
      apiKey: "sk-fake-blocked-key",
    });
    const draft = createDraft({ title: "断网测试稿", markdown: "原始正文不可被改动" });

    const res = await aiPost(
      makeReq("/api/ai", "POST", {
        draftId: draft.id,
        expectedRevision: draft.revision,
        providerId: provider.id,
        taskType: "polish",
      })
    );
    assert.equal(res.status, 403);
    assert.equal(getDraft(draft.id)?.markdown, "原始正文不可被改动");
  });

  it("支持 OpenAI 兼容与 Gemini（API Key 仅走 Header 不进 URL）；失败与主动取消均保留原文", async () => {
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockAiOrigin;
    mockAiState.failStatus = 0;
    mockAiState.delayMs = 0;

    const openaiProvider = upsertAiProvider({
      name: "Mock DeepSeek",
      kind: "openai_compatible",
      baseUrl: `${mockAiOrigin}/v1`,
      modelId: "mock-chat-model",
      apiKey: "sk-mock-secret-123",
    });
    const geminiProvider = upsertAiProvider({
      name: "Mock Gemini",
      kind: "gemini",
      baseUrl: mockAiOrigin,
      modelId: "mock-gemini-model",
      apiKey: "gemini-mock-key-xyz",
    });

    const draft = createDraft({
      title: "二期测试稿",
      markdown: "第一段正文。\n\n第二段正文。",
    });

    // 1. Gemini polish: key sent via x-goog-api-key header, NEVER in URL query string
    const gemRes = await aiPost(
      makeReq("/api/ai", "POST", {
        draftId: draft.id,
        expectedRevision: draft.revision,
        providerId: geminiProvider.id,
        taskType: "polish",
      })
    );
    assert.equal(gemRes.status, 200);
    assert.equal(mockAiState.lastGeminiKeyHeader, "gemini-mock-key-xyz");
    assert.equal(mockAiState.lastGeminiUrl.includes("key="), false);

    // 2. Title & digest structured output (5 titles + <=120 digest)
    const tdRes = await aiPost(
      makeReq("/api/ai", "POST", {
        draftId: draft.id,
        expectedRevision: draft.revision,
        providerId: openaiProvider.id,
        taskType: "title_digest",
      })
    );
    assert.equal(tdRes.status, 200);
    const tdBody = (await tdRes.json()) as {
      candidate: { titles: Array<{ withinLimit: boolean }>; digest: { withinLimit: boolean } };
    };
    assert.equal(tdBody.candidate.titles.length, 5);
    assert.equal(tdBody.candidate.digest.withinLimit, true);

    // 3. Layout HTML output is sanitized (XSS <script> stripped!)
    const layoutRes = await aiPost(
      makeReq("/api/ai", "POST", {
        draftId: draft.id,
        expectedRevision: draft.revision,
        providerId: openaiProvider.id,
        taskType: "layout_html",
      })
    );
    assert.equal(layoutRes.status, 200);
    const layoutBody = (await layoutRes.json()) as { candidate: { suggestedHtml: string } };
    assert.equal(layoutBody.candidate.suggestedHtml.includes("<script"), false);
    assert.equal(layoutBody.candidate.suggestedHtml.includes("安全排版段落"), true);

    // 4. Provider 503 failure preserves original draft & redacts secrets
    mockAiState.failStatus = 503;
    const failRes = await aiPost(
      makeReq("/api/ai", "POST", {
        draftId: draft.id,
        expectedRevision: draft.revision,
        providerId: openaiProvider.id,
        taskType: "polish",
      })
    );
    assert.equal(failRes.status, 400);
    assert.equal(getDraft(draft.id)?.markdown, "第一段正文。\n\n第二段正文。");
    mockAiState.failStatus = 0;

    // 5. AbortController cancellation aborts cleanly and leaves draft untouched
    mockAiState.delayMs = 500;
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 60);
    await assert.rejects(
      () =>
        runAiTask(
          {
            draftId: draft.id,
            expectedRevision: draft.revision,
            providerId: openaiProvider.id,
            taskType: "polish",
          },
          { signal: abortCtrl.signal }
        ),
      /已取消/
    );
    mockAiState.delayMs = 0;
    assert.equal(getDraft(draft.id)?.revision, 1);
  });
});

describe("AI 预设更新", () => {
  it("八家厂商采用已核对的新默认，旧型号不再出现在新建选项中", () => {
    const defaults = {
      deepseek: "deepseek-flash",
      qwen: "qwen3.7-plus",
      doubao: "doubao-seed-2-1-lite-260915",
      kimi: "kimi-k3",
      zhipu: "glm-5.3-flash",
      openai: "gpt-6-luna",
      gemini: "gemini-3.5-flash-lite",
      openrouter: "anthropic/claude-sonnet-5.5",
    };
    const presets = AI_PROVIDER_PRESETS.filter((p) => p.id !== "custom");
    assert.deepEqual(Object.fromEntries(presets.map((p) => [p.id, p.defaultModelId])), defaults);
    for (const preset of presets) {
      assert.ok(preset.models.some((model) => model.id === preset.defaultModelId));
      for (const model of preset.models) {
        assert.doesNotMatch(model.id, /^(moonshot-v1-|kimi-k2-0711-preview$|gemini-2\.0-flash-preview-image-generation$)/);
      }
    }
  });

  it("官方 GPT 与 Kimi 新文本预设省略固定采样参数，同 ID 的中转配置不变", async () => {
    const draft = createDraft({ title: "模型兼容性合成稿", markdown: "这段正文不应被候选覆盖。" });
    const cases = [
      ["https://api.openai.com/v1", "gpt-6-luna", undefined],
      ["https://api.openai.com/v1/chat/completions", "gpt-6.2-sol", undefined],
      ["https://api.moonshot.cn/v1", "kimi-k3", undefined],
      ["https://api.moonshot.cn/v1", "kimi-k3.1-pro", undefined],
      ["https://relay.invalid/v1", "gpt-6.2-sol", 0.6],
      ["https://relay.invalid/v1", "kimi-k3", 0.6],
    ] as const;
    const actual: unknown[] = [];
    for (const [baseUrl, modelId] of cases) {
      const provider = upsertAiProvider({ name: modelId, kind: "openai_compatible", baseUrl, modelId, apiKey: "synthetic-preset-key" });
      const candidate = await runAiTask(
        { draftId: draft.id, expectedRevision: draft.revision, providerId: provider.id, taskType: "polish" },
        {
          customFetch: async (url, init) => {
            assert.equal(String(url), baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`);
            assert.equal(typeof init?.body, "string");
            const body = JSON.parse(String(init?.body));
            assert.equal(body.model, modelId);
            actual.push(body.temperature);
            return Response.json({ choices: [{ message: { content: "合成润色候选" } }] });
          },
        },
      );
      assert.equal(candidate.taskType, "polish");
      assert.equal(getDraft(draft.id)?.markdown, draft.markdown);
    }
    assert.deepEqual(actual, cases.map(([, , expected]) => expected));
  });

  it("官方 GPT Image 使用默认 base64 响应，不更改中转接口的显式参数", async () => {
    const draft = createDraft({ title: "生图兼容性合成稿", markdown: "仅使用固定的测试图片" });
    const requests: unknown[] = [];
    for (const baseUrl of ["https://api.openai.com/v1", "https://relay.invalid/v1"]) {
      const provider = upsertAiProvider({
        name: "图像预设合成配置", kind: "openai_compatible", baseUrl, modelId: "gpt-image-2.6-flare", apiKey: "synthetic-image-key",
      });
      const candidate = await runAiTask(
        { draftId: draft.id, expectedRevision: draft.revision, providerId: provider.id, taskType: "generate_cover" },
        {
          customFetch: async (url, init) => {
            assert.equal(String(url), `${baseUrl}/images/generations`);
            const body = JSON.parse(String(init?.body));
            assert.equal(body.model, "gpt-image-2.6-flare");
            requests.push(body.response_format);
            return Response.json({ data: [{ b64_json: PNG_1X1.toString("base64") }] });
          },
        },
      );
      assert.equal(candidate.taskType, "generate_cover");
      assert.ok(candidate.assetId);
      assert.equal(getDraft(draft.id)?.revision, draft.revision);
    }
    assert.deepEqual(requests, [undefined, "b64_json"]);
  });

  it("Gemini 旧空配置提示填写模型，不隐式调用旧默认或切换模型", async () => {
    const provider = upsertAiProvider({ name: "旧空模型合成配置", kind: "gemini", apiKey: "synthetic-gemini-key" });
    const draft = createDraft({ title: "空模型合成稿", markdown: "无需外部请求" });
    let calls = 0;
    await assert.rejects(
      runAiTask(
        { draftId: draft.id, expectedRevision: draft.revision, providerId: provider.id, taskType: "polish" },
        { customFetch: async () => { calls++; return Response.json({ candidates: [{ content: { parts: [{ text: "不应调用" }] } }] }); } },
      ),
      /填写.*模型 ID/,
    );
    assert.equal(calls, 0);
  });
});

describe("R05 二期: 过期 AI 候选、模式切换与段落锚点变更禁止覆盖", () => {
  it("发起 AI 后编辑正文或切换模式，调用 /api/ai/apply 必须返回 409 且不覆盖新稿", async () => {
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockAiOrigin;
    const provider = upsertAiProvider({
      name: "Mock R05",
      kind: "openai_compatible",
      baseUrl: `${mockAiOrigin}/v1`,
      modelId: "mock-model",
      apiKey: "sk-mock-r05",
    });

    const draft = createDraft({
      title: "R05 二期草稿",
      markdown: "段落一原始文本\n\n段落二原始文本",
    });
    assert.equal(draft.revision, 1);

    // Generate polish candidate & inline image candidate anchored to v1
    const polishRes = await aiPost(
      makeReq("/api/ai", "POST", {
        draftId: draft.id,
        expectedRevision: 1,
        providerId: provider.id,
        taskType: "polish",
      })
    );
    const { candidate: polishCand } = (await polishRes.json()) as {
      candidate: { baseRevision: number; polishedMarkdown: string };
    };

    const imgRes = await aiPost(
      makeReq("/api/ai", "POST", {
        draftId: draft.id,
        expectedRevision: 1,
        providerId: provider.id,
        taskType: "generate_inline_image",
        paragraphIndex: 0,
      })
    );
    const { candidate: imgCand } = (await imgRes.json()) as {
      candidate: {
        baseRevision: number;
        assetId: string;
        paragraphAnchor: { index: number; hash: string; excerpt: string };
      };
    };
    assert.ok(imgCand.assetId);
    assert.equal(imgCand.paragraphAnchor.index, 0);

    // Now user edits draft to v2!
    const edited = updateDraftWithRevision(draft.id, 1, {
      markdown: "用户刚保存的新段落一\n\n段落二原始文本",
    });
    assert.equal(edited.ok, true);

    // Attempting to apply stale v1 polish candidate MUST return 409 and NOT overwrite v2
    const applyStalePolish = await aiApplyPost(
      makeReq("/api/ai/apply", "POST", {
        draftId: draft.id,
        baseRevision: polishCand.baseRevision,
        expectedMode: "markdown",
        taskType: "polish",
        polishedMarkdown: polishCand.polishedMarkdown,
      })
    );
    assert.equal(applyStalePolish.status, 409);
    assert.equal(getDraft(draft.id)?.markdown, "用户刚保存的新段落一\n\n段落二原始文本");

    // Attempting to apply inline image with stale paragraph hash even at v2 MUST return 409
    const applyStaleAnchor = await aiApplyPost(
      makeReq("/api/ai/apply", "POST", {
        draftId: draft.id,
        baseRevision: 2,
        expectedMode: "markdown",
        taskType: "generate_inline_image",
        assetId: imgCand.assetId,
        paragraphAnchor: imgCand.paragraphAnchor,
      })
    );
    assert.equal(applyStaleAnchor.status, 409);

    // Now re-anchor at current v2 paragraph 0 -> succeeds and inserts below paragraph 0!
    const currentAnchors = extractMarkdownParagraphs(getDraft(draft.id)!.markdown);
    const applyValidAnchor = await aiApplyPost(
      makeReq("/api/ai/apply", "POST", {
        draftId: draft.id,
        baseRevision: 2,
        expectedMode: "markdown",
        taskType: "generate_inline_image",
        assetId: imgCand.assetId,
        paragraphAnchor: currentAnchors[0],
      })
    );
    assert.equal(applyValidAnchor.status, 200);
    assert.ok(getDraft(draft.id)!.markdown.includes(`asset://${imgCand.assetId}`));

    // Switch mode to HTML -> attempting to apply markdown polish at current revision MUST return 409
    const switched = updateDraftWithRevision(draft.id, 3, {
      activeMode: "html",
      htmlRefined: "<section><p>精修稿</p></section>",
    });
    assert.equal(switched.ok, true);
    const applyWrongMode = await aiApplyPost(
      makeReq("/api/ai/apply", "POST", {
        draftId: draft.id,
        baseRevision: 4,
        expectedMode: "markdown",
        taskType: "polish",
        polishedMarkdown: "不应覆盖 HTML 模式",
      })
    );
    assert.equal(applyWrongMode.status, 409);
  });

  it("封面生图检测尺寸与 2.35:1 比例不符时明确返回降级提示", async () => {
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockAiOrigin;
    const dims = detectImageDimensions(PNG_1X1);
    assert.deepEqual(dims, { width: 1, height: 1 });
    const evalRes = evaluateCoverAspectRatio(1, 1);
    assert.equal(evalRes.aspectMatch, "mismatch");
    assert.match(evalRes.aspectGuidance ?? "", /2\.35:1/);

    const provider = upsertAiProvider({
      name: "Mock Cover Gemini",
      kind: "gemini",
      baseUrl: mockAiOrigin,
      modelId: "mock-gemini-image",
      apiKey: "gemini-img-key",
    });
    const draft = createDraft({ title: "封面比例测试", markdown: "正文" });

    const coverRes = await aiPost(
      makeReq("/api/ai", "POST", {
        draftId: draft.id,
        expectedRevision: draft.revision,
        providerId: provider.id,
        taskType: "generate_cover",
      })
    );
    assert.equal(coverRes.status, 200);
    const { candidate } = (await coverRes.json()) as {
      candidate: { assetId: string; aspectMatch: string; aspectGuidance: string };
    };
    assert.ok(candidate.assetId);
    assert.equal(candidate.aspectMatch, "mismatch");
    assert.match(candidate.aspectGuidance, /居中裁剪/);
  });
});

describe("二期: 自定义 CSS 主题安全净化、持久化与内联渲染", () => {
  it("剥离 @import、url(...)、</style>、expression(...) 并安全渲染保存的自定义主题", async () => {
    const hostileCss = `
      @import url("https://evil.example/a.css");
      .wx-article h1 { color: {{PRIMARY}}; background: url("https://evil.example/track.png"); }
      </style><script>alert(1)</script><style>
      .wx-article p { width: expression(alert(2)); font-size: {{FONT_SIZE}}; }
    `;
    const sanitized = sanitizeCustomThemeCss(hostileCss);
    assert.equal(sanitized.css.includes("@import"), false);
    assert.equal(sanitized.css.includes("url("), false);
    assert.equal(sanitized.css.includes("</style"), false);
    assert.equal(sanitized.css.includes("expression("), false);
    assert.ok(sanitized.strippedWarnings.length >= 3);

    // Save via /api/themes
    const saveRes = await themesPost(
      makeReq("/api/themes", "POST", {
        action: "upsert",
        name: "学术深蓝自定义",
        description: "测试自定义主题",
        primaryColor: "#1d4ed8",
        fontSize: 16,
        cssText: hostileCss,
      })
    );
    assert.equal(saveRes.status, 200);
    const { theme } = (await saveRes.json()) as { theme: { id: string } };
    assert.ok(theme.id.startsWith("custom_"));

    // Verify GET /api/themes lists it
    const listRes = await themesGet(makeReq("/api/themes", "GET"));
    const listBody = (await listRes.json()) as { customThemes: Array<{ id: string }> };
    assert.ok(listBody.customThemes.some((t) => t.id === theme.id));

    // Render Markdown using the saved custom theme -> inlines #1d4ed8 and contains ZERO script/url
    const rendered = renderMarkdownToWechatHtml({
      markdown: "# 自定义标题\n\n测试段落",
      themeId: theme.id,
      primaryColor: "#1d4ed8",
      fontSize: 16,
    });
    assert.equal(rendered.html.includes("#1d4ed8"), true);
    assert.equal(rendered.html.includes("<script"), false);
    assert.equal(rendered.html.includes("evil.example"), false);
  });
});

describe("微信公众号 HTML 兼容性 10 项规范校验", () => {
  it("12 套内置主题全元素渲染通过项目微信兼容校验（内联样式、单位行高、窄字体白名单、颜色、图片、空白）", () => {
    assert.equal(BUILTIN_THEMES.length, 12);
    const sampleMarkdown = [
      "# 主标题",
      "## 二级标题",
      "### 三级标题",
      "普通段落包含 **加粗**、*斜体*、~~删除线~~、`行内代码` 以及 [外链](https://example.com)。",
      "> 引用说明内容",
      "- 无序项一\n- 无序项二",
      "1. 有序项一\n2. 有序项二",
      "```ts\nfunction greet(name: string) {\n  return `hi ${name}`;\n}\n```",
      "| 列A | 列B |\n| --- | --- |\n| 值1 | 值2 |",
      "---",
      "![示例图](https://mmbiz.qpic.cn/mmbiz_png/demo/0)",
    ].join("\n\n");

    const allowedSet = new Set(WECHAT_ALLOWED_TAGS);
    const allowedFonts = new Set(["mp-quote", "pingfang sc", "system-ui", "-apple-system"]);

    for (const theme of BUILTIN_THEMES) {
      const rendered = renderMarkdownToWechatHtml({
        markdown: sampleMarkdown,
        themeId: theme.id,
      });
      const html = rendered.html;

      // 1. No <style>, <script>, <div>, <pre>, class=, id=
      assert.doesNotMatch(html, /<\/?(?:style|script|div|pre)\b/i, `${theme.id} forbidden tag`);
      assert.doesNotMatch(html, /\b(?:class|id)\s*=/i, `${theme.id} class/id leaked`);
      assert.ok(html.startsWith("<section style="), `${theme.id} root should be styled <section>`);

      // 2. Only allowlisted tags used
      for (const m of html.matchAll(/<\/?([a-z][a-z0-9]*)\b/gi)) {
        assert.ok(allowedSet.has(m[1].toLowerCase()), `${theme.id} disallowed tag <${m[1]}>`);
      }

      // 3. No forbidden CSS properties or color syntax
      assert.doesNotMatch(
        html,
        /\b(?:position|float)\s*:|display\s*:\s*(?:inline-)?grid|@(?:media|keyframes)|color-mix\s*\(|hsla?\s*\(|var\s*\(/i,
        `${theme.id} forbidden CSS`
      );

      // 4. Every line-height has units (never unitless like line-height:1.8;)
      assert.doesNotMatch(
        html,
        /line-height\s*:\s*\d+(?:\.\d+)?\s*(?:;|"|$)/i,
        `${theme.id} unitless line-height`
      );

      // 5. text-align never uses start/end
      assert.doesNotMatch(html, /text-align\s*:\s*(?:start|end)\b/i, `${theme.id} logical text-align`);

      // 6. font-family strictly within official allowlist
      for (const fm of html.matchAll(/font-family\s*:([^;"]+)/gi)) {
        const tokens = fm[1]
          .split(",")
          .map((t) => t.trim().replace(/^['"]+|['"]+$/g, "").toLowerCase())
          .filter(Boolean);
        for (const tok of tokens) {
          assert.ok(allowedFonts.has(tok), `${theme.id} disallowed font-family: ${tok}`);
        }
      }

      // 7. Image style contains max-width:100%, height:auto, display:block; outer container uses text-align:center
      assert.match(html, /<section style="[^"]*text-align:center[^"]*"><img\b/i);
      assert.match(html, /<img\b[^>]*style="[^"]*max-width:100%[^"]*"/i);
      assert.match(html, /<img\b[^>]*style="[^"]*height:auto[^"]*"/i);
      assert.match(html, /<img\b[^>]*style="[^"]*display:block[^"]*"/i);

      // 7b. Table is wrapped in an overflow-x:auto <section> for mobile WeChat viewports
      assert.match(html, /<section style="[^"]*overflow-x:auto[^"]*"><table\b/i);

      // 8. Code block preserves indentation/newlines inside <code>, while outside <code> has no inter-tag newlines
      assert.match(html, /\n  (?:<span[^>]*>)?return\b/, `${theme.id} code indentation preserved`);
      const withoutCode = html.replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, "");
      assert.doesNotMatch(withoutCode, />\s*\r?\n\s*</, `${theme.id} inter-tag newline found`);
    }
  });

  it("HTML 精修净化器转换 div/pre、剔除违规属性与字体、补全图片样式，并保留背景图阻断告警", () => {
    const dirtyHtml = `
      <style>.x { color: red; }</style>
      <div class="card" id="main" style="position:fixed; float:left; display:grid; line-height:1.6; text-align:start; color:rgb(18, 52, 86); background-color:color-mix(in srgb, red, blue); border-color:hsl(var(--a)); font-family:'Songti SC', Georgia, 'Microsoft YaHei', 'PingFang SC'; background-image:url('https://evil.example/bg.png');">
        <p style="text-align:end; font-family:'Microsoft YaHei', serif;">段落</p>
        <pre><code>const a = 1;\n  const b = 2;</code></pre>
        <img src="data:image/png;base64,AAAA" alt="base64图" />
        <img src="file:///C:/secret.png" alt="本地图" />
        <img src="https://mmbiz.qpic.cn/mmbiz_png/ok/0" alt="微信图" />
      </div>
      <main><header>头部文本</header><form><input type="text" /></form></main>
    `;

    const inspected = sanitizeAndInspectHtml(dirtyHtml);
    const clean = inspected.html;

    // Raw background-image url(...) still raises blocking warning while being stripped from sanitized output
    assert.ok(
      inspected.warnings.some((w) => w.code === "UNSUPPORTED_MEDIA_REF" && w.blocking),
      "CSS background url(...) must raise blocking warning"
    );
    // Disallowed base64 & file:// image src stripped -> triggers IMAGE_MISSING blocking warning
    assert.ok(
      inspected.warnings.some((w) => w.code === "IMAGE_MISSING" && w.blocking),
      "Stripped base64/file:// img src must raise IMAGE_MISSING blocking warning"
    );

    assert.doesNotMatch(clean, /<\/?(?:div|pre|style|main|header|form|input)\b/i);
    assert.doesNotMatch(clean, /\b(?:class|id)\s*=/i);
    assert.doesNotMatch(clean, /\b(?:position|float)\s*:|display\s*:\s*grid|color-mix|hsl\(|var\(|url\(/i);
    assert.doesNotMatch(clean, /Songti|Georgia|Microsoft YaHei|serif/i);
    assert.doesNotMatch(clean, /data:image|file:\/\/\//i);
    assert.match(clean, /line-height:1\.6em(?:;|")/);
    assert.match(clean, /text-align:left(?:;|")/);
    assert.match(clean, /text-align:right(?:;|")/);
    assert.match(clean, /color:#123456(?:;|")/);
    assert.match(clean, /font-family:'PingFang SC'(?:;|")/);
    assert.match(
      clean,
      /<img\b[^>]*src="https:\/\/mmbiz\.qpic\.cn\/mmbiz_png\/ok\/0"[^>]*style="[^"]*max-width:100%[^"]*height:auto[^"]*display:block[^"]*"/i
    );
    assert.ok(clean.includes("const a = 1;\n  const b = 2;"));

    // Manual rich text copy also stays compliant and removes all <img>
    const copied = buildManualCopyRichText({ sanitizedHtml: clean, hasCover: false });
    assert.equal(copied.html.includes("<img"), false);
    assert.doesNotMatch(copied.html, /line-height\s*:\s*\d+(?:\.\d+)?\s*(?:;|")/i);

    // Custom CSS sanitizer strips @media, @keyframes, position, float, display:grid
    const customCss = `
      @media (max-width: 600px) { .wx-article p { font-size: 12px; } }
      @keyframes pulse { 0% { opacity: 1; } 100% { opacity: 0.5; } }
      .wx-article p { position: absolute; float: right; display: grid; color: #333333; }
    `;
    const sanitizedCss = sanitizeCustomThemeCss(customCss);
    assert.doesNotMatch(sanitizedCss.css, /@media|@keyframes|\bposition\s*:|\bfloat\s*:|display\s*:\s*grid/i);
    assert.ok(sanitizedCss.css.includes("color: #333333;"));
    assert.ok(sanitizedCss.strippedWarnings.length >= 5);

    // Direct sanitizeWechatHtml converts b/i/s/u to allowlisted tags
    const inlineConverted = sanitizeWechatHtml("<b>粗</b><i>斜</i><s>删</s><u>下划</u>");
    assert.equal(
      inlineConverted,
      '<strong>粗</strong><em>斜</em><del>删</del><span style="text-decoration:underline">下划</span>'
    );
  });

  it("可选外链转文末脚注：默认保持 <a>；开启后转换非微信域外链并去重编号，保留 mp.weixin.qq.com 与 mailto 且全合规", () => {
    const md = [
      "参考 [官方文档](https://docs.example.com/guide) 与 [重复引用](https://docs.example.com/guide)。",
      "也可查看 [另一个站点](https://other.example.org/page) 或 [https://bare.example.net](https://bare.example.net)。",
      "微信站内 [公众号文章](https://mp.weixin.qq.com/s/demo123) 与 [联系邮箱](mailto:hi@example.com) 保持原样。",
    ].join("\n\n");

    // Default OFF: keeps external <a>, no footnotes block
    const defaultRendered = renderMarkdownToWechatHtml({
      markdown: md,
      themeId: "wechat-green",
    });
    assert.ok(defaultRendered.html.includes('href="https://docs.example.com/guide"'));
    assert.equal(defaultRendered.html.includes("参考链接"), false);

    // Enabled ON: converts non-WeChat http(s) links to footnotes with deduplication
    const footnoteRendered = renderMarkdownToWechatHtml({
      markdown: md,
      themeId: "wechat-green",
      externalLinksAsFootnotes: true,
    });
    const html = footnoteRendered.html;
    assert.equal(html.includes('href="https://docs.example.com/guide"'), false);
    assert.equal(html.includes('href="https://other.example.org/page"'), false);
    assert.equal(html.includes('href="https://bare.example.net"'), false);
    // Keeps WeChat mp link and mailto link clickable
    assert.ok(html.includes('href="https://mp.weixin.qq.com/s/demo123"'));
    assert.ok(html.includes('href="mailto:hi@example.com"'));
    // Footnote markers and deduplicated bottom reference section
    assert.ok(html.includes("参考链接"));
    assert.equal((html.match(/https:\/\/docs\.example\.com\/guide/g) ?? []).length, 1);
    assert.equal((html.match(/\[1\]/g) ?? []).length, 3); // 2 inline refs + 1 footnote item
    assert.ok(html.includes("[2]"));
    assert.ok(html.includes("[3]"));
    // Bare URL label should not repeat URL twice ("https://bare.example.net：https://bare.example.net")
    assert.equal(html.includes("https://bare.example.net："), false);

    // Generated footnote HTML remains 100% inside WeChat allowlist & CSS rules
    const allowedSet = new Set(WECHAT_ALLOWED_TAGS);
    for (const m of html.matchAll(/<\/?([a-z][a-z0-9]*)\b/gi)) {
      assert.ok(allowedSet.has(m[1].toLowerCase()), `Footnote HTML disallowed tag <${m[1]}>`);
    }
    assert.doesNotMatch(html, /\b(?:class|id)\s*=/i);
    assert.doesNotMatch(html, /line-height\s*:\s*\d+(?:\.\d+)?\s*(?:;|")/i);
    assert.doesNotMatch(html, />\s*\r?\n\s*</);
  });

  it("设置页 AI 国内外一键预设与 Notion 数据库链接自动提取 Database ID（忽略 ?v= 视图 ID）", () => {
    const domestic = AI_PROVIDER_PRESETS.filter((p) => p.region === "domestic");
    const intl = AI_PROVIDER_PRESETS.filter((p) => p.region === "international");
    assert.ok(domestic.length >= 5, "Should include domestic presets (DeepSeek/Qwen/Doubao/Kimi/Zhipu)");
    assert.ok(intl.length >= 3, "Should include international presets (OpenAI/Gemini/OpenRouter)");
    const ids = new Set(AI_PROVIDER_PRESETS.map((p) => p.id));
    assert.equal(ids.size, AI_PROVIDER_PRESETS.length);
    for (const p of [...domestic, ...intl]) {
      assert.match(p.baseUrl, /^https:\/\//);
      assert.ok(p.defaultModelId.length > 0);
    }

    // Notion share URL with ?v=<viewId> MUST extract the database ID, NOT the view ID!
    const fromUrl = extractNotionDatabaseIdFromInput(
      "https://www.notion.so/myteam/a8aec43384f447ed84390e8e42c2e089?v=11111111222233334444555566667777"
    );
    assert.equal(fromUrl.extractedFromUrl, true);
    assert.equal(fromUrl.databaseId, "a8aec433-84f4-47ed-8439-0e8e42c2e089");

    const fromCompact = extractNotionDatabaseIdFromInput("a8aec43384f447ed84390e8e42c2e089");
    assert.equal(fromCompact.extractedFromUrl, false);
    assert.equal(fromCompact.databaseId, "a8aec433-84f4-47ed-8439-0e8e42c2e089");

    const fromFixture = extractNotionDatabaseIdFromInput("db_single");
    assert.equal(fromFixture.databaseId, "db_single");
  });
});
