import type { AiPersonaRecord } from "./types";

const BUILTIN_TIMESTAMP = "2026-12-08T00:00:00.000Z";

export const BUILTIN_AI_PERSONAS: readonly AiPersonaRecord[] = Object.freeze([
  {
    id: "builtin_tech_column",
    name: "克制技术专栏",
    description: "结论先行、逻辑清晰、少形容词与感叹号、保留专业术语准确性",
    systemPrompt:
      "采用克制、专业的技术专栏口吻：结论先行，论据清晰，少用空泛形容词与感叹号，保留原有技术术语、代码、数字与事实，避免“值得注意的是”“总而言之”等套话。",
    headerSnippet: "",
    footerSnippet: "",
    isDefault: false,
    builtin: true,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
  },
  {
    id: "builtin_warm_narrative",
    name: "温暖叙事长文",
    description: "节奏舒缓、具象细节、像面对面交流，去除说教感与排比套话",
    systemPrompt:
      "采用温和、真诚的叙事长文风格：语句自然流畅，注重具体细节而非抽象空话，像与读者面对面交流，去除说教感、机械排比和生硬过渡词。",
    headerSnippet: "",
    footerSnippet: "",
    isDefault: false,
    builtin: true,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
  },
  {
    id: "builtin_actionable_list",
    name: "干货拆解清单",
    description: "结构分明、短段落易扫读、每条观点附可操作动作",
    systemPrompt:
      "采用结构清晰的干货拆解风格：段落精炼便于手机扫读，用具体步骤和可落地建议替代空洞总结，突出重点而不夸大其词。",
    headerSnippet: "",
    footerSnippet: "",
    isDefault: false,
    builtin: true,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
  },
  {
    id: "builtin_casual_share",
    name: "轻松口语分享",
    description: "自然口语化、保留个人视角、克制使用过渡连接词",
    systemPrompt:
      "采用轻松自然的个人分享口吻：像朋友聊天一样讲清楚一件事，多用短句、少用书面腔和机械连接词，保持真实个人视角。",
    headerSnippet: "",
    footerSnippet: "",
    isDefault: false,
    builtin: true,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
  },
]);

export function getBuiltinAiPersona(id: string): AiPersonaRecord | null {
  return BUILTIN_AI_PERSONAS.find((p) => p.id === id) ?? null;
}

export function isBuiltinPersonaId(id: string): boolean {
  return id.startsWith("builtin_");
}
