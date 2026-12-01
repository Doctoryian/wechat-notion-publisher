import crypto from "node:crypto";
import { getAiTaskAvailability, isMarkdownAiTask } from "./ai-presets";
import { saveImageBufferAsAsset } from "./assets";
import { getAiProviderWithKey, getDraft, newId } from "./db";
import { guardedFetch } from "./env-isolation";
import { hasWechatBodyContent, renderActiveDraftBody, sanitizeAndInspectHtml } from "./renderer";
import {
  redactSecrets,
  safeDownloadImage,
  type SafeFetchOptions,
} from "./security";
import type {
  AiCandidateRecord,
  AiTaskType,
  ParagraphAnchor,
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
    // Official GPT-6.2 and Kimi K3 sampling rules do not apply to custom relays.
    const endpoint = url.toLowerCase();
    const useProviderTemperature = (
      endpoint === "https://api.openai.com/v1/chat/completions" &&
      (model === "gpt-6-luna" || model.startsWith("gpt-6.2-"))
    ) || (
      endpoint === "https://api.moonshot.cn/v1/chat/completions" &&
      /^kimi-k3(?:\.1-pro(?:-highspeed)?)?$/.test(model)
    );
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
