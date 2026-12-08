import crypto from "node:crypto";
import { getAiTaskAvailability, isMarkdownAiTask } from "./ai-presets";
import { saveImageBufferAsAsset } from "./assets";
import {
  locateQuoteInMarkdown,
  runLocalComplianceAudit,
} from "./compliance-check";
import {
  appendAiChatTurn,
  getAiPersona,
  getAiProviderWithKey,
  getDraft,
  listAiChatMessages,
  newId,
} from "./db";
import { guardedFetch } from "./env-isolation";
import { hasWechatBodyContent, renderActiveDraftBody, sanitizeAndInspectHtml } from "./renderer";
import {
  redactSecrets,
  safeDownloadImage,
  type SafeFetchOptions,
} from "./security";
import type {
  AiCandidateRecord,
  AiChatMessageRecord,
  AiProviderRecord,
  AiTaskType,
  ComplianceIssue,
  ComplianceIssueCategory,
  LocalDraft,
  ParagraphAnchor,
  SelectionAnchor,
} from "./types";

export const COVER_TARGET_ASPECT_RATIO = 2.35;

/**
 * Splits Markdown into indexed paragraph blocks with content hashes for stable inline image anchoring (Section 10.1).
 */
export function extractMarkdownParagraphs(markdown: string): ParagraphAnchor[] {
  const blocks = (markdown || "")
    .replace(/\r\n/g, "\n")
    .split(/\n[ \t]*\n/)
    .map((b) => b.trim())
    .filter(Boolean);

  return blocks.map((block, index) => ({
    index,
    hash: crypto.createHash("sha256").update(block).digest("hex").slice(0, 16),
    excerpt: block.replace(/\s+/g, " ").slice(0, 48),
  }));
}

/**
 * Inserts an image Markdown line strictly below the anchored paragraph ONLY IF
 * the paragraph at `anchor.index` still has the exact same content hash (Section 10.1 & R05).
 */
export function insertImageAtParagraphAnchor(params: {
  markdown: string;
  anchor: ParagraphAnchor;
  assetId: string;
  altText?: string;
}): string {
  const blocks = (params.markdown || "")
    .replace(/\r\n/g, "\n")
    .split(/\n[ \t]*\n/)
    .map((b) => b.trim())
    .filter(Boolean);

  const target = blocks[params.anchor.index];
  if (!target) {
    throw new Error(
      "锚定段落位置已不存在，禁止自动插入旧位置；图片资产已保存在本机，请手动插入或基于新版本重新定位。"
    );
  }
  const actualHash = crypto
    .createHash("sha256")
    .update(target)
    .digest("hex")
    .slice(0, 16);
  if (actualHash !== params.anchor.hash) {
    throw new Error(
      "锚定段落内容已变更，禁止自动插入旧位置；图片资产已保存在本机，请手动插入或基于新版本重新定位。"
    );
  }

  const safeAlt = (params.altText || "AI 配图").replace(/[\[\]\r\n]/g, " ").trim();
  const nextBlocks = [...blocks];
  nextBlocks.splice(params.anchor.index + 1, 0, `![${safeAlt}](asset://${params.assetId})`);
  return nextBlocks.join("\n\n");
}

/**
 * Pure-Node zero-dependency image dimension detector (PNG / JPEG / GIF / WebP).
 */
export function detectImageDimensions(
  buf: Buffer
): { width: number; height: number } | null {
  if (buf.length < 24) return null;

  // PNG: signature + IHDR width/height at offsets 16..23
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }

  // GIF: width/height uint16LE at offsets 6..9
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return {
      width: buf.readUInt16LE(6),
      height: buf.readUInt16LE(8),
    };
  }

  // JPEG: scan SOF0/SOF1/SOF2 markers
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buf[offset + 1];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const len = buf.readUInt16BE(offset + 2);
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (offset + 8 < buf.length) {
          return {
            height: buf.readUInt16BE(offset + 5),
            width: buf.readUInt16BE(offset + 7),
          };
        }
      }
      if (len < 2) break;
      offset += 2 + len;
    }
  }

  // WebP (VP8X / VP8 / VP8L)
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buf.length >= 30) {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { width: w, height: h };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
      };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      };
    }
  }

  return null;
}

export function evaluateCoverAspectRatio(width: number, height: number): {
  aspectRatio: number;
  aspectMatch: "exact" | "close" | "mismatch";
  aspectGuidance?: string;
} {
  if (!width || !height) {
    return {
      aspectRatio: 0,
      aspectMatch: "mismatch",
      aspectGuidance:
        "无法读取图片尺寸，建议检查比例或选择居中裁剪/留白适配后再设为公众号封面（2.35:1）。",
    };
  }
  const ratio = Number((width / height).toFixed(2));
  const diff = Math.abs(ratio - COVER_TARGET_ASPECT_RATIO);
  if (diff <= 0.15) {
    return { aspectRatio: ratio, aspectMatch: "exact" };
  }
  if (diff <= 0.45) {
    return {
      aspectRatio: ratio,
      aspectMatch: "close",
      aspectGuidance: `当前封面比例为 ${width}×${height}（约 ${ratio}:1），接近微信标准 2.35:1；可直接采用，或使用下方「居中裁剪 / 留白适配」微调。`,
    };
  }
  return {
    aspectRatio: ratio,
    aspectMatch: "mismatch",
    aspectGuidance: `模型返回尺寸为 ${width}×${height}（约 ${ratio}:1），非微信标准 2.35:1 横幅封面比例。并非所有模型原生支持 2.35:1，你可以选择「居中裁剪为 2.35:1」「留白适配 2.35:1」「重新生成」或「按原图使用」。`,
  };
}

export interface RunAiTaskOptions {
  customFetch?: typeof fetch;
  signal?: AbortSignal;
  imageFetchOptions?: SafeFetchOptions;
  timeoutMs?: number;
}

function shouldUseProviderTemperature(url: string, model: string): boolean {
  // Official GPT-6.2 and Kimi K3 sampling rules do not apply to custom relays.
  const endpoint = url.toLowerCase();
  return (
    (endpoint === "https://api.openai.com/v1/chat/completions" &&
      (model === "gpt-6-luna" || model.startsWith("gpt-6.2-"))) ||
    (endpoint === "https://api.moonshot.cn/v1/chat/completions" &&
      /^kimi-k3(?:\.1-pro(?:-highspeed)?)?$/.test(model))
  );
}

async function callTextProvider(params: {
  kind: "openai_compatible" | "gemini";
  baseUrl: string;
  modelId: string;
  apiKey: string;
  systemPrompt: string;
  userPrompt: string;
  opts: RunAiTaskOptions;
}): Promise<string> {
  const model = params.modelId;
  if (!model) {
    throw new Error("请先在设置中为所选 AI Provider 填写模型 ID。");
  }
  const timeoutMs = params.opts.timeoutMs ?? 60_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  params.opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    if (params.kind === "gemini") {
      const base = (
        params.baseUrl || "https://generativelanguage.googleapis.com"
      ).replace(/\/$/, "");
      const url = `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const res = await guardedFetch(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": params.apiKey,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: params.systemPrompt }] },
            contents: [{ role: "user", parts: [{ text: params.userPrompt }] }],
          }),
          signal: controller.signal,
        },
        params.opts.customFetch
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(
          `Gemini 请求失败 (HTTP ${res.status}): ${redactSecrets(errText.slice(0, 240))}`
        );
      }
      const data = (await res.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
        }>;
      };
      const text =
        data.candidates?.[0]?.content?.parts
          ?.map((p) => p.text ?? "")
          .join("")
          .trim() ?? "";
      if (!text) {
        throw new Error("Gemini 返回内容为空（可能触发安全过滤或模型不可用）。");
      }
      return text;
    }

    // OpenAI-compatible protocol (DeepSeek / OpenAI / relays)
    const base = (params.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
    const url = base.endsWith("/chat/completions")
      ? base
      : `${base}/chat/completions`;
    const useProviderTemperature = shouldUseProviderTemperature(url, model);
    const res = await guardedFetch(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${params.apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: params.systemPrompt },
            { role: "user", content: params.userPrompt },
          ],
          ...(useProviderTemperature ? {} : { temperature: 0.6 }),
        }),
        signal: controller.signal,
      },
      params.opts.customFetch
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `模型请求失败 (HTTP ${res.status}): ${redactSecrets(errText.slice(0, 240))}`
      );
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data.choices?.[0]?.message?.content?.trim() ?? "";
    if (!text) {
      throw new Error("模型返回正文为空，请检查模型 ID 与账户配额。");
    }
    return text;
  } catch (err) {
    if (controller.signal.aborted) {
      if (params.opts.signal?.aborted) {
        throw new Error("已取消本次 AI 请求，原文未作任何改动。");
      }
      throw new Error("AI 模型请求超时或连接中断，原文未作任何改动。");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    params.opts.signal?.removeEventListener("abort", onExternalAbort);
  }
}

async function callImageProvider(params: {
  kind: "openai_compatible" | "gemini";
  baseUrl: string;
  modelId: string;
  apiKey: string;
  prompt: string;
  requestedSize?: string;
  opts: RunAiTaskOptions;
}): Promise<Buffer> {
  const timeoutMs = params.opts.timeoutMs ?? 90_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  params.opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    if (params.kind === "gemini") {
      const base = (
        params.baseUrl || "https://generativelanguage.googleapis.com"
      ).replace(/\/$/, "");
      const model = params.modelId;
      if (!model) {
        throw new Error("请先在设置中为 Gemini 生图 Provider 填写当前账号可用的模型 ID。");
      }
      const url = `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const res = await guardedFetch(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": params.apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: params.prompt }] }],
            generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
          }),
          signal: controller.signal,
        },
        params.opts.customFetch
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(
          `Gemini 生图失败 (HTTP ${res.status}): ${redactSecrets(errText.slice(0, 240))}`
        );
      }
      const data = (await res.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              inlineData?: { data?: string; mimeType?: string };
              inline_data?: { data?: string; mime_type?: string };
            }>;
          };
        }>;
      };
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      for (const p of parts) {
        const b64 = p.inlineData?.data ?? p.inline_data?.data;
        if (b64) {
          return Buffer.from(b64, "base64");
        }
      }
      throw new Error("Gemini 响应中未包含图像数据，请确认所填模型支持图像输出。");
    }

    // OpenAI-compatible images/generations endpoint
    const base = (params.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
    const model = params.modelId;
    if (!model) {
      throw new Error("请先在设置中为生图 Provider 填写当前账号可用的图像模型 ID。");
    }
    const url = base.endsWith("/images/generations")
      ? base
      : `${base}/images/generations`;
    const body: Record<string, unknown> = {
      model,
      prompt: params.prompt,
      n: 1,
    };
    // Native GPT Image already returns base64 and rejects the legacy response selector.
    if (url.toLowerCase() !== "https://api.openai.com/v1/images/generations" || !model.startsWith("gpt-image-")) {
      body.response_format = "b64_json";
    }
    if (params.requestedSize) {
      body.size = params.requestedSize;
    }

    const res = await guardedFetch(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${params.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      },
      params.opts.customFetch
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `生图请求失败 (HTTP ${res.status}): ${redactSecrets(errText.slice(0, 240))}`
      );
    }
    const data = (await res.json()) as {
      data?: Array<{ b64_json?: string; url?: string }>;
    };
    const item = data.data?.[0];
    if (item?.b64_json) {
      return Buffer.from(item.b64_json, "base64");
    }
    if (item?.url) {
      const downloaded = await safeDownloadImage(
        item.url,
        params.opts.imageFetchOptions
      );
      return downloaded.buffer;
    }
    throw new Error("生图接口未返回有效图片内容（缺少 b64_json 或 url）。");
  } catch (err) {
    if (controller.signal.aborted) {
      if (params.opts.signal?.aborted) {
        throw new Error("已取消本次 AI 生图请求。");
      }
      throw new Error("AI 生图请求超时或连接中断。");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    params.opts.signal?.removeEventListener("abort", onExternalAbort);
  }
}

function parseTitleDigestOutput(rawText: string): {
  titles: Array<{ text: string; length: number; withinLimit: boolean }>;
  digest: { text: string; length: number; withinLimit: boolean };
} {
  // Try JSON extraction first
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as {
        titles?: unknown[];
        digest?: unknown;
      };
      if (Array.isArray(parsed.titles)) {
        const titles = parsed.titles
          .map((t) => String(t ?? "").trim())
          .filter(Boolean)
          .slice(0, 5)
          .map((text) => ({
            text,
            length: text.length,
            withinLimit: text.length > 0 && text.length <= 64,
          }));
        const digestText = String(parsed.digest ?? "").trim();
        return {
          titles,
          digest: {
            text: digestText,
            length: digestText.length,
            withinLimit: digestText.length <= 120,
          },
        };
      }
    } catch {
      // fallback to line parsing
    }
  }

  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:\d+[.、)）]|[-*])\s*/, "").trim())
    .filter(Boolean);
  const titles = lines.slice(0, 5).map((text) => ({
    text,
    length: text.length,
    withinLimit: text.length > 0 && text.length <= 64,
  }));
  const digestText = lines.slice(5).join(" ").trim();
  return {
    titles,
    digest: {
      text: digestText,
      length: digestText.length,
      withinLimit: digestText.length <= 120,
    },
  };
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/);
  return match ? match[1].trim() : trimmed;
}

/**
 * Executes a user-initiated Phase 2 AI task and returns a previewable candidate bound to
 * (draftId, baseRevision, targetMode, optional paragraphAnchor). NEVER modifies the draft directly!
 */
export async function runAiTask(
  params: {
    draftId: string;
    expectedRevision: number;
    providerId: string;
    taskType: AiTaskType;
    instruction?: string;
    paragraphIndex?: number;
    requestedSize?: string;
  },
  opts: RunAiTaskOptions = {}
): Promise<AiCandidateRecord> {
  const draft = getDraft(params.draftId);
  if (!draft) {
    throw new Error("草稿不存在。");
  }
  if (draft.revision !== params.expectedRevision) {
    throw new Error(
      `草稿版本已变更（当前 v${draft.revision}，请求 v${params.expectedRevision}），请先保存后再发起 AI 任务。`
    );
  }
  if (draft.activeMode !== "markdown" && isMarkdownAiTask(params.taskType)) {
    throw new Error("该 AI 任务仅用于 Markdown，请先切换编辑模式。");
  }

  const providerEntry = getAiProviderWithKey(params.providerId);
  if (!providerEntry) {
    throw new Error("所选 AI Provider 不存在或尚未配置 API Key。");
  }
  const { provider, apiKey } = providerEntry;
  if (getAiTaskAvailability(provider, params.taskType) === "incompatible") {
    throw new Error("该模型未分配或不支持当前 AI 任务；请到连接设置检查任务与模型。");
  }
  const candidateId = newId("aicand");
  const createdAt = new Date().toISOString();

  if (params.taskType === "polish") {
    const styleNote = params.instruction?.trim()
      ? `用户风格要求：${params.instruction.trim()}`
      : "润色流畅度、去除生硬 AI 腔，保留原意、事实与全部图片/代码块链接。";
    const out = await callTextProvider({
      kind: provider.kind,
      baseUrl: provider.baseUrl,
      modelId: provider.modelId,
      apiKey,
      systemPrompt:
        "你是资深微信公众号编辑。只返回润色后的 Markdown 正文，不附加解释，不得修改或删除任何 `asset://` 或图片引用。",
      userPrompt: `${styleNote}\n\n文章标题：${draft.title}\n\n原文 Markdown：\n${draft.markdown}`,
      opts,
    });
    return {
      candidateId,
      taskType: "polish",
      draftId: draft.id,
      baseRevision: draft.revision,
      targetMode: "markdown",
      providerId: provider.id,
      providerName: provider.name,
      modelId: provider.modelId,
      createdAt,
      polishedMarkdown: stripCodeFence(out),
      summaryNote: "候选基于已保存版本生成，应用前请核对差异；若期间编辑过原文，将禁止自动覆盖。",
    };
  }

  if (params.taskType === "title_digest") {
    const extra = params.instruction?.trim()
      ? `\n额外要求：${params.instruction.trim()}`
      : "";
    const out = await callTextProvider({
      kind: provider.kind,
      baseUrl: provider.baseUrl,
      modelId: provider.modelId,
      apiKey,
      systemPrompt:
        '你是微信公众号标题与摘要顾问。请严格返回 JSON：{"titles":["标题1","标题2","标题3","标题4","标题5"],"digest":"约120字以内摘要"}。每个标题不超过64字，摘要不超过120字。',
      userPrompt: `当前标题：${draft.title}${extra}\n\n文章正文：\n${draft.markdown.slice(0, 6000)}`,
      opts,
    });
    const parsed = parseTitleDigestOutput(out);
    return {
      candidateId,
      taskType: "title_digest",
      draftId: draft.id,
      baseRevision: draft.revision,
      targetMode: draft.activeMode,
      providerId: provider.id,
      providerName: provider.name,
      modelId: provider.modelId,
      createdAt,
      titles: parsed.titles,
      digest: parsed.digest,
      summaryNote: "备选标题与摘要已按微信字数限制标出，需人工点选应用，不会静默截断。",
    };
  }

  if (params.taskType === "layout_html") {
    const source = renderActiveDraftBody({
      mode: draft.activeMode,
      htmlRefined: draft.htmlRefined,
      markdown: draft.markdown,
      themeId: draft.themeId,
      primaryColor: draft.themePrimaryColor,
      fontSize: draft.themeFontSize,
      externalLinksAsFootnotes: draft.externalLinksAsFootnotes,
    });
    if (!hasWechatBodyContent(source)) throw new Error("当前正文为空，未发送给 AI 排版模型。");
    const instruction =
      params.instruction?.trim() || "优化段落呼吸感、强化重点卡片视觉层次，全部使用内联 style 样式。";
    const out = await callTextProvider({
      kind: provider.kind,
      baseUrl: provider.baseUrl,
      modelId: provider.modelId,
      apiKey,
      systemPrompt:
        '你是微信公众号 HTML 排版专家。只返回兼容微信公众号的纯内联样式 HTML 片段：所有块级容器一律使用 <section>（禁止 <div>、<style>、<script>、<iframe>、class、id）；仅使用微信白名单标签；禁止 position、float、@media、@keyframes、display:grid 与外链背景图 url(...)；line-height 必须带单位（如 1.8em）；text-align 仅用 left/center/right/justify；颜色全部用十六进制（如 #333333）；font-family 留空或仅用 -apple-system, system-ui, "PingFang SC"；务必保留原有全部 <img src="..."> 不丢失且包含 max-width:100%;height:auto;display:block;；不要在标签之间随意换行或添加多余空格。',
      userPrompt: `排版修改要求：${instruction}\n\n当前 HTML：\n${source.html}`,
      opts,
    });
    const candidate = sanitizeAndInspectHtml(stripCodeFence(out));
    if (!hasWechatBodyContent(candidate)) throw new Error("模型没有返回可用的排版，原稿未改变。");
    return {
      candidateId,
      taskType: "layout_html",
      draftId: draft.id,
      baseRevision: draft.revision,
      targetMode: "html",
      providerId: provider.id,
      providerName: provider.name,
      modelId: provider.modelId,
      createdAt,
      suggestedHtml: candidate.html,
      summaryNote: "AI 输出已通过服务端白名单安全清理；应用后将写入 HTML 精修稿并保留原 Markdown。",
    };
  }

  if (params.taskType === "generate_cover") {
    const promptUsed =
      params.instruction?.trim() ||
      `为微信公众号文章《${draft.title}》绘制一张干净现代、无文字干扰的 2.35:1 横幅封面插画。`;
    const buffer = await callImageProvider({
      kind: provider.kind,
      baseUrl: provider.baseUrl,
      modelId: provider.modelId,
      apiKey,
      prompt: promptUsed,
      requestedSize: params.requestedSize,
      opts,
    });
    const asset = saveImageBufferAsAsset({
      buffer,
      draftId: draft.id,
      sourceType: "local_upload",
      sourceRef: `ai_cover:${provider.id}:${provider.modelId}`,
    });
    const dims = detectImageDimensions(buffer);
    const ratioInfo = evaluateCoverAspectRatio(dims?.width ?? 0, dims?.height ?? 0);

    return {
      candidateId,
      taskType: "generate_cover",
      draftId: draft.id,
      baseRevision: draft.revision,
      targetMode: draft.activeMode,
      providerId: provider.id,
      providerName: provider.name,
      modelId: provider.modelId,
      createdAt,
      assetId: asset.id,
      mimeType: asset.mimeType,
      width: dims?.width,
      height: dims?.height,
      aspectRatio: ratioInfo.aspectRatio,
      targetAspectRatio: COVER_TARGET_ASPECT_RATIO,
      aspectMatch: ratioInfo.aspectMatch,
      aspectGuidance: ratioInfo.aspectGuidance,
      promptUsed,
    };
  }

  if (params.taskType === "generate_inline_image") {
    const paragraphs = extractMarkdownParagraphs(draft.markdown);
    const idx = Number(params.paragraphIndex ?? 0);
    const anchor = paragraphs[idx];
    if (!anchor) {
      throw new Error("未找到指定的段落锚点，请刷新段落列表后重试。");
    }
    const promptUsed =
      params.instruction?.trim() ||
      `为以下公众号文章段落绘制一张风格统一、无杂乱文字的配图：${anchor.excerpt}`;
    const buffer = await callImageProvider({
      kind: provider.kind,
      baseUrl: provider.baseUrl,
      modelId: provider.modelId,
      apiKey,
      prompt: promptUsed,
      requestedSize: params.requestedSize,
      opts,
    });
    const asset = saveImageBufferAsAsset({
      buffer,
      draftId: draft.id,
      sourceType: "local_upload",
      sourceRef: `ai_inline:${provider.id}:p${anchor.index}`,
    });
    const dims = detectImageDimensions(buffer);

    return {
      candidateId,
      taskType: "generate_inline_image",
      draftId: draft.id,
      baseRevision: draft.revision,
      targetMode: "markdown",
      providerId: provider.id,
      providerName: provider.name,
      modelId: provider.modelId,
      createdAt,
      assetId: asset.id,
      mimeType: asset.mimeType,
      width: dims?.width,
      height: dims?.height,
      paragraphAnchor: anchor,
      promptUsed,
    };
  }

  throw new Error(`不支持的 AI 任务类型: ${String(params.taskType)}`);
}

// ============================================================
// AI Copilot 2.0: Selection Rewrite, SSE Streaming & Audit
// ============================================================

export class AiRouteHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function computeSelectionTextHash(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * Replaces ONLY [anchor.from, anchor.to) in Markdown after verifying exact content hash (R05).
 */
export function applySelectionRewrite(params: {
  markdown: string;
  anchor: SelectionAnchor;
  replacement: string;
}): string {
  const { markdown, anchor, replacement } = params;
  if (
    !Number.isInteger(anchor.from) ||
    !Number.isInteger(anchor.to) ||
    anchor.from < 0 ||
    anchor.to <= anchor.from ||
    anchor.to > markdown.length
  ) {
    throw new Error("选区范围已失效，禁止自动替换；候选内容已保留供手动复制。");
  }
  const actualSlice = markdown.slice(anchor.from, anchor.to);
  const actualHash = computeSelectionTextHash(actualSlice);
  if (actualHash !== anchor.selectedTextHash) {
    throw new Error("所选段落内容已变更，禁止自动覆盖；候选内容已保留供手动对比。");
  }
  const sep = markdown.includes("\r\n") ? "\r\n" : "\n";
  const normalizedReplacement = replacement.replace(/\r?\n/g, sep);
  return markdown.slice(0, anchor.from) + normalizedReplacement + markdown.slice(anchor.to);
}

function resolvePersonaPromptSuffix(personaId?: string): string {
  if (!personaId) return "";
  const persona = getAiPersona(personaId);
  if (!persona || !persona.systemPrompt.trim()) return "";
  return `\n\n【写作人设风格要求（${persona.name}）】：${persona.systemPrompt.trim()}`;
}

export interface StreamAiRequestParams {
  action: "selection_rewrite" | "polish" | "chat";
  draftId: string;
  expectedRevision?: number;
  providerId: string;
  personaId?: string;
  instruction?: string;
  selection?: { from: number; to: number; selectedText: string };
  message?: string;
  includeDraftContext?: boolean;
}

interface PreparedStreamSession {
  action: "selection_rewrite" | "polish" | "chat";
  requestId: string;
  draft: LocalDraft;
  provider: AiProviderRecord;
  apiKey: string;
  personaId?: string;
  selectionAnchor?: SelectionAnchor;
  userMessageText?: string;
  systemPrompt: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
}

/**
 * Validates draft, revision, selection anchor, and provider BEFORE opening any external stream.
 */
export function prepareStreamAiSession(
  params: StreamAiRequestParams
): PreparedStreamSession {
  const draft = getDraft(params.draftId);
  if (!draft) {
    throw new AiRouteHttpError(404, "草稿不存在。");
  }

  const providerEntry = getAiProviderWithKey(params.providerId);
  if (!providerEntry) {
    throw new AiRouteHttpError(400, "所选 AI Provider 不存在或尚未配置 API Key。");
  }
  const { provider, apiKey } = providerEntry;
  const roleCheckTask: AiTaskType =
    params.action === "selection_rewrite" ? "selection_rewrite" : "polish";
  if (getAiTaskAvailability(provider, roleCheckTask) === "incompatible") {
    throw new AiRouteHttpError(
      400,
      "该模型未分配或不支持当前文本写作任务；请到连接设置检查任务与模型。"
    );
  }

  const personaSuffix = resolvePersonaPromptSuffix(params.personaId);
  const requestId = newId("aistream");

  if (params.action === "selection_rewrite") {
    if (
      params.expectedRevision === undefined ||
      !Number.isInteger(params.expectedRevision) ||
      params.expectedRevision < 1
    ) {
      throw new AiRouteHttpError(400, "划词局部改写必须提供有效的已保存修订号 expectedRevision。");
    }
    if (draft.revision !== params.expectedRevision) {
      throw new AiRouteHttpError(
        409,
        `草稿版本已变更（当前 v${draft.revision}，请求 v${params.expectedRevision}），请先保存后再发起局部改写。`
      );
    }
    if (draft.activeMode !== "markdown") {
      throw new AiRouteHttpError(409, "划词局部改写仅支持 Markdown 编辑模式。");
    }
    const sel = params.selection;
    if (
      !sel ||
      !Number.isInteger(sel.from) ||
      !Number.isInteger(sel.to) ||
      sel.from < 0 ||
      sel.to <= sel.from ||
      sel.to > draft.markdown.length
    ) {
      throw new AiRouteHttpError(400, "请先在 Markdown 编辑器中选择需要改写的有效文本。");
    }
    const selectedSlice = draft.markdown.slice(sel.from, sel.to);
    if (selectedSlice.length > 6000) {
      throw new AiRouteHttpError(400, "单次划词局部改写不能超过 6000 字符。");
    }
    if (selectedSlice !== sel.selectedText) {
      throw new AiRouteHttpError(
        409,
        "当前选区内容与已保存草稿不一致，请先保存后再重新划词改写。"
      );
    }

    const selectionAnchor: SelectionAnchor = {
      from: sel.from,
      to: sel.to,
      selectedTextHash: computeSelectionTextHash(selectedSlice),
      excerpt: selectedSlice.replace(/\s+/g, " ").trim().slice(0, 48),
    };
    const beforeCtx = draft.markdown.slice(Math.max(0, sel.from - 300), sel.from);
    const afterCtx = draft.markdown.slice(sel.to, Math.min(draft.markdown.length, sel.to + 300));
    const instruction =
      params.instruction?.trim() || "优化流畅度、去除生硬 AI 腔，保持原意与上下文衔接自然。";

    return {
      action: "selection_rewrite",
      requestId,
      draft,
      provider,
      apiKey,
      personaId: params.personaId,
      selectionAnchor,
      systemPrompt:
        "你是资深微信公众号编辑。请只输出替换选中片段后的 Markdown 文本，不要输出解释、不要加多余引号或代码块围栏，不得修改或删除选区内的 `asset://` 或图片引用。" +
        personaSuffix,
      messages: [
        {
          role: "user",
          content: [
            `文章标题：${draft.title}`,
            `改写要求：${instruction}`,
            beforeCtx ? `上文参考（仅作衔接参考，不要重复输出）：\n${beforeCtx}` : "",
            `【需要改写的选中片段】：\n${selectedSlice}`,
            afterCtx ? `下文参考（仅作衔接参考，不要重复输出）：\n${afterCtx}` : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
        },
      ],
    };
  }

  if (params.action === "polish") {
    if (
      params.expectedRevision === undefined ||
      !Number.isInteger(params.expectedRevision) ||
      params.expectedRevision < 1
    ) {
      throw new AiRouteHttpError(400, "整篇润色必须提供有效的已保存修订号 expectedRevision。");
    }
    if (draft.revision !== params.expectedRevision) {
      throw new AiRouteHttpError(
        409,
        `草稿版本已变更（当前 v${draft.revision}，请求 v${params.expectedRevision}），请先保存后再发起润色。`
      );
    }
    if (draft.activeMode !== "markdown") {
      throw new AiRouteHttpError(409, "整篇 Markdown 润色仅支持 Markdown 模式。");
    }
    const styleNote = params.instruction?.trim()
      ? `用户风格要求：${params.instruction.trim()}`
      : "润色流畅度、去除生硬 AI 腔，保留原意、事实与全部图片/代码块链接。";
    return {
      action: "polish",
      requestId,
      draft,
      provider,
      apiKey,
      personaId: params.personaId,
      systemPrompt:
        "你是资深微信公众号编辑。只返回润色后的 Markdown 正文，不附加解释，不得修改或删除任何 `asset://` 或图片引用。" +
        personaSuffix,
      messages: [
        {
          role: "user",
          content: `${styleNote}\n\n文章标题：${draft.title}\n\n原文 Markdown：\n${draft.markdown}`,
        },
      ],
    };
  }

  // Multi-turn draft chat
  const userMessageText = (params.message ?? "").trim();
  if (!userMessageText) {
    throw new AiRouteHttpError(400, "请输入要向 AI 写作助理提问或讨论的内容。");
  }
  if (userMessageText.length > 4000) {
    throw new AiRouteHttpError(400, "单条对话消息不能超过 4000 字符。");
  }

  const includeContext = params.includeDraftContext !== false;
  const recentHistory = listAiChatMessages(draft.id, 20);
  const contextNote = includeContext
    ? `\n\n【当前草稿上下文（仅作参考，请勿编造未提供的事实）】：\n标题：${draft.title}\n正文（前 6000 字）：\n${draft.markdown.slice(0, 6000)}`
    : "";

  const historyMsgs: Array<{ role: "user" | "assistant"; content: string }> =
    recentHistory.map((m) => ({ role: m.role, content: m.content }));
  historyMsgs.push({ role: "user", content: userMessageText });

  return {
    action: "chat",
    requestId,
    draft,
    provider,
    apiKey,
    personaId: params.personaId,
    userMessageText,
    systemPrompt:
      "你是资深微信公众号创作副驾驶。围绕用户当前草稿提供具体、直接、可落地的写作建议、大纲、开头钩子或改写示范；回答使用清晰的 Markdown，避免空话套话。" +
      personaSuffix +
      contextNote,
    messages: historyMsgs,
  };
}

export async function openUpstreamTextStream(
  session: PreparedStreamSession,
  opts: RunAiTaskOptions = {}
): Promise<{
  response: Response;
  cleanup: () => void;
  abort: () => void;
  signal: AbortSignal;
}> {
  const totalTimeoutMs = opts.timeoutMs ?? 180_000;
  const connectTimeoutMs = Math.min(60_000, totalTimeoutMs);
  const controller = new AbortController();
  const totalTimer = setTimeout(() => controller.abort(), totalTimeoutMs);
  let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(
    () => controller.abort(),
    connectTimeoutMs
  );
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const clearConnectTimer = () => {
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  };
  const cleanup = () => {
    clearConnectTimer();
    clearTimeout(totalTimer);
    opts.signal?.removeEventListener("abort", onExternalAbort);
  };
  const abort = () => {
    controller.abort();
    cleanup();
  };

  try {
    const model = session.provider.modelId.trim();
    if (!model) {
      cleanup();
      throw new AiRouteHttpError(400, "请先在设置中为所选 AI Provider 填写模型 ID。");
    }

    if (session.provider.kind === "gemini") {
      const base = (
        session.provider.baseUrl || "https://generativelanguage.googleapis.com"
      ).replace(/\/$/, "");
      const url = `${base}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
      const contents = session.messages.map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));
      const res = await guardedFetch(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": session.apiKey,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: session.systemPrompt }] },
            contents,
          }),
          signal: controller.signal,
        },
        opts.customFetch
      );
      clearConnectTimer();
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        cleanup();
        throw new AiRouteHttpError(
          res.status >= 400 && res.status < 600 ? 502 : 400,
          `Gemini 流式请求失败 (HTTP ${res.status}): ${redactSecrets(errText.slice(0, 240))}`
        );
      }
      return { response: res, cleanup, abort, signal: controller.signal };
    }

    const base = (session.provider.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
    const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    const useProviderTemperature = shouldUseProviderTemperature(url, model);
    const res = await guardedFetch(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.apiKey}`,
        },
        body: JSON.stringify({
          model,
          stream: true,
          messages: [
            { role: "system", content: session.systemPrompt },
            ...session.messages,
          ],
          ...(useProviderTemperature ? {} : { temperature: 0.6 }),
        }),
        signal: controller.signal,
      },
      opts.customFetch
    );
    clearConnectTimer();
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      cleanup();
      throw new AiRouteHttpError(
        res.status >= 400 && res.status < 600 ? 502 : 400,
        `模型流式请求失败 (HTTP ${res.status}): ${redactSecrets(errText.slice(0, 240))}`
      );
    }
    return { response: res, cleanup, abort, signal: controller.signal };
  } catch (err) {
    cleanup();
    if (controller.signal.aborted) {
      throw new AiRouteHttpError(
        499,
        opts.signal?.aborted
          ? "已取消本次 AI 请求，原文未作任何改动。"
          : "AI 模型流式请求超时或连接中断，原文未作任何改动。"
      );
    }
    throw err;
  }
}

function extractDeltaTextFromSsePayload(
  kind: "openai_compatible" | "gemini",
  rawData: string
): string {
  const trimmed = rawData.trim();
  if (!trimmed || trimmed === "[DONE]") return "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (kind === "gemini") {
      const candidates = parsed.candidates as
        | Array<{ content?: { parts?: Array<{ text?: string }> } }>
        | undefined;
      return (
        candidates?.[0]?.content?.parts
          ?.map((p) => p.text ?? "")
          .join("") ?? ""
      );
    }
    const choices = parsed.choices as
      | Array<{ delta?: { content?: string }; message?: { content?: string } }>
      | undefined;
    return choices?.[0]?.delta?.content ?? choices?.[0]?.message?.content ?? "";
  } catch {
    return "";
  }
}

export async function consumeUpstreamTextStream(
  session: PreparedStreamSession,
  upstream: Response,
  onDelta: (chunk: string) => void
): Promise<string> {
  // Some OpenAI-compatible relays ignore `stream: true` and respond with a single JSON payload.
  const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
    const rawJson = await upstream.text();
    const text = extractDeltaTextFromSsePayload(session.provider.kind, rawJson);
    if (text) {
      onDelta(text);
    }
    return text;
  }

  if (!upstream.body) {
    throw new Error("上游模型响应不包含可读数据流。");
  }
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let fullText = "";

  const flushFrame = (frame: string) => {
    const lines = frame.split(/\r?\n/);
    const dataParts: string[] = [];
    for (const line of lines) {
      if (line.startsWith("data:")) {
        dataParts.push(line.slice(5).trimStart());
      }
    }
    if (dataParts.length === 0) return;
    const payload = dataParts.join("\n").trim();
    const delta = extractDeltaTextFromSsePayload(session.provider.kind, payload);
    if (delta) {
      fullText += delta;
      onDelta(delta);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() ?? "";
        for (const frame of parts) {
          flushFrame(frame);
        }
      }
      if (done) {
        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const frame of buffer.split(/\r?\n\r?\n/)) {
            if (frame.trim()) flushFrame(frame);
          }
        }
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }

  return fullText;
}

export function finalizeStreamAiResult(
  session: PreparedStreamSession,
  rawFullText: string
):
  | { kind: "candidate"; candidate: AiCandidateRecord }
  | {
      kind: "chat";
      userMessage: AiChatMessageRecord;
      assistantMessage: AiChatMessageRecord;
    } {
  const cleaned = stripCodeFence(rawFullText);
  if (!cleaned.trim()) {
    throw new Error("模型返回正文为空，请检查模型 ID 与账户配额。");
  }

  const createdAt = new Date().toISOString();
  if (session.action === "selection_rewrite") {
    return {
      kind: "candidate",
      candidate: {
        candidateId: newId("aicand"),
        taskType: "selection_rewrite",
        draftId: session.draft.id,
        baseRevision: session.draft.revision,
        targetMode: "markdown",
        providerId: session.provider.id,
        providerName: session.provider.name,
        modelId: session.provider.modelId,
        createdAt,
        rewrittenSelection: cleaned,
        selectionAnchor: session.selectionAnchor,
        personaId: session.personaId,
        summaryNote: "局部改写候选已绑定当前修订号与选区哈希，需确认后才替换原选区。",
      },
    };
  }

  if (session.action === "polish") {
    return {
      kind: "candidate",
      candidate: {
        candidateId: newId("aicand"),
        taskType: "polish",
        draftId: session.draft.id,
        baseRevision: session.draft.revision,
        targetMode: "markdown",
        providerId: session.provider.id,
        providerName: session.provider.name,
        modelId: session.provider.modelId,
        createdAt,
        polishedMarkdown: cleaned,
        personaId: session.personaId,
        summaryNote: "候选基于已保存版本流式生成，应用前请核对差异；若期间编辑过原文，将禁止自动覆盖。",
      },
    };
  }

  const savedTurn = appendAiChatTurn(
    session.draft.id,
    {
      content: session.userMessageText ?? "",
      personaId: session.personaId ?? null,
    },
    {
      content: rawFullText.trim(),
      providerName: session.provider.name,
      modelId: session.provider.modelId,
      personaId: session.personaId ?? null,
    }
  );
  return {
    kind: "chat",
    userMessage: savedTurn.userMessage,
    assistantMessage: savedTurn.assistantMessage,
  };
}

const ALLOWED_AUDIT_CATEGORIES = new Set<ComplianceIssueCategory>([
  "ad_law",
  "wechat_policy",
  "ai_cliche",
  "structure",
  "logic_fact",
]);

function parseAiAuditJson(
  rawText: string,
  markdown: string
): { summary: string; aiIssues: ComplianceIssue[] } {
  const match = rawText.match(/\{[\s\S]*\}/);
  if (!match) {
    return { summary: rawText.trim().slice(0, 200) || "AI 审稿已完成。", aiIssues: [] };
  }
  try {
    const parsed = JSON.parse(match[0]) as {
      summary?: unknown;
      issues?: Array<Record<string, unknown>>;
    };
    const summary = String(parsed.summary ?? "AI 语义深审已完成。").trim();
    const rawIssues = Array.isArray(parsed.issues) ? parsed.issues : [];
    const aiIssues: ComplianceIssue[] = rawIssues.slice(0, 20).map((item, idx) => {
      const sevRaw = String(item.severity ?? "medium").toLowerCase();
      const severity: "high" | "medium" | "info" =
        sevRaw === "high" || sevRaw === "info" ? sevRaw : "medium";
      const catRaw = String(item.category ?? "logic_fact") as ComplianceIssueCategory;
      const category: ComplianceIssueCategory = ALLOWED_AUDIT_CATEGORIES.has(catRaw)
        ? catRaw
        : "logic_fact";
      const quote = String(item.quote ?? "").trim();
      const loc = locateQuoteInMarkdown(markdown, quote);
      return {
        id: `ai_audit_${idx + 1}`,
        source: "ai_audit",
        severity,
        category,
        matchedText: quote || "全文建议",
        message: String(item.message ?? "建议优化此处表述。").trim(),
        suggestion: String(item.suggestion ?? "可结合上下文补充事实或精简表达。").trim(),
        line: loc?.line ?? 0,
        column: loc?.column ?? 1,
        length: loc?.length ?? quote.length,
      };
    });
    return { summary, aiIssues };
  } catch {
    return { summary: "AI 返回审稿内容未能解析为 JSON，建议重试或更换模型。", aiIssues: [] };
  }
}

/**
 * Two-stage pre-publish audit: runs local zero-network rules + optional AI semantic audit.
 */
export async function runAiSemanticAudit(
  params: {
    draftId: string;
    providerId: string;
    personaId?: string;
  },
  opts: RunAiTaskOptions = {}
): Promise<{
  localIssues: ComplianceIssue[];
  aiIssues: ComplianceIssue[];
  summary: string;
  providerName: string;
  modelId: string;
}> {
  const draft = getDraft(params.draftId);
  if (!draft) {
    throw new AiRouteHttpError(404, "草稿不存在。");
  }
  const localIssues = runLocalComplianceAudit({
    title: draft.title,
    digest: draft.digest,
    markdown: draft.markdown,
  });

  const providerEntry = getAiProviderWithKey(params.providerId);
  if (!providerEntry) {
    throw new AiRouteHttpError(400, "所选 AI Provider 不存在或尚未配置 API Key。");
  }
  const { provider, apiKey } = providerEntry;
  if (getAiTaskAvailability(provider, "polish") === "incompatible") {
    throw new AiRouteHttpError(400, "该模型不支持文本审稿任务，请选用文本写作模型。");
  }

  const personaSuffix = resolvePersonaPromptSuffix(params.personaId);
  const rawOut = await callTextProvider({
    kind: provider.kind,
    baseUrl: provider.baseUrl,
    modelId: provider.modelId,
    apiKey,
    systemPrompt:
      '你是严谨的微信公众号主编与合规审稿人。请审查稿件的广告法/平台合规隐患、逻辑漏洞、缺少依据的断言以及生硬 AI 腔，严格返回 JSON：{"summary":"一句话总评","issues":[{"severity":"high|medium|info","category":"ad_law|wechat_policy|ai_cliche|structure|logic_fact","quote":"原文中准确出现的一小段原句","message":"具体问题","suggestion":"可执行修改建议"}]}。若无问题返回空数组 issues:[]。' +
      personaSuffix,
    userPrompt: `文章标题：${draft.title}\n摘要：${draft.digest}\n\n正文（前 6000 字）：\n${draft.markdown.slice(0, 6000)}`,
    opts,
  });

  const parsed = parseAiAuditJson(rawOut, draft.markdown);
  return {
    localIssues,
    aiIssues: parsed.aiIssues,
    summary: parsed.summary,
    providerName: provider.name,
    modelId: provider.modelId,
  };
}
