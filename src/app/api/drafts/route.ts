import { NextRequest, NextResponse } from "next/server";
import { createDraft, getDraft, listDrafts } from "@/lib/db";
import { redactSecrets, validateLocalRequest } from "@/lib/security";
import type { ThemeId } from "@/lib/types";

export async function GET(req: NextRequest) {
  const err = validateLocalRequest(req, false);
  if (err) return err;
  try {
    return NextResponse.json({ drafts: listDrafts() });
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;
  try {
    const body = (await req.json()) as Record<string, unknown>;
    const sourceId = typeof body.sourceDraftId === "string" ? body.sourceDraftId : "";
    const source = sourceId ? getDraft(sourceId) : null;
    if (sourceId && !source) {
      return NextResponse.json({ error: "原草稿不存在，无法另存。" }, { status: 404 });
    }
    const htmlRefined = source && typeof body.htmlRefined === "string" ? body.htmlRefined : null;
    const draft = createDraft({
      // Copy content and diagnostic warnings, never the source's Notion writeback identity.
      sourceType: "local",
      warnings: source?.warnings,
      title: body.title ? String(body.title) : "未命名本地草稿",
      author: body.author ? String(body.author) : "",
      digest: body.digest ? String(body.digest) : "",
      markdown: body.markdown ? String(body.markdown) : "",
      htmlRefined,
      activeMode: htmlRefined !== null && body.activeMode === "html" ? "html" : "markdown",
      coverAssetId: source && typeof body.coverAssetId === "string" ? body.coverAssetId : null,
      themeId: (body.themeId as ThemeId) ?? "wechat-green",
      themePrimaryColor: body.themePrimaryColor
        ? String(body.themePrimaryColor)
        : "#07c160",
      themeFontSize: body.themeFontSize ? Number(body.themeFontSize) : 15,
      externalLinksAsFootnotes: Boolean(body.externalLinksAsFootnotes),
    });
    return NextResponse.json({ draft }, { status: 201 });
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 400 }
    );
  }
}
