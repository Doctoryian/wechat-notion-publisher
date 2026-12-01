import type { ThemeDefinition, ThemeId } from "./types";

function baseCss(
  primary: string,
  fontSize: number,
  extra: string
): string {
  const safeSize = Math.max(12, Math.min(22, Math.round(fontSize || 15)));
  const safeColor = /^#[0-9a-fA-F]{3,8}$/.test(primary) ? primary : "#07c160";
  return `
    .wx-article {
      font-family: -apple-system, system-ui, "PingFang SC";
      font-size: ${safeSize}px;
      line-height: 1.8em;
      color: #2c2c2c;
      word-break: break-word;
      padding: 4px 2px;
    }
    .wx-article p { margin: 14px 0; line-height: 1.8em; }
    .wx-article h1 { font-size: ${safeSize + 7}px; font-weight: 700; margin: 24px 0 14px; line-height: 1.4em; }
    .wx-article h2 { font-size: ${safeSize + 4}px; font-weight: 700; margin: 22px 0 12px; line-height: 1.45em; }
    .wx-article h3 { font-size: ${safeSize + 2}px; font-weight: 600; margin: 18px 0 10px; line-height: 1.5em; }
    .wx-article h4 { font-size: ${safeSize + 1}px; font-weight: 600; margin: 16px 0 8px; line-height: 1.5em; }
    .wx-article h5, .wx-article h6 { font-size: ${safeSize}px; font-weight: 600; margin: 14px 0 8px; line-height: 1.6em; }
    .wx-article a { color: ${safeColor}; text-decoration: underline; }
    .wx-article strong { font-weight: 700; color: #111111; }
    .wx-article em { font-style: italic; }
    .wx-article del { color: #6b7280; text-decoration: line-through; }
    .wx-article ul, .wx-article ol { margin: 12px 0; padding-left: 24px; }
    .wx-article li { margin: 6px 0; line-height: 1.8em; }
    .wx-article blockquote {
      margin: 16px 0;
      padding: 12px 14px;
      border-left: 4px solid ${safeColor};
      background-color: #f7f8fa;
      color: #555555;
      border-radius: 0 6px 6px 0;
      line-height: 1.8em;
    }
    .wx-article .wx-code-block {
      margin: 16px 0;
      padding: 14px;
      background-color: #f6f8fa;
      border-radius: 8px;
      overflow-x: auto;
      font-size: ${Math.max(12, safeSize - 2)}px;
      line-height: 1.6em;
    }
    .wx-article code {
      background-color: #f3f4f6;
      color: ${safeColor};
      padding: 2px 5px;
      border-radius: 4px;
      font-size: ${Math.max(12, safeSize - 1)}px;
    }
    .wx-article .wx-code-block .wx-code-content {
      display: block;
      white-space: pre;
      background-color: #f6f8fa;
      color: #24292e;
      padding: 0;
      border-radius: 0;
      font-size: ${Math.max(12, safeSize - 2)}px;
      line-height: 1.6em;
    }
    .wx-article .wx-table-wrap {
      margin: 16px 0;
      overflow-x: auto;
    }
    .wx-article table {
      width: 100%;
      border-collapse: collapse;
      margin: 0;
      font-size: ${Math.max(12, safeSize - 1)}px;
    }
    .wx-article th, .wx-article td {
      border: 1px solid #e5e7eb;
      padding: 8px 10px;
      text-align: left;
      word-break: break-word;
      box-sizing: border-box;
    }
    .wx-article th {
      background-color: #f9fafb;
      font-weight: 600;
    }
    .wx-article .wx-image-wrap, .wx-article figure {
      margin: 16px 0;
      text-align: center;
    }
    .wx-article figcaption {
      margin-top: 6px;
      font-size: ${Math.max(12, safeSize - 2)}px;
      color: #6b7280;
      text-align: center;
      line-height: 1.6em;
    }
    .wx-article img {
      max-width: 100%;
      height: auto;
      display: block;
      margin: 0 auto;
      border-radius: 6px;
    }
    .wx-article hr {
      border: none;
      border-top: 1px solid #e5e7eb;
      margin: 22px 0;
    }
    .wx-article .wx-ext-link {
      color: ${safeColor};
      border-bottom: 1px solid ${safeColor};
    }
    .wx-article .wx-footnote-ref {
      color: ${safeColor};
      font-size: ${Math.max(11, safeSize - 3)}px;
      vertical-align: super;
      margin-left: 2px;
    }
    .wx-article .wx-footnotes {
      margin: 24px 0 8px;
      padding: 12px 14px;
      border-top: 1px solid #e5e7eb;
      background-color: #f9fafb;
      border-radius: 6px;
    }
    .wx-article .wx-footnotes-title {
      font-size: ${Math.max(13, safeSize - 1)}px;
      font-weight: 700;
      color: #374151;
      margin: 0 0 8px;
      line-height: 1.5em;
    }
    .wx-article .wx-footnote-item {
      margin: 6px 0;
      font-size: ${Math.max(12, safeSize - 2)}px;
      color: #4b5563;
      line-height: 1.6em;
      word-break: break-all;
    }
    .wx-article .wx-footnote-index {
      color: ${safeColor};
      font-weight: 600;
    }
    .wx-article .wx-footnote-url {
      color: #6b7280;
      word-break: break-all;
    }
    ${extra.replaceAll("{{PRIMARY}}", safeColor)}
  `;
}

function editorialTheme(
  id: ThemeDefinition["id"], name: string, description: string,
  defaultPrimaryColor: string, defaultFontSize: number, extra: string
): ThemeDefinition {
  return { id, name, description, defaultPrimaryColor, defaultFontSize, buildCss: (color, size) => baseCss(color, size, extra) };
}

export const BUILTIN_THEMES: ThemeDefinition[] = [
  {
    id: "minimal-mono",
    name: "极简黑白",
    description: "干净克制的黑白排版，适合深度长文与随笔",
    defaultPrimaryColor: "#111827",
    defaultFontSize: 15,
    buildCss: (primary, fontSize) =>
      baseCss(
        primary,
        fontSize,
        `
        .wx-article h1, .wx-article h2 { color: {{PRIMARY}}; border-bottom: 1px solid #e5e7eb; padding-bottom: 6px; }
        .wx-article blockquote { background-color: #fafafa; border-left-color: {{PRIMARY}}; }
      `
      ),
  },
  {
    id: "wechat-green",
    name: "微信绿经典",
    description: "贴合公众号原生阅读体验的经典绿色风格",
    defaultPrimaryColor: "#07c160",
    defaultFontSize: 15,
    buildCss: (primary, fontSize) =>
      baseCss(
        primary,
        fontSize,
        `
        .wx-article h1 { color: {{PRIMARY}}; }
        .wx-article h2 { color: #1f2937; border-left: 4px solid {{PRIMARY}}; padding-left: 10px; }
        .wx-article blockquote { background-color: #f2fbf5; border-left-color: {{PRIMARY}}; }
      `
      ),
  },
  {
    id: "tech-blue",
    name: "科技蓝",
    description: "清爽理性的技术专栏风格，层次分明",
    defaultPrimaryColor: "#2563eb",
    defaultFontSize: 15,
    buildCss: (primary, fontSize) =>
      baseCss(
        primary,
        fontSize,
        `
        .wx-article h1 { color: {{PRIMARY}}; }
        .wx-article h2 { color: {{PRIMARY}}; background-color: #eff6ff; padding: 6px 12px; border-radius: 6px; }
        .wx-article blockquote { background-color: #f0f7ff; border-left-color: {{PRIMARY}}; }
        .wx-article th { background-color: #eff6ff; color: #1e3a8a; }
      `
      ),
  },
  {
    id: "warm-magazine",
    name: "温暖杂志",
    description: "暖色调纸刊气质，适合人物访谈与文化评论",
    defaultPrimaryColor: "#b45309",
    defaultFontSize: 16,
    buildCss: (primary, fontSize) =>
      baseCss(
        primary,
        fontSize,
        `
        .wx-article { color: #3b2f2f; letter-spacing: 0.4px; }
        .wx-article h1 { color: {{PRIMARY}}; text-align: center; }
        .wx-article h2 { color: {{PRIMARY}}; border-bottom: 2px solid #fde68a; padding-bottom: 4px; }
        .wx-article blockquote { background-color: #fffbeb; border-left-color: {{PRIMARY}}; color: #78350f; }
      `
      ),
  },
  {
    id: "claude-editorial",
    name: "Claude 叙事风",
    description: "克制优雅的编辑部叙事风格，通过字号、留白与层次营造舒缓阅读节奏",
    defaultPrimaryColor: "#c2410c",
    defaultFontSize: 16,
    buildCss: (primary, fontSize) =>
      baseCss(
        primary,
        fontSize,
        `
        .wx-article { color: #26231f; line-height: 1.9em; letter-spacing: 0.5px; }
        .wx-article p { line-height: 1.9em; }
        .wx-article h1, .wx-article h2 { color: #1c1917; border-bottom: 1px solid #e7e5e4; padding-bottom: 6px; }
        .wx-article h3 { color: {{PRIMARY}}; }
        .wx-article blockquote { background-color: #fafaf9; border-left: 3px solid {{PRIMARY}}; color: #57534e; font-style: italic; }
      `
      ),
  },
  {
    id: "dark-code",
    name: "深色代码技术风",
    description: "正文清爽易读，代码块采用深色终端高亮风格",
    defaultPrimaryColor: "#0f766e",
    defaultFontSize: 15,
    buildCss: (primary, fontSize) =>
      baseCss(
        primary,
        fontSize,
        `
        .wx-article h1 { color: {{PRIMARY}}; }
        .wx-article h2 { color: #0f172a; border-left: 4px solid {{PRIMARY}}; padding-left: 10px; }
        .wx-article .wx-code-block { background-color: #1e293b; color: #e2e8f0; border-radius: 8px; padding: 14px 16px; }
        .wx-article .wx-code-block .wx-code-content { color: #e2e8f0; background-color: #1e293b; }
        .wx-article blockquote { background-color: #f0fdfa; border-left-color: {{PRIMARY}}; }
      `
      ),
  },
  editorialTheme("pine-journal", "松墨笔记", "长段落与轻绿色引文，适合知识整理", "#2d644a", 16, `
    .wx-article h1 { color: {{PRIMARY}}; }
    .wx-article h2 { border-left: 3px solid {{PRIMARY}}; padding-left: 12px; }
    .wx-article p { margin: 18px 0; line-height: 1.95em; }
    .wx-article blockquote { background-color: #eef6f0; border-radius: 8px; }
  `),
  editorialTheme("rose-feature", "蔷薇特写", "柔和色块与居中标题，适合人物和生活栏目", "#a13359", 16, `
    .wx-article h1 { text-align: center; color: {{PRIMARY}}; background-color: #fff1f4; padding: 14px 6px; border-radius: 9px; }
    .wx-article h2 { color: {{PRIMARY}}; border-bottom: 1px solid #efc7d2; padding-bottom: 6px; }
    .wx-article blockquote { background-color: #fff7f9; }
  `),
  editorialTheme("indigo-brief", "靛蓝简报", "明显的栏目头和清晰表格，适合周报与政策解读", "#4338a0", 15, `
    .wx-article h1 { color: {{PRIMARY}}; border-bottom: 3px solid {{PRIMARY}}; padding-bottom: 8px; }
    .wx-article h2 { color: #ffffff; background-color: {{PRIMARY}}; padding: 7px 9px; }
    .wx-article th { background-color: #eeecfa; color: #332979; }
  `),
  editorialTheme("sand-notes", "砂岩随笔", "纸质暖调与舒缓行距，适合游记与随笔", "#855821", 16, `
    .wx-article { color: #3e3427; background-color: #fffaf0; padding: 10px 12px; }
    .wx-article h1 { color: {{PRIMARY}}; text-align: center; border-top: 1px solid #ddcaad; padding-top: 14px; }
    .wx-article h2 { color: {{PRIMARY}}; font-style: italic; }
    .wx-article p { line-height: 2em; }
    .wx-article blockquote { background-color: #f6ecd9; }
  `),
  editorialTheme("slate-report", "石墨报告", "紧凑层级和灰底表格，适合研究、数据报告", "#334155", 14, `
    .wx-article h1 { color: {{PRIMARY}}; padding-bottom: 8px; border-bottom: 2px solid #64748b; }
    .wx-article h2 { border-left: 5px solid #94a3b8; padding-left: 8px; color: #0f172a; }
    .wx-article th { background-color: #e2e8f0; }
    .wx-article blockquote { border-left: 0; border: 1px solid #cbd5e1; border-radius: 4px; }
  `),
  editorialTheme("ocean-columns", "海风专栏", "留白、青蓝横线与清透引文，适合图文专栏", "#036b7c", 15, `
    .wx-article h1 { color: {{PRIMARY}}; border-top: 4px solid {{PRIMARY}}; padding-top: 12px; }
    .wx-article h2 { color: {{PRIMARY}}; border-bottom: 1px dashed #82c6cb; padding-bottom: 7px; }
    .wx-article blockquote { border-left: 0; border-top: 2px solid #89c9cd; background-color: #eefafa; }
    .wx-article figure { padding: 8px; background-color: #eefafa; }
  `),
];

export function getThemeById(themeId: ThemeId | string): ThemeDefinition {
  return (
    BUILTIN_THEMES.find((t) => t.id === themeId) ?? BUILTIN_THEMES[1] // default wechat-green
  );
}
