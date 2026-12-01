import { type NextRequest, NextResponse } from "next/server";
import {
  buildManualCopyRichText,
  hasWechatBodyContent,
  renderActiveDraftBody,
  renderMarkdownToWechatHtml,
  sanitizeAndInspectHtml,
} from "@/lib/renderer";
import { formatWechatHtmlSource, inspectWechatHtmlSource, redactSecrets, validateLocalRequest } from "@/lib/security";
import type { ThemeId } from "@/lib/types";

export async function POST(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const action = String(body.action ?? "render_markdown");

    if (action === "render_markdown") {
      const rendered = renderMarkdownToWechatHtml({
        markdown: String(body.markdown ?? ""),
        themeId: (String(body.themeId ?? "wechat-green") as ThemeId),
        primaryColor: body.primaryColor ? String(body.primaryColor) : undefined,
        fontSize: body.fontSize ? Number(body.fontSize) : undefined,
        externalLinksAsFootnotes: Boolean(body.externalLinksAsFootnotes),
      });
      return NextResponse.json(body.formatSource === true
        ? { ...rendered, source: formatWechatHtmlSource(rendered.html) }
        : rendered);
    }

    if (action === "sanitize_html") {
      const source = String(body.html ?? "");
      return NextResponse.json({ ...sanitizeAndInspectHtml(source), diagnostics: inspectWechatHtmlSource(source) });
    }

    if (action === "format_html_source") {
      return NextResponse.json({ source: formatWechatHtmlSource(String(body.html ?? "")) });
    }

    if (action === "copy_richtext") {
      const rendered = renderActiveDraftBody({
        mode: body.mode === "html" ? "html" : "markdown",
        htmlRefined: body.htmlRefined == null ? null : String(body.htmlRefined),
        markdown: String(body.markdown ?? ""),
        themeId: String(body.themeId ?? "wechat-green") as ThemeId,
        primaryColor: body.primaryColor ? String(body.primaryColor) : undefined,
        fontSize: body.fontSize ? Number(body.fontSize) : undefined,
        externalLinksAsFootnotes: Boolean(body.externalLinksAsFootnotes),
      });
      if (!hasWechatBodyContent(rendered)) {
        return NextResponse.json({ error: "当前正文为空，没有写入剪贴板。" }, { status: 400 });
      }

      const copyPayload = buildManualCopyRichText({
        sanitizedHtml: rendered.html,
        hasCover: Boolean(body.hasCover),
      });
      return NextResponse.json(copyPayload);
    }

    return NextResponse.json({ error: `未知渲染操作: ${action}` }, { status: 400 });
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 400 }
    );
  }
}
