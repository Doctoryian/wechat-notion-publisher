import { NextRequest, NextResponse } from "next/server";
import { getDraft } from "@/lib/db";
import { validateLocalApiV1Request } from "@/lib/local-api-auth";
import {
  renderMarkdownToWechatHtml,
  sanitizeAndInspectHtml,
} from "@/lib/renderer";
import { redactSecrets } from "@/lib/security";
import type { ThemeId } from "@/lib/types";

export async function POST(req: NextRequest) {
  const err = validateLocalApiV1Request(req);
  if (err) return err;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    if (body.draftId) {
      const draft = getDraft(String(body.draftId));
      if (!draft) {
        return NextResponse.json({ error: "草稿不存在" }, { status: 404 });
      }
      if (
        body.expectedRevision !== undefined &&
        draft.revision !== Number(body.expectedRevision)
      ) {
        return NextResponse.json(
          { error: `草稿版本不匹配（当前 v${draft.revision}）` },
          { status: 409 }
        );
      }
      const rendered =
        draft.activeMode === "html" && draft.htmlRefined !== null
          ? sanitizeAndInspectHtml(draft.htmlRefined)
          : renderMarkdownToWechatHtml({
              markdown: draft.markdown,
              themeId: (body.themeId ? String(body.themeId) : draft.themeId) as ThemeId,
              primaryColor: body.primaryColor
                ? String(body.primaryColor)
                : draft.themePrimaryColor,
              fontSize: body.fontSize ? Number(body.fontSize) : draft.themeFontSize,
              externalLinksAsFootnotes:
                body.externalLinksAsFootnotes !== undefined
                  ? Boolean(body.externalLinksAsFootnotes)
                  : draft.externalLinksAsFootnotes,
            });
      return NextResponse.json({
        draftId: draft.id,
        revision: draft.revision,
        mode: draft.activeMode,
        ...rendered,
      });
    }

    const rendered = renderMarkdownToWechatHtml({
      markdown: String(body.markdown ?? ""),
      themeId: (body.themeId ? String(body.themeId) : "wechat-green") as ThemeId,
      primaryColor: body.primaryColor ? String(body.primaryColor) : undefined,
      fontSize: body.fontSize ? Number(body.fontSize) : undefined,
      externalLinksAsFootnotes: Boolean(body.externalLinksAsFootnotes),
    });
    return NextResponse.json(rendered);
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 400 }
    );
  }
}
