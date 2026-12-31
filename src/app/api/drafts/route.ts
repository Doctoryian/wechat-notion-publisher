import { NextRequest, NextResponse } from "next/server";
import { createDraft, findNotionImports, getDb, getDraft, listDrafts, listDraftSummaries } from "@/lib/db";
import { redactSecrets, validateLocalRequest } from "@/lib/security";
import { draftArchive } from "@/lib/draft-archive";
import { draftVersions, editorCopySource, MAX_BODY_BYTES } from "@/lib/draft-safety";
import { LibraryConflict, manageDrafts } from "@/lib/draft-management";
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
    if (Number(req.headers.get("content-length")) > 65 * 1024 * 1024) {
      return NextResponse.json({ error: "稿件包超过 64 MB。" }, { status: 413 });
    }
    const body = (await req.json()) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "草稿请求格式不正确。" }, { status: 400 });
    }
    switch (body.action) {
      case "export_archive": case "restore_archive": case "daily_backup": case "backup_list": case "restore_backup":
        return NextResponse.json(draftArchive(body));
      case "checkpoint": case "retire_checkpoint": case "versions": case "version_preview": case "version_copy":
        return NextResponse.json(draftVersions(body));
    }
    if (body.action === "manage") return NextResponse.json(manageDrafts(body));
    if (body.action === "local_notion_links") {
      const { sourceId, updatedAt, pageIds } = body;
      if (typeof sourceId !== "string" || typeof updatedAt !== "string" || !Array.isArray(pageIds) ||
          pageIds.length > 10 || pageIds.some((id) => typeof id !== "string" || !id || id.length > 128)) {
        return NextResponse.json({ error: "要核对的本机关联无效。" }, { status: 400 });
      }
      if (!getDb().prepare("SELECT 1 FROM notion_sources WHERE id=? AND updated_at=?").get(sourceId, updatedAt)) {
        return NextResponse.json({ error: "Notion 来源已变化，请刷新页面后重新拉取。" }, { status: 409 });
      }
      return NextResponse.json({ links: Object.fromEntries(findNotionImports(sourceId, pageIds)) });
    }
    if (body.action === "list_summaries") {
      const { query = "", source = "all", page = 1, pageSize = 10, category = "", tag = "", trash = false, recent = false } = body;
      if (
        typeof trash !== "boolean" || typeof recent !== "boolean" ||
        typeof category !== "string" || category.length > 32 || typeof tag !== "string" || tag.length > 24 ||
        typeof query !== "string" || query.length > 256 ||
        (source !== "all" && source !== "local" && source !== "notion") ||
        typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 ||
        typeof pageSize !== "number" || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50
      ) {
        return NextResponse.json({ error: "搜索条件或分页参数无效。" }, { status: 400 });
      }
      return NextResponse.json(listDraftSummaries({ query, source, page, pageSize, category, tag, trash, recent }));
    }
    if (body.action === "import_text") {
      if (typeof body.title !== "string" || body.title.length > 255 || typeof body.markdown !== "string" ||
          body.markdown.includes("\u0000") || Buffer.byteLength(body.markdown) > MAX_BODY_BYTES) {
        return NextResponse.json({ error: "请导入 8 MB 以内的 UTF-8 文本。" }, { status: 400 });
      }
      return NextResponse.json({ draft: createDraft({ title: body.title, markdown: body.markdown }) }, { status: 201 });
    }
    if (body.action === "create_blank") {
      return NextResponse.json({ draft: createDraft({ title: "", markdown: "" }) }, { status: 201 });
    }
    if (body.action !== undefined && body.action !== "save_editor_copy") {
      return NextResponse.json({ error: "未知草稿操作。" }, { status: 400 });
    }
    const sourceId = typeof body.sourceDraftId === "string" ? body.sourceDraftId : "";
    const source = body.action === "save_editor_copy" ? editorCopySource(sourceId, body.sourceRevision) : sourceId ? getDraft(sourceId) : null;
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
      { status: e instanceof LibraryConflict ? 409 : 400 }
    );
  }
}
