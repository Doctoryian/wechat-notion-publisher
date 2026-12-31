import * as cheerio from "cheerio";
import hljs from "highlight.js";
import juice from "juice";
import { Marked } from "marked";
import { getCustomTheme } from "./db";
import {
  compactWechatHtmlWhitespace,
  sanitizeCustomThemeCss,
  sanitizeWechatHtml,
} from "./security";
import { getThemeById } from "./themes-builtin";
import type { DraftWarning, EditMode, ThemeId } from "./types";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

interface FootnoteEntry {
  index: number;
  label: string;
  href: string;
}

function isConvertibleExternalLink(href: string): boolean {
  if (!/^https?:\/\//i.test(href)) return false;
  try {
    const host = new URL(href).hostname.toLowerCase();
    if (host === "mp.weixin.qq.com" || host.endsWith(".mp.weixin.qq.com")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function createMarked(options: {
  externalLinksAsFootnotes?: boolean;
  footnotes?: FootnoteEntry[];
} = {}): Marked {
  const m = new Marked({ gfm: true, breaks: false });
  const footnotes = options.footnotes ?? [];
  const footnoteByUrl = new Map<string, FootnoteEntry>();

  m.use({
    renderer: {
      code({ text, lang }: { text: string; lang?: string }) {
        let highlighted: string;
        if (lang && hljs.getLanguage(lang)) {
          highlighted = hljs.highlight(text, { language: lang }).value;
        } else {
          highlighted = escapeHtml(text);
        }
        return `<section class="wx-code-block"><code class="wx-code-content">${highlighted}</code></section>`;
      },
      paragraph(token) {
        const nonEmpty = (token.tokens ?? []).filter(
          (t) => !(t.type === "text" && !("text" in t && String(t.text).trim()))
        );
        if (nonEmpty.length === 1 && nonEmpty[0].type === "image") {
          return `<section class="wx-image-wrap">${this.parser.parseInline(nonEmpty)}</section>`;
        }
        return `<p>${this.parser.parseInline(token.tokens ?? [])}</p>`;
      },
      table(token) {
        let header = "";
        let cell = "";
        for (const h of token.header) {
          cell += this.tablecell(h);
        }
        header += this.tablerow({ text: cell });
        let body = "";
        for (const row of token.rows) {
          cell = "";
          for (const col of row) {
            cell += this.tablecell(col);
          }
          body += this.tablerow({ text: cell });
        }
        const bodyHtml = body ? `<tbody>${body}</tbody>` : "";
        return `<section class="wx-table-wrap"><table><thead>${header}</thead>${bodyHtml}</table></section>`;
      },
      link(token) {
        const href = String(token.href ?? "").trim();
        const labelHtml = this.parser.parseInline(token.tokens ?? []);
        if (options.externalLinksAsFootnotes && isConvertibleExternalLink(href)) {
          let entry = footnoteByUrl.get(href);
          if (!entry) {
            const plainLabel = cheerio.load(labelHtml, null, false).text().trim();
            entry = {
              index: footnotes.length + 1,
              label: plainLabel,
              href,
            };
            footnoteByUrl.set(href, entry);
            footnotes.push(entry);
          }
          return `<span class="wx-ext-link">${labelHtml}</span><span class="wx-footnote-ref">[${entry.index}]</span>`;
        }
        const titleAttr = token.title
          ? ` title="${escapeHtml(String(token.title))}"`
          : "";
        return `<a href="${escapeHtml(href)}"${titleAttr}>${labelHtml}</a>`;
      },
    },
  });
  return m;
}

function renderFootnotesSection(footnotes: FootnoteEntry[]): string {
  if (footnotes.length === 0) return "";
  const items = footnotes
    .map((f) => {
      const showLabel = Boolean(f.label && f.label !== f.href);
      const labelPart = showLabel
        ? `<span>${escapeHtml(f.label)}：</span>`
        : "";
      return `<p class="wx-footnote-item"><span class="wx-footnote-index">[${f.index}]</span> ${labelPart}<span class="wx-footnote-url">${escapeHtml(f.href)}</span></p>`;
    })
    .join("");
  return `<section class="wx-footnotes"><h4 class="wx-footnotes-title">参考链接</h4>${items}</section>`;
}

export interface RenderResult {
  html: string;
  inlineImageRefs: string[];
  warnings: DraftWarning[];
}

/**
 * Primary deterministic renderer: Markdown -> HTML -> inline CSS (juice) -> strict allowlist sanitize.
 */
interface MarkdownRenderOptions {
  markdown: string;
  themeId: ThemeId;
  primaryColor?: string;
  fontSize?: number;
  customCssOverride?: string;
  externalLinksAsFootnotes?: boolean;
}

export function renderMarkdownToWechatHtml(params: MarkdownRenderOptions): RenderResult {
  const customTheme =
    !params.customCssOverride && String(params.themeId).startsWith("custom_")
      ? getCustomTheme(String(params.themeId))
      : null;

  const fallbackTheme = getThemeById(params.themeId);
  const primary =
    params.primaryColor ||
    customTheme?.primaryColor ||
    fallbackTheme.defaultPrimaryColor;
  const fontSize =
    params.fontSize || customTheme?.fontSize || fallbackTheme.defaultFontSize;

  const safeColor = /^#[0-9a-fA-F]{3,8}$/.test(primary) ? primary : "#07c160";
  const safeSize = Math.max(12, Math.min(22, Math.round(fontSize || 15)));

  let css: string;
  if (params.customCssOverride !== undefined || customTheme) {
    const rawCustom = params.customCssOverride ?? customTheme?.cssText ?? "";
    const { css: safeCustomCss } = sanitizeCustomThemeCss(rawCustom);
    const expandedCustom = safeCustomCss
      .replaceAll("{{PRIMARY}}", safeColor)
      .replaceAll("{{FONT_SIZE}}", `${safeSize}px`);
    css = `${fallbackTheme.buildCss(safeColor, safeSize)}\n${expandedCustom}`;
  } else {
    css = fallbackTheme.buildCss(safeColor, safeSize);
  }

  const footnotes: FootnoteEntry[] = [];
  const marked = createMarked({
    externalLinksAsFootnotes: Boolean(params.externalLinksAsFootnotes),
    footnotes,
  });
  const bodyHtml = marked.parse(params.markdown || "") as string;
  const footnotesHtml = renderFootnotesSection(footnotes);
  const wrapped = `<style>${css}</style><section class="wx-article">${bodyHtml}${footnotesHtml}</section>`;
  const inlined = juice(wrapped, { removeStyleTags: true, preserveImportant: true });
  return sanitizeAndInspectHtml(inlined);
}

export function renderActiveDraftBody(params: MarkdownRenderOptions & {
  mode: EditMode;
  htmlRefined: string | null;
}): RenderResult {
  return params.mode === "html" && params.htmlRefined !== null
    ? sanitizeAndInspectHtml(params.htmlRefined)
    : renderMarkdownToWechatHtml(params);
}

export function hasWechatBodyContent(rendered: RenderResult): boolean {
  return rendered.inlineImageRefs.length > 0 ||
    /[^\s\u200b\u200c\u200d]/u.test(cheerio.load(rendered.html, null, false).root().text());
}

/**
 * Sanitizes and inspects user-edited HTML refinement mode content.
 */
export function sanitizeAndInspectHtml(rawHtml: string): RenderResult {
  const $ = cheerio.load(rawHtml || "", null, false);
  const preWarnings: DraftWarning[] = [];
  // The allowlist deliberately drops srcset; detect it before it can disappear.
  $("img[srcset], source[srcset]").each((idx, el) => {
    if (($(el).attr("srcset") ?? "").trim()) {
      preWarnings.push({
        code: "UNSUPPORTED_MEDIA_REF",
        message: `图片来源 #${idx + 1} 使用不支持的 srcset，请保留单一 src 后再推稿。`,
        location: `srcset#${idx + 1}`,
        blocking: true,
      });
    }
  });
  // Detect CSS background-image url(...) BEFORE sanitizeWechatHtml strips url(...)
  $("[style]").each((idx, el) => {
    const style = $(el).attr("style") ?? "";
    if (/background(?:-image)?\s*:[^;]*url\s*\(/i.test(style)) {
      preWarnings.push({
        code: "UNSUPPORTED_MEDIA_REF",
        message: `检测到 CSS 背景图引用（url(...)），微信编辑器不支持自动转存背景图，请改为标准 <img> 图片或移除。`,
        location: `style#${idx + 1}`,
        blocking: true,
      });
    }
  });
  const rendered = inspectRenderedHtml(sanitizeWechatHtml(rawHtml || ""));
  rendered.warnings.push(...preWarnings);
  return rendered;
}

/**
 * Inspects sanitized HTML for inline references and CSS background images.
 */
export function inspectRenderedHtml(sanitizedHtml: string): RenderResult {
  const $ = cheerio.load(sanitizedHtml, null, false);
  const inlineImageRefs: string[] = [];
  const warnings: DraftWarning[] = [];

  $("img").each((idx, el) => {
    const src = ($(el).attr("src") ?? "").trim();
    if (!src) {
      warnings.push({
        code: "IMAGE_MISSING",
        message: `第 ${idx + 1} 张图片缺少 src 地址。`,
        location: `img#${idx + 1}`,
        blocking: true,
      });
    } else {
      inlineImageRefs.push(src);
    }
  });

  // Detect CSS background-image url(...) which cannot be auto-uploaded reliably
  $("[style]").each((idx, el) => {
    const style = $(el).attr("style") ?? "";
    if (/background(?:-image)?\s*:[^;]*url\s*\(/i.test(style)) {
      warnings.push({
        code: "UNSUPPORTED_MEDIA_REF",
        message: `检测到 CSS 背景图引用（url(...)），微信编辑器不支持自动转存背景图，请改为标准 <img> 图片或移除。`,
        location: `style#${idx + 1}`,
        blocking: true,
      });
    }
  });

  return {
    html: sanitizedHtml,
    inlineImageRefs,
    warnings,
  };
}

export interface RichTextCopyResult {
  html: string;
  plainText: string;
  missingImageCount: number;
  hasCoverReminder: boolean;
  notice: string;
}

// Defer structural breaks until the next text. Nested wrappers share a break,
// whereas consecutive <br> elements and whitespace inside code are intentional.
function plainTextForCopy($: cheerio.CheerioAPI): string {
  const roots = $.root().contents().toArray();
  const parts: string[] = [];
  let blockBreaks = 0;
  let hardBreaks = 0;
  let trailing = "";

  function write(value: string, literal: boolean) {
    const breaks = Math.max(blockBreaks, hardBreaks);
    // Only trim collapsible HTML whitespace. Preserve non-breaking and full-width indents.
    if (!literal && (breaks || !parts.length)) value = value.replace(/^[ \t\r\n\f]+/, "");
    let end = value.length;
    if (!literal) {
      while (end && /[ \t\r\n\f]/.test(value[end - 1])) end--;
    }
    if (end) {
      if (parts.length && (breaks || trailing)) parts.push(breaks ? "\n".repeat(breaks) : trailing);
      parts.push(value.slice(0, end));
      blockBreaks = hardBreaks = 0;
      trailing = "";
    }
    trailing += value.slice(end);
  }

  function visit(node: (typeof roots)[number], literal: boolean) {
    if (node.type === "text") return write(node.data, literal);
    if (node.type !== "tag") return;
    const tag = node.name;
    if (tag === "br") {
      hardBreaks++;
      return;
    }

    const parent = node.parent?.type === "tag" ? node.parent.name : "";
    const style = node.attribs.style ?? "";
    const preserve = literal || tag === "code" || /(?:^|;)white-space:(?:pre|break-spaces)/i.test(style);
    const inItem = parent === "li" || parent === "td" || parent === "th";
    const block = /^(?:p|h[1-6]|section|blockquote|figure|figcaption|hr|ol|ul|table)$/.test(tag) ||
      /(?:^|;)display:block\b/i.test(style);
    const gap = tag === "li" || tag === "tr" || (inItem && block) ? 1 : block ? 2 : 0;

    // A paragraph wrapping a whole item/cell must not override its row or column separator.
    if (!inItem || node.prev) blockBreaks = Math.max(blockBreaks, gap);
    if ((tag === "td" || tag === "th") && node.prev?.type === "tag") write("\t", true);
    for (const child of node.children) visit(child, preserve);
    if (!inItem || node.next) blockBreaks = Math.max(blockBreaks, gap);
  }

  for (const node of roots) visit(node, false);
  return parts.join("");
}

/**
 * R06: Copy Rich Text (manual image replacement fallback).
 * - Strips ALL local, temporary, and external <img> references, replacing them with
 *   numbered manual insertion markers so NO local/temp URLs are copied.
 * - Never triggers downloads, remote uploads, or draft creation.
 */
export function buildManualCopyRichText(params: {
  sanitizedHtml: string;
  hasCover: boolean;
}): RichTextCopyResult {
  const safeHtml = sanitizeWechatHtml(params.sanitizedHtml);
  const $ = cheerio.load(safeHtml, null, false);

  let imgIndex = 0;
  $("img").each((_, el) => {
    imgIndex += 1;
    const alt = ($(el).attr("alt") ?? "").trim();
    const label = alt ? `（${alt}）` : "";
    $(el).replaceWith(
      `<span style="display:block;margin:12px 0;padding:10px 12px;border:1px dashed #d97706;background-color:#fffbeb;color:#92400e;border-radius:6px;font-size:13px;line-height:1.6em;">【请在此处手动补图 #${imgIndex}${label}】</span>`
    );
  });

  const resultHtml = compactWechatHtmlWhitespace($.html());
  const plainText = plainTextForCopy($);

  const notices: string[] = [];
  if (imgIndex > 0) {
    notices.push(
      `本文含 ${imgIndex} 张正文图片，已替换为带编号的补图提示（不复制本地/临时图片链接），粘贴到微信编辑器后请按编号手动补图。`
    );
  }
  if (params.hasCover) {
    notices.push("封面图需在微信公众平台编辑器中单独上传设置。");
  }
  if (notices.length === 0) {
    notices.push("本文无正文图片，已复制清理后的文字与内联样式。");
  }

  return {
    html: resultHtml,
    plainText,
    missingImageCount: imgIndex,
    hasCoverReminder: params.hasCover,
    notice: notices.join(" "),
  };
}
