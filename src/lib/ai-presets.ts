import type { AiProviderPublic, AiTaskType } from "./types";

export const AI_PRESET_REVIEW_DATE = "2026-11-30";

export const AI_MODEL_GROUPS = [
  { id: "daily", label: "日常写作" },
  { id: "quality", label: "高质量写作" },
  { id: "image", label: "封面与配图" },
] as const;

export interface AiModelOption {
  id: string;
  label: string;
  group: (typeof AI_MODEL_GROUPS)[number]["id"];
}

export interface AiProviderPreset {
  id: string;
  region: "domestic" | "international" | "custom";
  name: string;
  badge: string;
  kind: "openai_compatible" | "gemini";
  baseUrl: string;
  defaultModelId: string;
  models: AiModelOption[];
  defaultTaskRoles: string[];
  keyPlaceholder: string;
  keyGuide: string;
  keyConsoleUrl?: string;
  modelDocsUrl?: string;
  retiredModelIds?: readonly string[];
  deprecatedModelIds?: readonly string[];
}

export const AI_TASK_ROLE_OPTIONS = [
  { id: "润色", label: "文章润色" },
  { id: "标题摘要", label: "标题与摘要" },
  { id: "HTML排版", label: "HTML 排版" },
  { id: "生图", label: "封面/配图生成" },
] as const;

export const AI_PROVIDER_PRESETS: AiProviderPreset[] = [
  // 国内常用模型
  {
    id: "deepseek",
    region: "domestic",
    name: "DeepSeek",
    badge: "性价比推荐",
    kind: "openai_compatible",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModelId: "deepseek-flash",
    models: [
      { id: "deepseek-flash", label: "DeepSeek V4.1 Flash", group: "daily" },
      { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", group: "quality" },
    ],
    defaultTaskRoles: ["润色", "标题摘要", "HTML排版"],
    keyPlaceholder: "sk-...",
    keyGuide: "前往 DeepSeek 开放平台「API keys」创建并复制密钥",
    keyConsoleUrl: "https://platform.deepseek.com/api_keys",
    modelDocsUrl: "https://api-docs.deepseek.com/quick_start/pricing/",
  },
  {
    id: "qwen",
    region: "domestic",
    name: "通义千问（百炼）",
    badge: "百炼 · 北京",
    kind: "openai_compatible",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModelId: "qwen3.7-plus",
    models: [
      { id: "qwen3.7-plus", label: "千问 3.7 Plus", group: "daily" },
      { id: "qwen3.8-flash", label: "千问 3.8 Flash", group: "daily" },
    ],
    defaultTaskRoles: ["润色", "标题摘要", "HTML排版"],
    keyPlaceholder: "sk-...",
    keyGuide: "前往阿里云百炼控制台「API-KEY 管理」创建密钥",
    keyConsoleUrl: "https://bailian.console.aliyun.com/",
    modelDocsUrl: "https://help.aliyun.com/zh/model-studio/models",
  },
  {
    id: "doubao",
    region: "domestic",
    name: "豆包（火山方舟）",
    badge: "中文流畅",
    kind: "openai_compatible",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModelId: "doubao-seed-2-1-lite-260915",
    models: [
      { id: "doubao-seed-2-1-lite-260915", label: "豆包 Seed 2.1 Lite", group: "daily" },
      { id: "doubao-seed-2-1-pro-260915", label: "豆包 Seed 2.1 Pro", group: "quality" },
    ],
    defaultTaskRoles: ["润色", "标题摘要"],
    keyPlaceholder: "在火山方舟控制台复制 API Key",
    keyGuide: "前往火山方舟控制台「API Key 管理」获取；如使用推理接入点可将模型 ID 改为 ep-...",
    keyConsoleUrl: "https://console.volcengine.com/ark",
    modelDocsUrl: "https://docs.volcengine.com/docs/ark/model-list?lang=zh&redirect=1",
  },
  {
    id: "kimi",
    region: "domestic",
    name: "Kimi（月之暗面）",
    badge: "长文擅长",
    kind: "openai_compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModelId: "kimi-k3",
    models: [
      { id: "kimi-k3", label: "Kimi K3", group: "daily" },
      { id: "kimi-k3.1-pro", label: "Kimi K3.1 Pro", group: "quality" },
    ],
    defaultTaskRoles: ["润色", "标题摘要"],
    keyPlaceholder: "sk-...",
    keyGuide: "前往 Moonshot 开放平台「API Key 管理」新建密钥",
    keyConsoleUrl: "https://platform.moonshot.cn/console/api-keys",
    modelDocsUrl: "https://platform.kimi.com/docs/models",
    retiredModelIds: ["moonshot-v1-8k", "moonshot-v1-32k", "moonshot-v1-128k", "kimi-k2-0711-preview"],
  },
  {
    id: "zhipu",
    region: "domestic",
    name: "智谱 GLM",
    badge: "文本 / 多模态",
    kind: "openai_compatible",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModelId: "glm-5.3-flash",
    models: [
      { id: "glm-5.3-flash", label: "GLM-5.3 Flash", group: "daily" },
      { id: "glm-5.3", label: "GLM-5.3", group: "quality" },
    ],
    defaultTaskRoles: ["润色", "标题摘要"],
    keyPlaceholder: "在智谱开放平台复制 API Key",
    keyGuide: "前往智谱开放平台「API 密钥」页直接复制",
    keyConsoleUrl: "https://open.bigmodel.cn/usercenter/apikeys",
    modelDocsUrl: "https://docs.bigmodel.cn/cn/guide/start/model-overview",
  },

  // 国外常用模型
  {
    id: "openai",
    region: "international",
    name: "OpenAI",
    badge: "写作 / 生图",
    kind: "openai_compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModelId: "gpt-6-luna",
    models: [
      { id: "gpt-6-luna", label: "GPT-6 Luna", group: "daily" },
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", group: "quality" },
      { id: "gpt-image-2.6-flare", label: "GPT Image 2.6 Flare", group: "image" },
    ],
    defaultTaskRoles: ["润色", "标题摘要", "HTML排版"],
    keyPlaceholder: "sk-proj-... 或 sk-...",
    keyGuide: "前往 OpenAI Platform「API keys」创建密钥（需可访问 OpenAI API）",
    keyConsoleUrl: "https://platform.openai.com/api-keys",
    modelDocsUrl: "https://developers.openai.com/api/docs/models",
  },
  {
    id: "gemini",
    region: "international",
    name: "Google Gemini",
    badge: "原生协议 / 生图",
    kind: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
    defaultModelId: "gemini-3.5-flash-lite",
    models: [
      { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite", group: "daily" },
      { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash", group: "quality" },
      { id: "gemini-3.1-flash-image", label: "Gemini 3.1 Flash Image", group: "image" },
    ],
    defaultTaskRoles: ["润色", "标题摘要", "HTML排版"],
    keyPlaceholder: "AIza...",
    keyGuide: "前往 Google AI Studio「Get API key」创建密钥（密钥仅走 Header，不进入 URL）",
    keyConsoleUrl: "https://aistudio.google.com/apikey",
    modelDocsUrl: "https://aistudio.google.com/docs/models",
    deprecatedModelIds: ["gemini-2.5-flash"],
  },
  {
    id: "openrouter",
    region: "international",
    name: "OpenRouter",
    badge: "聚合 Claude 等",
    kind: "openai_compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModelId: "anthropic/claude-sonnet-5.5",
    models: [
      { id: "anthropic/claude-haiku-5.5", label: "Claude Haiku 5.5", group: "daily" },
      { id: "anthropic/claude-sonnet-5.5", label: "Claude Sonnet 5.5", group: "quality" },
    ],
    defaultTaskRoles: ["润色", "标题摘要", "HTML排版"],
    keyPlaceholder: "sk-or-v1-...",
    keyGuide: "前往 OpenRouter「Keys」创建统一密钥，可一站调用 Claude / GPT / Gemini",
    keyConsoleUrl: "https://openrouter.ai/keys",
    modelDocsUrl: "https://openrouter.ai/models",
  },
  {
    id: "custom",
    region: "custom",
    name: "自定义接口",
    badge: "中转 / 本地 Ollama",
    kind: "openai_compatible",
    baseUrl: "",
    defaultModelId: "",
    models: [],
    defaultTaskRoles: ["润色", "标题摘要"],
    keyPlaceholder: "填写中转站或本地服务 API Key",
    keyGuide: "支持任意 OpenAI 兼容中转站或本机 Ollama（如 http://127.0.0.1:11434/v1）",
  },
];

export function getAiPresetById(id: string): AiProviderPreset {
  return AI_PROVIDER_PRESETS.find((p) => p.id === id) ?? AI_PROVIDER_PRESETS[0];
}

export function getAiPresetModelRoles(preset: AiProviderPreset, modelId: string): string[] {
  const group = preset.models.find((model) => model.id === modelId.trim())?.group;
  return AI_TASK_ROLE_OPTIONS
    .filter(({ id }) => group === undefined || (id === "生图") === (group === "image"))
    .map(({ id }) => id);
}

const ROLE_BY_TASK: Record<AiTaskType, (typeof AI_TASK_ROLE_OPTIONS)[number]["id"]> = {
  polish: "润色",
  selection_rewrite: "润色",
  title_digest: "标题摘要",
  layout_html: "HTML排版",
  generate_cover: "生图",
  generate_inline_image: "生图",
};

export function isMarkdownAiTask(task: AiTaskType): boolean {
  return task === "polish" || task === "selection_rewrite" || task === "generate_inline_image";
}

export function normalizeAiTaskRole(role: unknown): string | null {
  if (typeof role !== "string") return null;
  const value = role.trim();
  if (AI_TASK_ROLE_OPTIONS.some((option) => option.id === value)) return value;
  return Object.hasOwn(ROLE_BY_TASK, value) ? ROLE_BY_TASK[value as AiTaskType] : null;
}

export function getConfiguredAiModelRoles(config: Pick<AiProviderPublic, "kind" | "baseUrl" | "modelId">): string[] {
  const fullUrl = config.baseUrl.trim().replace(/\/+$/, "") || (
    config.kind === "gemini" ? "https://generativelanguage.googleapis.com" : "https://api.openai.com/v1"
  );
  const endpoint = fullUrl.match(/\/(chat\/completions|images\/generations)$/)?.[1];
  const baseUrl = fullUrl.replace(/\/(chat\/completions|images\/generations)$/, "");
  const preset = AI_PROVIDER_PRESETS.find((p) =>
    p.region !== "custom" && p.kind === config.kind && p.baseUrl === baseUrl
  );
  const roles = preset
    ? getAiPresetModelRoles(preset, config.modelId)
    : AI_TASK_ROLE_OPTIONS.map(({ id }) => id);
  return endpoint ? roles.filter((role) => (role === "生图") === (endpoint === "images/generations")) : roles;
}

export function getAiTaskAvailability(
  provider: Pick<AiProviderPublic, "kind" | "baseUrl" | "modelId" | "taskRoles">,
  task: AiTaskType
): "assigned" | "legacy_unassigned" | "incompatible" {
  const role = ROLE_BY_TASK[task];
  if (!getConfiguredAiModelRoles(provider).includes(role)) return "incompatible";
  if (!provider.taskRoles.length) return "legacy_unassigned";
  return provider.taskRoles.some((item) => normalizeAiTaskRole(item) === role) ? "assigned" : "incompatible";
}

export function getAiModelLifecycle(baseUrl: string, modelId: string): "已下线" | "已弃用" | null {
  const base = baseUrl.trim().replace(/\/$/, "").replace(/\/chat\/completions$/, "");
  const preset = AI_PROVIDER_PRESETS.find((p) => p.baseUrl === base);
  if (preset?.retiredModelIds?.includes(modelId)) return "已下线";
  if (preset?.deprecatedModelIds?.includes(modelId)) return "已弃用";
  return null;
}

function formatUuid32(hex32: string): string {
  const lower = hex32.toLowerCase();
  return `${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20)}`;
}

/**
 * Pure-local helper that extracts a Notion Database ID from a pasted Notion share URL
 * (ignoring ?v=<viewId> query parameters!) or normalizes a raw 32-char / UUID ID.
 */
export function extractNotionDatabaseIdFromInput(rawInput: string): {
  databaseId: string;
  extractedFromUrl: boolean;
} {
  const trimmed = rawInput.trim();
  if (!trimmed) return { databaseId: "", extractedFromUrl: false };

  // Strip query string (?v=viewId) and hash (#blockId) before extracting path UUID
  let candidate = trimmed;
  let fromUrl = false;
  if (/^https?:\/\//i.test(trimmed)) {
    fromUrl = true;
    try {
      const parsed = new URL(trimmed);
      candidate = parsed.pathname;
    } catch {
      candidate = trimmed.split(/[?#]/)[0] ?? trimmed;
    }
  } else if (trimmed.includes("?") || trimmed.includes("#")) {
    candidate = trimmed.split(/[?#]/)[0] ?? trimmed;
  }

  const hyphenatedMatches = candidate.match(
    /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g
  );
  if (hyphenatedMatches && hyphenatedMatches.length > 0) {
    return {
      databaseId: hyphenatedMatches[hyphenatedMatches.length - 1].toLowerCase(),
      extractedFromUrl: fromUrl,
    };
  }

  const compactMatches = candidate.match(/[0-9a-fA-F]{32}/g);
  if (compactMatches && compactMatches.length > 0) {
    return {
      databaseId: formatUuid32(compactMatches[compactMatches.length - 1]),
      extractedFromUrl: fromUrl,
    };
  }

  return { databaseId: trimmed, extractedFromUrl: false };
}
